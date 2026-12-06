import { createHash } from "node:crypto";
export function draftRevisions({
  db,
  requireAccount,
  now,
  token,
  workflowFor,
  same,
  xFetch,
}) {
  function flowError(message, status = 409) {
    return Object.assign(new Error(message), { status });
  }
  function currentBinding(row, input) {
    requireAccount(row);
    if (!row.token) throw flowError("请先连接 X。", 401);
    const xUser = row.user_json && JSON.parse(row.user_json)?.id;
    if (!xUser) throw flowError("暂时无法确认 X 账号，请刷新连接状态。");
    if (
      !/^[\w-]{1,128}$/.test(input.documentId || "") ||
      !/^[a-f0-9]{64}$/.test(input.sourceHash || "")
    )
      throw flowError("请刷新页面后用当前文章重新打开 X 草稿窗口。");
    return createHash("sha256")
      .update(
        JSON.stringify([
          row.user_id || null,
          row.client_id,
          xUser,
          input.documentId,
        ]),
      )
      .digest("hex");
  }
  function checkAllowance(account, ignore = "") {
    if (!account || account.role === "admin" || account.direct_limit < 0)
      return;
    const n = db
      .prepare(
        "SELECT COUNT(*) AS n FROM workflows WHERE user_id=? AND id!=? AND status IN ('creating','uncertain') AND article_id IS NULL",
      )
      .get(account.id, ignore).n;
    if (account.direct_used + n >= account.direct_limit)
      throw flowError(
        "直接创建草稿的额度已用完或正在使用。仍可使用手动发布。",
        403,
      );
  }
  function draftWorkflow(row, input) {
    const doc = currentBinding(row, input),
      kind = input.action,
      t = now();
    if (!["lookup", "start", "recreate"].includes(kind))
      throw flowError("未知的草稿操作。", 400);
    const w = db
      .prepare(
        "SELECT * FROM workflows WHERE session_id=? AND document_key=? AND status!='superseded' ORDER BY rowid DESC LIMIT 1",
      )
      .get(row.id, doc);
    const matches = w?.source_hash === input.sourceHash;
    const busy = w && ["creating", "publishing"].includes(w.status);
    const unknown =
      w && (w.status === "uncertain" || (busy && w.updated_at < t - 120000));
    if (kind === "lookup" && unknown)
      return { workflow: null, uncertainId: w.id };
    if (
      kind === "lookup" ||
      (kind === "start" &&
        matches &&
        w.expires_at > t &&
        ["rev-active", "rev-draft"].includes(w.status))
    ) {
      const ready = matches && w.expires_at > t && w.status === "rev-draft";
      return {
        workflow: ready
          ? {
              id: w.id,
              status: "draft",
              articleId: w.article_id,
              requestHash: w.request_hash,
            }
          : kind === "start"
            ? { id: w.id, status: "active" }
            : null,
      };
    }
    const reviewed =
      unknown && kind === "recreate" && input.previousId === w.id;
    if (w && (busy || unknown) && !reviewed)
      throw flowError(
        "上一笔请求正在处理或结果未知，请先在 X 检查，不会自动重发。",
      );
    if (
      kind === "recreate" &&
      !reviewed &&
      (!matches || w.status !== "rev-draft" || input.previousId !== w.id)
    )
      throw flowError("草稿状态已变化，请重新打开窗口。");
    const account = requireAccount(row);
    checkAllowance(account, reviewed ? w.id : "");
    const id = token(24);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (w)
        db.prepare(
          "UPDATE workflows SET status='superseded',updated_at=? WHERE id=?",
        ).run(t, w.id);
      db.prepare(
        "INSERT INTO workflows(id,session_id,user_id,status,document_key,source_hash,created_at,updated_at,expires_at) VALUES(?,?,?,'rev-active',?,?,?,?,?)",
      ).run(
        id,
        row.id,
        account?.id || null,
        doc,
        input.sourceHash,
        t,
        t,
        t + 3600000,
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return { workflow: { id, status: "active" } };
  }
  async function sendBoundDraft(row, input, id, publication, accessToken) {
    const doc = currentBinding(row, input),
      status = publication ? "rev-draft" : "rev-active";
    const w = workflowFor(row, id, [status]);
    if (w.document_key !== doc || w.source_hash !== input.sourceHash)
      throw flowError("当前文章与草稿版本不匹配，请重新发送。");
    const h = input.requestHash;
    if (publication) {
      if (
        input.confirm !== true ||
        publication !== w.article_id ||
        !same(String(h || ""), w.request_hash)
      )
        throw flowError("公开发布确认与当前草稿不匹配。");
    } else if (
      !input.article ||
      !/^[a-f0-9]{64}$/.test(h || "") ||
      h !==
        createHash("sha256").update(JSON.stringify(input.article)).digest("hex")
    )
      throw flowError("发送内容与校验值不一致，请重新打开草稿窗口。", 400);
    const account = requireAccount(row);
    if (!publication) checkAllowance(account);
    const transient = publication ? "publishing" : "creating";
    if (
      !db
        .prepare(
          "UPDATE workflows SET status=?,updated_at=? WHERE id=? AND status=?",
        )
        .run(transient, now(), id, status).changes
    )
      throw flowError("草稿请求正在处理，请勿重复发送。");
    try {
      const r = publication
        ? await xFetch("/2/articles/" + publication + "/publish", accessToken, {
            method: "POST",
          })
        : await xFetch("/2/articles/draft", accessToken, {
            method: "POST",
            body: JSON.stringify(input.article),
          });
      const result = publication ? r.data?.post_id : r.data?.id;
      if (!/^\d+$/.test(result || "")) throw Error("missing X ID");
      db.exec("BEGIN IMMEDIATE");
      try {
        if (publication) {
          db.prepare(
            "UPDATE drafts SET published_at=? WHERE session_id=? AND article_id=? AND workflow_id=?",
          ).run(now(), row.id, publication, id);
          db.prepare(
            "UPDATE workflows SET status='published',updated_at=? WHERE id=?",
          ).run(now(), id);
        } else {
          db.prepare(
            "INSERT INTO drafts(session_id,article_id,request_hash,created_at,workflow_id,user_id) VALUES(?,?,?,?,?,?)",
          ).run(row.id, result, h, now(), id, account?.id || null);
          if (account && account.role !== "admin" && account.direct_limit >= 0)
            db.prepare(
              "UPDATE users SET direct_used=direct_used+1,updated_at=? WHERE id=?",
            ).run(now(), account.id);
          db.prepare(
            "UPDATE workflows SET status='rev-draft',article_id=?,request_hash=?,updated_at=?,expires_at=? WHERE id=?",
          ).run(result, h, now(), now() + 7 * 86400000, id);
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return publication
        ? { articleId: publication, postId: result }
        : { articleId: result };
    } catch (e) {
      const rejected = e.xStatus >= 400 && e.xStatus < 500 && e.xStatus !== 408;
      db.prepare(
        "UPDATE workflows SET status=?,updated_at=? WHERE id=? AND status=?",
      ).run(rejected ? status : "uncertain", now(), id, transient);
      if (!rejected)
        throw flowError(
          "X 未确认是否成功，请先检查 X 草稿箱或已发布文章，不要重复提交。",
        );
      if (publication && [400, 404, 410].includes(e.xStatus))
        throw flowError(
          "X 拒绝发布此草稿。若已在 X 删除，请选择「重新创建」；否则请检查草稿。" +
            (e.xField ? "（字段：" + e.xField + "）" : ""),
        );
      throw e;
    }
  }

  return { draftWorkflow, sendBoundDraft };
}

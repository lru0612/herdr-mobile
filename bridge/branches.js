// Run only in the bound pi instance. Never edit the source JSONL directly.
function promptText(entry) {
  const content = entry.message.content;
  const text = typeof content === "string" ? content : content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  return text.length <= 100000 ? text : "";
}

export function sessionActions(pi, ack, SessionManager) {
  const command = "herdr-mobile-session";
  let pending;

  function check(ctx, request) {
    if (ctx.sessionManager.getSessionId() !== request.sessionId) throw new Error("会话已变化，请刷新后再试");
    if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("请等 pi 空闲且队列清空后再操作");
    const entry = request.cmd === "reload" ? null : checkBranch(ctx, request);
    if (request.cmd !== "fork" && ctx.ui.getEditorText() !== "") throw new Error("桌面还有未发送的草稿，请先处理");
    return entry;
  }

  function checkBranch(ctx, request) {
    const sm = ctx.sessionManager;
    if (sm.getLeafId() !== request.leafId) throw new Error("会话已变化，请刷新后再试");
    const branch = sm.getBranch();
    const target = branch.find((e) => e.id === request.entryId);
    if (target?.type !== "message" || !["user", "assistant"].includes(target.message.role)) throw new Error("找不到当前分支上的消息");
    if (target.message.role === "assistant" && target.message.content.some((b) => b.type === "toolCall")) {
      throw new Error("请选择提问或最终回复，不能截断工具调用");
    }
    return { sm, branch, target };
  }

  // Only command contexts can reload or navigate. Never expand phone-supplied text.
  pi.registerCommand(command, {
    description: "Internal: confirm a pending mobile session action",
    async handler(token, ctx) {
      if (!pending || token !== pending.id || pending.started) return;
      const request = pending;
      request.started = true;
      try {
        const entry = check(ctx, request);
        if (request.cmd === "reload") {
          if (typeof ctx.reload !== "function") throw new Error("当前 pi 不支持重载");
          // Reload closes this socket. The replacement bridge's hello confirms success.
          await ctx.reload();
          return;
        }
        const { sm, branch, target } = entry;
        const last = branch.findLast((e) => e.type === "message" && ["user", "assistant"].includes(e.message.role));
        const point = request.previous ? branch.findLast((e) => e.type === "message" && e.message.role === "user") : target;
        if (!point || (request.previous && last !== target)) throw new Error("找不到本轮提问，请刷新后再试");
        const result = await ctx.navigateTree(point.id, { summarize: false });
        if (result.cancelled) throw new Error("pi 已取消回退");
        // A leaf change alone is in memory. Persist the new path with a hidden,
        // context-free entry so reopening the session cannot undo the rewind.
        pi.appendEntry("herdr-mobile.rewind", { from: request.leafId, to: point.id });
        const text = point.message.role === "user" ? promptText(point) : "";
        ack(token, true, { result: { leafId: sm.getLeafId(), draft: text } });
      } catch (e) {
        ack(token, false, { error: e.message });
      } finally { pending = undefined; }
    },
  });

  return async (request, ctx) => {
    if (pending) throw new Error("正在处理会话操作，请稍候");
    const entry = check(ctx, request);
    if (request.cmd === "fork") {
      const { sm, branch, target } = entry;
      const file = sm.getSessionFile();
      if (!file || sm.getHeader()?.version !== 3) throw new Error("只支持已保存的 pi v3 会话");
      const fork = SessionManager.open(file, sm.getSessionDir(), ctx.cwd);
      if (fork.getSessionId() !== request.sessionId || fork.getLeafId() !== request.leafId || !fork.getEntry(target.id)) {
        throw new Error("会话文件已变化，请刷新后再试");
      }
      // Like pi's /fork: a branch from a prompt starts before it, with the prompt as the draft.
      const user = target.message.role === "user";
      // pi saves a session file only once it holds a message.
      const before = branch.slice(0, branch.indexOf(target));
      if (user && !before.some((e) => e.type === "message" && ["user", "assistant"].includes(e.message.role))) {
        throw new Error("第一条提问之前还没有对话，请直接新建会话");
      }
      fork.createBranchedSession(user ? target.parentId : target.id);
      ack(request.id, true, { result: { sessionId: fork.getSessionId(), draft: user ? promptText(target) : "" } });
      return;
    }
    if (!pi.getCommands().some((c) => c.name === command && c.source === "extension")) throw new Error("会话命令不可用");
    pending = request;
    try {
      pi.sendUserMessage(`/${command} ${request.id}`, { expandPromptTemplates: true });
    } catch (e) {
      pending = undefined;
      throw e;
    }
    setTimeout(() => {
      if (pending === request && !request.started) {
        pending = undefined;
        ack(request.id, false, { error: "未能启动会话操作，请检查终端" });
      }
    }, 5000).unref();
  };
}

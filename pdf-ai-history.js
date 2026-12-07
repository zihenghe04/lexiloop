(() => {
  const HISTORY_KEY = "lexiloopPdfAiHistory";

  function normalizeCitations(value) {
    if (!Array.isArray(value)) return [];
    return value.filter(item => Number.isSafeInteger(item?.pageNumber) && item.pageNumber > 0).slice(0, 32).map(item => ({
      pageNumber: item.pageNumber,
      ...(Number.isSafeInteger(item.fragmentNumber) && item.fragmentNumber > 0 ? { fragmentNumber: item.fragmentNumber } : {}),
      snippet: String(item.snippet || "").slice(0, 120)
    }));
  }

  function normalizeMessage(value) {
    if (!value || typeof value !== "object") return null;
    const content = String(value.content || "").trim();
    if (!content) return null;
    const citations = normalizeCitations(value.citations);
    return {
      role: value.role === "assistant" ? "assistant" : "user",
      ...(value.id ? { id: String(value.id).slice(0, 200) } : {}),
      incomplete: value.incomplete === true,
      content,
      ...(citations.length ? { citations } : {}),
      ...(value.originalQuestion ? { originalQuestion: String(value.originalQuestion) } : {}),
      ...(Number.isSafeInteger(value.pageNumber) && value.pageNumber > 0 ? { pageNumber: value.pageNumber } : {}),
      meta: String(value.meta || "").trim().slice(0, 400),
      attachment: ["screenshot", "image"].includes(value.attachment) ? value.attachment : "",
      ...(value.role === "assistant" && value.hasImages === true ? { hasImages: true } : {}),
      createdAt: Number(value.createdAt) || Date.now()
    };
  }

  function normalizeEntry(value) {
    const input = value && typeof value === "object" ? value : {};
    const legacyMessages = Array.isArray(input.messages) ? input.messages : [];
    const sourceConversations = Array.isArray(input.conversations) && input.conversations.length
      ? input.conversations
      : (legacyMessages.length ? [{
          id: `legacy-${Number(input.updatedAt) || 0}`,
          title: conversationTitle(legacyMessages),
          createdAt: Number(input.updatedAt) || Date.now(),
          updatedAt: Number(input.updatedAt) || Date.now(),
          messages: legacyMessages
        }] : []);
    const conversations = sourceConversations
      .map(normalizeConversation)
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const requestedActiveId = String(input.activeConversationId || "");
    return {
      title: String(input.title || "PDF 文档").trim().slice(0, 300),
      sourceUrl: String(input.sourceUrl || "").trim().slice(0, 2_000),
      updatedAt: Number(input.updatedAt) || 0,
      activeConversationId: conversations.some((conversation) => conversation.id === requestedActiveId)
        ? requestedActiveId
        : (conversations[0]?.id || ""),
      conversations
    };
  }

  function normalizeConversation(value) {
    if (!value || typeof value !== "object") return null;
    const messages = (Array.isArray(value.messages) ? value.messages : [])
      .map(normalizeMessage)
      .filter(Boolean);
    const createdAt = Number(value.createdAt) || messages[0]?.createdAt || Date.now();
    const updatedAt = Number(value.updatedAt) || messages.at(-1)?.createdAt || createdAt;
    const id = String(value.id || `conversation-${createdAt}`).trim().slice(0, 200);
    if (!id) return null;
    return {
      id,
      title: String(value.title || conversationTitle(messages) || "新对话").replace(/\s+/g, " ").trim().slice(0, 80),
      createdAt,
      updatedAt,
      messages
    };
  }

  function conversationTitle(messages) {
    const firstQuestion = (Array.isArray(messages) ? messages : [])
      .find((message) => message?.role !== "assistant" && String(message?.content || "").trim());
    const content = String(firstQuestion?.content || "").replace(/\s+/g, " ").trim();
    if (!content) return "";
    return content.length > 32 ? `${content.slice(0, 32)}…` : content;
  }

  function normalizeStore(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const entries = Object.entries(value)
      .filter(([key]) => key)
      .map(([key, entry]) => [String(key).slice(0, 500), normalizeEntry(entry)])
      .filter(([, entry]) => entry.conversations.length);
    return Object.fromEntries(entries);
  }

  function updateDocumentHistory(store, documentKey, entry) {
    const key = String(documentKey || "").trim().slice(0, 500);
    if (!key) return normalizeStore(store);
    const next = normalizeStore(store);
    const newestUpdate = Object.values(next).reduce((latest, item) => Math.max(latest, item.updatedAt), 0);
    const normalized = normalizeEntry({ ...entry, updatedAt: Math.max(Date.now(), newestUpdate + 1) });
    if (normalized.conversations.length) next[key] = normalized;
    else delete next[key];
    return normalizeStore(next);
  }

  function removeDocumentHistory(store, documentKey) {
    const next = normalizeStore(store);
    delete next[String(documentKey || "")];
    return next;
  }

  function applyChange(store, key, change) {
    if (typeof key !== "string" || !key.trim() || key.length > 500) throw new Error("文档标识无效");
    const current = store && typeof store === "object" && !Array.isArray(store) ? store : {};
    const entry = normalizeEntry(Object.hasOwn(current, key) ? current[key] : null);
    const conversations = entry.conversations.filter(({ id }) => id !== change.removeId);
    const requested = normalizeConversation(change.conversation);
    if (!requested) throw new Error("会话无效");
    let target = conversations.find(({ id }) => id === requested.id);
    if (!target) {
      if (!change.create) throw new Error("该会话已在其他标签页删除或清空");
      target = { ...requested, messages: [] };
      conversations.push(target);
    }
    const ids = new Set(target.messages.map(message => message.id).filter(Boolean));
    for (const message of requested.messages) {
      if (message.id && ids.has(message.id)) continue;
      target.messages.push(message);
      if (message.id) ids.add(message.id);
    }
    if (requested.messages.length && target.title === "新对话") {
      target.title = conversationTitle(target.messages) || target.title;
    }
    target.updatedAt = Date.now();
    return {
      ...current,
      [key]: normalizeEntry({
        title: change.title || entry.title,
        sourceUrl: change.sourceUrl || entry.sourceUrl,
        updatedAt: target.updatedAt,
        activeConversationId: target.id,
        conversations
      })
    };
  }

  const api = Object.freeze({
    HISTORY_KEY,
    normalizeMessage,
    normalizeConversation,
    normalizeEntry,
    conversationTitle,
    normalizeStore,
    updateDocumentHistory,
    removeDocumentHistory,
    applyChange
  });

  globalThis.LexiLoopPdfAiHistory = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();

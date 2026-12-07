const LexiLoopSelectionBridge = (() => {
  function frameNeedsSelectionBridge(href) {
    const url = String(href || "").trim();
    if (!url) return false;
    // http(s) 帧会自己注入 content script。扩展页和浏览器内部页不能由父页面代读。
    if (/^(https?:|chrome-extension:|chrome:|edge:|moz-extension:|safari-web-extension:)/i.test(url)) return false;
    return /^(about:|blob:|data:)/i.test(url);
  }

  function translateClientRect(rect, offsetX = 0, offsetY = 0) {
    if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return null;
    const width = Number.isFinite(rect.width) ? rect.width : (Number.isFinite(rect.right) ? rect.right - rect.left : 0);
    const height = Number.isFinite(rect.height) ? rect.height : (Number.isFinite(rect.bottom) ? rect.bottom - rect.top : 0);
    if (!(width || height)) return null;
    const dx = Number(offsetX) || 0;
    const dy = Number(offsetY) || 0;
    return {
      left: rect.left + dx,
      top: rect.top + dy,
      right: (Number.isFinite(rect.right) ? rect.right : rect.left + width) + dx,
      bottom: (Number.isFinite(rect.bottom) ? rect.bottom : rect.top + height) + dy,
      width,
      height
    };
  }

  function rectIntersectsViewport(rect, viewportWidth, viewportHeight) {
    if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return false;
    const width = Number(viewportWidth);
    const height = Number(viewportHeight);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
    const right = Number.isFinite(rect.right) ? rect.right : rect.left + (Number(rect.width) || 0);
    const bottom = Number.isFinite(rect.bottom) ? rect.bottom : rect.top + (Number(rect.height) || 0);
    if (!(Number(rect.width) || Number(rect.height))) return false;
    return bottom > 0 && right > 0 && rect.top < height && rect.left < width;
  }

  function lastIntersectingRect(rectList, viewportWidth, viewportHeight) {
    return [...(rectList || [])].reverse().find((rect) => rectIntersectsViewport(rect, viewportWidth, viewportHeight)) || null;
  }

  function clampPopupRect({ left, top, width, height, viewportWidth, viewportHeight, padding = 12 } = {}) {
    const pad = Math.max(0, Number(padding) || 0);
    const viewportW = Number(viewportWidth);
    const viewportH = Number(viewportHeight);
    if (!Number.isFinite(viewportW) || !Number.isFinite(viewportH) || viewportW <= pad * 2 || viewportH <= pad * 2) {
      return {
        left: Number.isFinite(Number(left)) ? Number(left) : pad,
        top: Number.isFinite(Number(top)) ? Number(top) : pad,
        width: Math.max(0, Number(width) || 0),
        height: Math.max(0, Number(height) || 0)
      };
    }
    const boxWidth = Math.min(Math.max(0, Number(width) || 0), viewportW - pad * 2);
    const boxHeight = Math.min(Math.max(0, Number(height) || 0), viewportH - pad * 2);
    let x = Number.isFinite(Number(left)) ? Number(left) : pad;
    let y = Number.isFinite(Number(top)) ? Number(top) : pad;
    if (x + boxWidth > viewportW - pad) x = viewportW - pad - boxWidth;
    if (y + boxHeight > viewportH - pad) y = viewportH - pad - boxHeight;
    return {
      left: Math.max(pad, x),
      top: Math.max(pad, y),
      width: boxWidth,
      height: boxHeight
    };
  }

  function popupScrollDelta(event = {}) {
    const mode = Number(event.deltaMode) || 0;
    const scale = mode === 1 ? 16 : mode === 2 ? 240 : 1;
    const x = Number(event.deltaX);
    const y = Number(event.deltaY);
    return {
      x: Number.isFinite(x) ? x * scale : 0,
      y: Number.isFinite(y) ? y * scale : 0
    };
  }

  // 拖选过程中不能把「译」盖到内嵌帧上，否则松手事件会打在按钮上，选区被清掉。
  // 子帧已经结束手势后再上报，接收方不能因为自己还记着 pointerdown 就把这次显示吞掉。
  // 一旦出现，空的 selectionchange 也不能把它收掉，否则来不及点。
  function bubbleGestureAction({
    pointerDown = false,
    hasSelection = false,
    explicitDismiss = false,
    latched = false,
    fromRelay = false
  } = {}) {
    if (explicitDismiss) return "hide";
    if (fromRelay && hasSelection) return "show";
    if (pointerDown) return hasSelection ? "defer" : "ignore";
    if (hasSelection) return "show";
    if (latched) return "hold";
    return "hide";
  }

  return {
    frameNeedsSelectionBridge,
    translateClientRect,
    rectIntersectsViewport,
    lastIntersectingRect,
    clampPopupRect,
    popupScrollDelta,
    bubbleGestureAction
  };
})();

if (typeof module !== "undefined" && module.exports && typeof window === "undefined") {
  module.exports = LexiLoopSelectionBridge;
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
(() => {
  if (window.__lexiloopLoaded) return;
  window.__lexiloopLoaded = true;

  const SETTINGS_KEY = "lexiloopSettings";
  const DEFAULT_SETTINGS = { selectionBubbleEnabled: true, enhancedPdfEnabled: true };
  const TEXT_CONTROL_TYPES = new Set(["text", "search", "url", "tel", "email"]);
  const SELECTION_CACHE_MS = 1200;
  const usesIntegratedPdfToolbar = document.documentElement.hasAttribute("data-lexiloop-pdf-reader")
    && (location.protocol === "chrome-extension:" || Boolean(window.__lexiloopPreview));

  let settings = { ...DEFAULT_SETTINGS };
  let bubble;
  let card;
  let lastSelection = null;
  let lastSelectionAt = 0;
  let lastResult = null;
  let translateToken = 0;
  let selectionTimer;
  let composing = false;
  let auxiliarySelectionUntil = 0;
  let selectionUsesFixed = false;
  let pointerDown = false;
  let deferredSelection = null;
  let bubbleLatched = false;
  let gestureFinishedAt = 0;
  let revealTimer = 0;
  let relayNonce = 0;
  let relayAcked = false;
  let relaySource = null;
  const REVEAL_DELAY_MS = 90;
  let cardPinned = false;
  let cardMoved = false;
  let cardPosition = null;
  const hookedFrames = new WeakSet();
  const boundFrameDocuments = new WeakSet();

  loadSettings();
  if (document.documentElement) document.documentElement.dataset.lexiloopFrame = "1";

  document.addEventListener("compositionstart", () => { composing = true; }, true);
  document.addEventListener("compositionend", () => {
    composing = false;
    scheduleSelectionCheck(80);
  }, true);
  document.addEventListener("selectionchange", () => scheduleSelectionCheck(90), true);
  document.addEventListener("mouseup", (event) => {
    const tag = event.target?.tagName;
    if (pathHasOpenShadow(event) || tag === "IFRAME" || tag === "FRAME") markAuxiliarySelection();
    finishSelectionGesture();
  }, true);
  document.addEventListener("pointerup", () => {
    broadcastPointerUp();
    finishSelectionGesture();
  }, true);
  // 松手发生在 iframe 里时，父页面的 document 收不到 pointerup。window 上再听一次。
  window.addEventListener("pointerup", () => finishSelectionGesture(), true);
  window.addEventListener("mouseup", () => finishSelectionGesture(), true);
  document.addEventListener("pointercancel", () => finishSelectionGesture(), true);
  document.addEventListener("pointermove", (event) => {
    if (pointerDown && event.buttons === 0) finishSelectionGesture();
  }, true);
  document.addEventListener("keyup", (event) => {
    if (event.key === "Escape") {
      forceDismiss();
      return;
    }
    if (pathHasOpenShadow(event)) markAuxiliarySelection();
    if (String(event.key || "").startsWith("Arrow") || event.key === "Shift" || event.key === "Home" || event.key === "End") {
      scheduleSelectionCheck(36, event);
    }
  }, true);
  document.addEventListener("beforeinput", clearSelectionCache, true);
  document.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    pointerDown = true;
    deferredSelection = null;
    if (event.target.closest?.(".lexiloop-root")) return;
    auxiliarySelectionUntil = 0;
    clearSelectionCache();
    notifyOutside();
  }, true);
  window.addEventListener("wheel", (event) => {
    if (!card) return;
    const rect = card.getBoundingClientRect();
    const overCard = card.contains(event.target)
      || (event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom);
    if (!overCard) return;
    const scroller = card.querySelector(".lexiloop-card-scroll");
    if (!scroller) return;
    event.preventDefault();
    event.stopPropagation();
    const delta = LexiLoopSelectionBridge.popupScrollDelta(event);
    scroller.scrollTop += delta.y;
    scroller.scrollLeft += delta.x;
  }, { capture: true, passive: false });
  window.addEventListener("resize", () => {
    if (card) fitCardIntoViewport(card);
  });
  window.addEventListener("blur", () => {
    bindReachableFrames(document);
    // 子帧里的 mouseup 不一定会进父页面的内容脚本。
    // 焦点进嵌入帧后改读子文档选区。
    watchBridgedSelection();
  }, true);
  installSelectionBridge();
  if (usesIntegratedPdfToolbar) {
    document.addEventListener("lexiloop:pdf-hide-translation-ui", hideAll);
    document.addEventListener("lexiloop:pdf-translate-selection", translateIntegratedPdfSelection);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[SETTINGS_KEY]) return;
    settings = { ...DEFAULT_SETTINGS, ...(changes[SETTINGS_KEY].newValue || {}) };
    if (!settings.selectionBubbleEnabled) hideBubble(true);
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type !== "GET_SELECTION") return;
    const selection = readSelection(true, true);
    if (selection) {
      sendResponse({ ...selection, rect: undefined, source: currentSource() });
      return;
    }
    // 快捷键会发给页面里所有 frame，只采用第一个回复：没有选区的 iframe 不回复；
    // 顶层页面晚一点再回复空结果，让 iframe（在线编辑器、邮件正文）里真正的选区先到
    if (window !== window.top) return;
    setTimeout(() => sendResponse({ text: "", context: "" }), 150);
    return true;
  });

  async function loadSettings() {
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      settings = { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] || {}) };
      if (!settings.selectionBubbleEnabled) hideBubble(true);
    } catch {
      settings = { ...DEFAULT_SETTINGS };
    }
  }

  function scheduleSelectionCheck(delay, event) {
    if (composing || event?.target?.closest?.(".lexiloop-root")) return;
    rememberSelection(readSelection(false));
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(handleSelection, delay);
  }

  function handleSelection() {
    const selection = readSelection(true);
    presentSelection(selection);
  }

  function readSelection(allowCached = false, forceAuxiliary = false) {
    const activeElement = deepActiveElement();
    const selection = isTextControl(activeElement)
      ? readTextControlSelection(activeElement)
      : readDomSelection(forceAuxiliary);
    if (selection) return selection;
    return allowCached && Date.now() - lastSelectionAt <= SELECTION_CACHE_MS ? lastSelection : null;
  }

  function rememberSelection(selection) {
    if (!selection?.text || !selection.rect) return;
    const changed = selection.text !== lastSelection?.text
      || selection.context !== lastSelection?.context;
    lastSelection = selection;
    lastSelectionAt = Date.now();
    selectionUsesFixed = Boolean(selection.fixed);
    if (changed) lastResult = null;
  }

  function clearSelectionCache() {
    lastSelection = null;
    lastSelectionAt = 0;
    lastResult = null;
    selectionUsesFixed = false;
  }

  function readTextControlSelection(element) {
    if (!isTextControl(element) || typeof element.selectionStart !== "number") return null;
    const start = element.selectionStart;
    const end = element.selectionEnd;
    if (start === end) return null;

    const rawText = element.value.slice(start, end);
    const text = cleanSelectionText(rawText);
    if (!text) return null;

    return {
      text,
      context: cleanSelectionText(element.value).slice(0, 300),
      rect: getTextControlSelectionRect(element, start, end)
    };
  }

  function readDomSelection(forceAuxiliary = false) {
    const local = readLocalDomSelection();
    if (local) return local;
    if (!auxiliarySelectionAllowed(forceAuxiliary)) return null;
    return readBridgedFrameSelection(window, 0, 0, new Set())
      || readOpenShadowSelection(document, window, 0, 0);
  }

  function readLocalDomSelection() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;

    if (usesIntegratedPdfToolbar && window.LexiLoopPdfSelection) {
      const sourceRange = selection.getRangeAt(0);
      const container = sourceRange.commonAncestorContainer.nodeType === Node.TEXT_NODE
        ? sourceRange.commonAncestorContainer.parentElement
        : sourceRange.commonAncestorContainer;
      const textLayer = container?.closest?.(".textLayer");
      const pdfSelection = textLayer
        ? window.LexiLoopPdfSelection.readTextLayerSelection(selection, textLayer, { mutate: true })
        : null;
      if (pdfSelection) {
        const rect = lastVisibleRect(pdfSelection.range.getClientRects())
          || pdfSelection.range.getBoundingClientRect();
        return isVisibleRect(rect)
          ? { text: pdfSelection.text, context: pdfSelection.context, rect }
          : null;
      }
    }

    const text = cleanSelectionText(selection.toString());
    if (!text) return null;

    const range = selection.getRangeAt(0);
    const rect = lastVisibleRect(range.getClientRects()) || range.getBoundingClientRect();
    if (!isVisibleRect(rect)) return null;

    const container = range.commonAncestorContainer.nodeType === Node.TEXT_NODE
      ? range.commonAncestorContainer.parentElement
      : range.commonAncestorContainer;
    const editingRoot = container?.closest?.("[contenteditable]:not([contenteditable='false']), [role='textbox']");
    const contextNode = editingRoot || container?.closest?.("p, li, blockquote, article, section") || container;
    const context = cleanSelectionText(contextNode?.innerText || contextNode?.textContent || text).slice(0, 300);
    return { text, context, rect };
  }

  function getTextControlSelectionRect(element, start, end) {
    const style = getComputedStyle(element);
    const elementRect = element.getBoundingClientRect();
    const mirror = document.createElement("div");
    const marker = document.createElement("span");
    const copiedProperties = [
      "boxSizing", "width", "height", "overflowX", "overflowY", "borderTopWidth",
      "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "paddingTop", "paddingRight",
      "paddingBottom", "paddingLeft", "fontStyle", "fontVariant", "fontWeight", "fontStretch",
      "fontSize", "fontSizeAdjust", "lineHeight", "fontFamily", "textAlign", "textTransform",
      "textIndent", "textDecoration", "letterSpacing", "wordSpacing", "tabSize", "direction"
    ];

    Object.assign(mirror.style, {
      position: "fixed",
      zIndex: "-1",
      top: `${elementRect.top}px`,
      left: `${elementRect.left}px`,
      visibility: "hidden",
      pointerEvents: "none",
      whiteSpace: element.tagName === "INPUT" ? "pre" : "pre-wrap",
      overflowWrap: element.tagName === "INPUT" ? "normal" : "break-word"
    });
    copiedProperties.forEach((property) => { mirror.style[property] = style[property]; });

    mirror.textContent = element.value.slice(0, start);
    marker.textContent = element.value.slice(start, end) || "\u200b";
    mirror.appendChild(marker);
    mirror.appendChild(document.createTextNode(element.value.slice(end) || "."));
    (element.ownerDocument?.documentElement || document.documentElement).appendChild(mirror);
    mirror.scrollTop = element.scrollTop;
    mirror.scrollLeft = element.scrollLeft;

    const rect = lastVisibleRect(marker.getClientRects()) || marker.getBoundingClientRect();
    const boundedRect = {
      left: Math.min(Math.max(rect.left, elementRect.left), elementRect.right),
      right: Math.min(Math.max(rect.right, elementRect.left), elementRect.right),
      top: Math.min(Math.max(rect.top, elementRect.top), elementRect.bottom),
      bottom: Math.min(Math.max(rect.bottom, elementRect.top), elementRect.bottom),
      width: Math.max(1, Math.min(rect.width, elementRect.width)),
      height: Math.max(1, Math.min(rect.height, elementRect.height))
    };
    mirror.remove();
    return boundedRect;
  }

  function deepActiveElement() {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  function isTextControl(element) {
    if (!element || element.disabled) return false;
    if (element.tagName === "TEXTAREA") return true;
    return element.tagName === "INPUT" && TEXT_CONTROL_TYPES.has(String(element.type || "text").toLowerCase());
  }

  function lastVisibleRect(rectList) {
    return [...(rectList || [])].reverse().find(isVisibleRect) || null;
  }

  function isVisibleRect(rect) {
    return Boolean(rect && Number.isFinite(rect.left) && Number.isFinite(rect.top) && (rect.width || rect.height));
  }

  function cleanSelectionText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function showBubble(rect) {
    if (usesIntegratedPdfToolbar) return;
    if (!bubble) {
      bubble = document.createElement("button");
      bubble.className = "lexiloop-root lexiloop-bubble";
      bubble.type = "button";
      bubble.setAttribute("aria-label", "翻译所选文本");
      bubble.title = "用 LexiLoop 翻译";
      // 字形放进 shadow，避免 Google Sites 的按钮/图标字体把「译」画成别的字符。
      const shadow = bubble.attachShadow({ mode: "open" });
      shadow.innerHTML = "<style>:host{color:#fff}span{font:650 15px/1 'PingFang SC','Hiragino Sans GB','Noto Sans SC','Microsoft YaHei',sans-serif;color:#fff}</style><span>译</span>";
      bubble.addEventListener("mousedown", (event) => event.preventDefault());
      bubble.addEventListener("click", translateSelection);
      document.documentElement.appendChild(bubble);
    }
    bubbleLatched = true;

    placeBubble(bubble, rect, 38, 10);
    bubble.classList.add("is-visible");
  }

  async function translateSelection() {
    // 存一份当前选区：等结果期间用户可能已经选了别的词
    const selection = lastSelection;
    if (!selection) return;
    const token = ++translateToken;
    if (!cardPinned) {
      cardMoved = false;
      cardPosition = null;
    }
    hideBubble(true);
    showCard(selection.rect, { loading: true, original: selection.text }, selection);

    try {
      const response = await chrome.runtime.sendMessage({
        type: "TRANSLATE",
        text: selection.text,
        target: "auto",
        context: selection.context,
        trigger: selection.source?.kind === "pdf" ? "pdf-selection" : "selection",
        source: selection.source || currentSource()
      });
      if (token !== translateToken) return;
      if (!response?.ok) throw new Error(response?.error || "翻译失败");
      lastResult = response.result;
      showCard(selection.rect, response.result, selection);
    } catch (error) {
      if (token !== translateToken) return;
      showCard(selection.rect, { error: error.message, original: selection.text }, selection);
    }
  }

  function translateIntegratedPdfSelection(event) {
    const text = cleanSelectionText(event.detail?.text);
    const rect = event.detail?.rect;
    if (!text || text.length > 2000 || !isVisibleRect(rect)) return;
    lastSelection = {
      text,
      context: cleanSelectionText(event.detail?.context || text).slice(0, 420),
      rect,
      // 阅读器提供的来源：文献、页码、PDF 指纹，用来从词库跳回原文
      source: event.detail?.source && typeof event.detail.source === "object" ? event.detail.source : null
    };
    lastResult = null;
    translateSelection();
  }

  function currentSource() {
    const root = document.documentElement;
    const source = {
      title: root.hasAttribute("data-lexiloop-source-title") ? root.dataset.lexiloopSourceTitle : document.title,
      url: root.hasAttribute("data-lexiloop-source-url") ? root.dataset.lexiloopSourceUrl : location.href
    };
    // 在 LexiLoop 阅读器里（快捷键查词）：带上文献、PDF 指纹与当前页
    if (root.hasAttribute("data-lexiloop-pdf-reader")) {
      source.kind = "pdf";
      source.paperId = root.dataset.lexiloopPaperId || "";
      source.documentKey = root.dataset.lexiloopDocumentKey || "";
      source.page = Number(root.dataset.lexiloopCurrentPage) || 0;
      if (!/^https?:/i.test(source.url)) source.url = "";
    }
    return source;
  }

  function cardHeadHtml() {
    return `<div class="lexiloop-card-head" data-drag title="拖动移动">
      <strong>LexiLoop</strong>
      <div class="lexiloop-card-tools">
        <button class="lexiloop-icon-button" data-pin type="button" aria-pressed="${cardPinned ? "true" : "false"}" title="${cardPinned ? "取消置顶" : "置顶，点击页面其他地方时保持打开"}" aria-label="${cardPinned ? "取消置顶" : "置顶"}">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4.5h6l-1.2 6.2 3.2 1.8v1.5H7v-1.5l3.2-1.8L9 4.5Z"/><path d="M12 14v5.5"/></svg>
        </button>
        <button class="lexiloop-icon-button" data-close type="button" aria-label="关闭" title="关闭">×</button>
      </div>
    </div>`;
  }

  function showCard(rect, state, selection = lastSelection) {
    const keepPinned = cardPinned;
    const keepPos = cardMoved || cardPinned ? cardPosition : null;
    removeCard();
    cardPinned = keepPinned;
    cardPosition = keepPos;
    card = document.createElement("section");
    card.className = "lexiloop-root lexiloop-card";
    if (keepPinned) card.classList.add("is-pinned");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "LexiLoop 翻译结果");
    card.setAttribute("popover", "manual");

    if (state.loading) {
      card.innerHTML = `
        ${cardHeadHtml()}
        <div class="lexiloop-card-scroll">
          <p class="lexiloop-original">${escapeHtml(state.original)}</p>
          <div class="lexiloop-skeleton"></div>
        </div>`;
    } else if (state.error) {
      card.innerHTML = `
        ${cardHeadHtml()}
        <div class="lexiloop-card-scroll">
          <p class="lexiloop-original">${escapeHtml(state.original)}</p>
          <p class="lexiloop-error">${escapeHtml(state.error)}</p>
        </div>`;
    } else {
      card.innerHTML = `
        ${cardHeadHtml()}
        <div class="lexiloop-card-scroll">
          <div class="lexiloop-card-body">
            <div class="lexiloop-term-row">
              <div class="lexiloop-title-line">
                <p class="lexiloop-original">${escapeHtml(state.original)}</p>
                ${speakButtonMarkup(state.original)}
              </div>
              ${phoneticMarkup(state.phonetics)}
            </div>
            ${meaningsMarkup(state)}
            <p class="lexiloop-recorded">${state.recorded === false ? "长句只翻译，不收录进词库" : `已自动收录 · 第 ${Number(state.translationCount || 1)} 次翻译`}</p>
          </div>
        </div>
        <div class="lexiloop-actions">
          <span>${escapeHtml(state.service || "翻译服务")}</span>
          <button data-panel type="button">打开个人中心</button>
        </div>`;
    }

    bindCardInteractions(card, state, selection);
    document.documentElement.appendChild(card);
    openCard(card);
    if (keepPos) applyCardPosition(card, keepPos);
    else placeBubble(card, rect, 360, 12);
    requestAnimationFrame(() => {
      card?.classList.add("is-visible");
      if (card) fitCardIntoViewport(card);
    });
  }

  function bindCardInteractions(element, state, selection) {
    element.addEventListener("pointerdown", (event) => event.stopPropagation(), true);
    element.addEventListener("mousedown", (event) => event.stopPropagation());
    element.querySelector("[data-close]")?.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      forceDismiss();
    });
    element.querySelector("[data-pin]")?.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    element.querySelector("[data-pin]")?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      togglePin();
    });
    element.querySelector("[data-drag]")?.addEventListener("pointerdown", (event) => startCardDrag(element, event));
    element.querySelector("[data-speak]")?.addEventListener("click", () => speak(state));
    element.querySelector("[data-panel]")?.addEventListener("click", () => {
      // 用这张卡片自己的选区和结果，不读之后可能已经变化的全局状态
      const cardSelection = selection || lastSelection;
      if (!cardSelection) return;
      const cardResult = !state.loading && !state.error ? state : null;
      chrome.runtime.sendMessage({
        type: "OPEN_IN_PANEL",
        text: cardSelection.text,
        context: cardSelection.context,
        source: cardSelection.source || currentSource(),
        result: cardResult
      });
    });
  }

  function openCard(element) {
    if (typeof element.showPopover === "function") {
      try {
        element.showPopover();
        return;
      } catch { /* 已打开，或当前文档不支持 top layer */ }
    }
    element.classList.add("is-open");
  }

  function applyCardPosition(element, position) {
    element.classList.add("is-overlay");
    element.style.margin = "0";
    element.style.inset = "auto";
    element.style.right = "auto";
    element.style.bottom = "auto";
    element.style.left = `${position.left}px`;
    element.style.top = `${position.top}px`;
  }

  function fitCardIntoViewport(element) {
    if (!element?.isConnected) return;
    const pad = 12;
    const maxWidth = Math.max(240, window.innerWidth - pad * 2);
    const maxHeight = Math.max(180, Math.min(520, window.innerHeight - pad * 2));
    element.style.maxWidth = `${maxWidth}px`;
    element.style.width = `${Math.min(360, maxWidth)}px`;
    element.style.maxHeight = `${maxHeight}px`;
    element.style.margin = "0";
    element.style.inset = "auto";
    element.style.right = "auto";
    element.style.bottom = "auto";
    const rect = element.getBoundingClientRect();
    const box = LexiLoopSelectionBridge.clampPopupRect({
      left: rect.left,
      top: rect.top,
      width: Math.min(rect.width || 360, maxWidth),
      height: Math.min(element.scrollHeight || rect.height || 180, maxHeight),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      padding: pad
    });
    element.style.left = `${box.left}px`;
    element.style.top = `${box.top}px`;
    const available = Math.max(180, Math.min(520, window.innerHeight - pad - box.top));
    element.style.maxHeight = `${available}px`;
    const contentHeight = element.scrollHeight || box.height;
    element.style.height = contentHeight > available ? `${available}px` : "auto";
    cardPosition = { left: box.left, top: box.top };
  }

  function startCardDrag(element, event) {
    if (event.button !== 0 || event.target.closest("button, a, input, textarea")) return;
    const origin = element.getBoundingClientRect();
    const offsetX = event.clientX - origin.left;
    const offsetY = event.clientY - origin.top;
    element.classList.add("is-dragging");
    element.classList.add("is-overlay");
    try { element.setPointerCapture(event.pointerId); } catch { /* 捕获失败仍可跟指针 */ }
    const move = (ev) => {
      const width = element.getBoundingClientRect().width || origin.width;
      const height = element.getBoundingClientRect().height || origin.height;
      const box = LexiLoopSelectionBridge.clampPopupRect({
        left: ev.clientX - offsetX,
        top: ev.clientY - offsetY,
        width,
        height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        padding: 8
      });
      applyCardPosition(element, box);
      cardPosition = { left: box.left, top: box.top };
      cardMoved = true;
    };
    const end = () => {
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", end);
      element.removeEventListener("pointercancel", end);
      element.classList.remove("is-dragging");
    };
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerup", end);
    element.addEventListener("pointercancel", end);
    event.preventDefault();
  }

  function togglePin() {
    cardPinned = !cardPinned;
    card?.classList.toggle("is-pinned", cardPinned);
    const button = card?.querySelector("[data-pin]");
    if (button) {
      button.setAttribute("aria-pressed", cardPinned ? "true" : "false");
      button.title = cardPinned ? "取消置顶" : "置顶，点击页面其他地方时保持打开";
      button.setAttribute("aria-label", cardPinned ? "取消置顶" : "置顶");
    }
    if (cardPinned && card) {
      const rect = card.getBoundingClientRect();
      cardPosition = { left: rect.left, top: rect.top };
      cardMoved = true;
    }
  }

  function notifyOutside() {
    if (window !== window.top) {
      try { window.parent.postMessage({ channel: selectionRelay, type: "outside" }, "*"); } catch { /* detached */ }
      return;
    }
    bubbleLatched = false;
    deferredSelection = null;
    relayVisible = false;
    publishedText = "";
    hideBubble(true);
    if (!cardPinned) removeCard();
  }

  function forceDismiss() {
    cardPinned = false;
    cardMoved = false;
    cardPosition = null;
    bubbleLatched = false;
    deferredSelection = null;
    relayVisible = false;
    publishedText = "";
    hideBubble(true);
    removeCard();
    if (window !== window.top) {
      try { window.parent.postMessage({ channel: selectionRelay, type: "dismiss" }, "*"); } catch { /* detached */ }
    }
  }

  function meaningsMarkup(state) {
    const groups = Array.isArray(state.meanings) ? state.meanings.filter((group) => group?.definitions?.length) : [];
    if (!groups.length) return `<p class="lexiloop-translation">${escapeHtml(state.translated)}</p>`;

    return `<div class="lexiloop-meanings">${groups.map((group) => `
      <div class="lexiloop-meaning-row">
        <span>${escapeHtml(group.partOfSpeech || "释义")}</span>
        ${group.definitions.length === 1
          ? `<p>${escapeHtml(group.definitions[0])}</p>`
          : `<ol>${group.definitions.map((definition) => `<li>${escapeHtml(definition)}</li>`).join("")}</ol>`}
      </div>`).join("")}</div>`;
  }

  function phoneticMarkup(phonetics = {}) {
    const values = [];
    if (phonetics.uk) values.push(`英 /${trimSlashes(phonetics.uk)}/`);
    if (phonetics.us) values.push(`美 /${trimSlashes(phonetics.us)}/`);
    if (!values.length && phonetics.generic) values.push(`/${trimSlashes(phonetics.generic)}/`);
    return values.length
      ? `<p class="lexiloop-phonetic">${values.map(escapeHtml).join("&nbsp;&nbsp;")}</p>`
      : "";
  }

  function speakButtonMarkup(text) {
    if (!canSpeak(text)) return "";
    return `<button class="lexiloop-speak" data-speak type="button" title="播放发音" aria-label="播放 ${escapeHtml(text)} 的发音">
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a9 9 0 0 1 0 12"/></svg>
    </button>`;
  }

  function canSpeak(text) {
    return Boolean(String(text || "").trim()) && String(text).trim().length <= 120;
  }

  function speak(result) {
    const text = String(result.original || "").trim();
    if (!canSpeak(text)) return;
    const audioUrl = result.audio?.us || result.audio?.uk || result.audio?.generic;
    if (audioUrl) {
      const audio = new Audio(audioUrl);
      audio.play().catch(() => speakWithSystem(text, result.detectedLanguage));
      return;
    }
    speakWithSystem(text, result.detectedLanguage);
  }

  function speakWithSystem(text, language) {
    if (!("speechSynthesis" in window)) return;
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = String(language || "").startsWith("zh") ? "zh-CN" : "en-US";
    utterance.rate = 0.92;
    speechSynthesis.speak(utterance);
  }

  function trimSlashes(value) {
    return String(value || "").replace(/^\/+|\/+$/g, "");
  }

  function placeBubble(element, rect, width, gap) {
    element.classList.toggle("is-overlay", selectionUsesFixed);
    if (selectionUsesFixed) positionFixed(element, rect, width, gap);
    else positionNear(element, rect, width, gap);
  }

  function positionFixed(element, rect, width, gap) {
    const viewportPadding = 12;
    const effectiveWidth = Math.min(width, window.innerWidth - viewportPadding * 2);
    const left = Math.min(
      Math.max(viewportPadding, rect.left),
      window.innerWidth - effectiveWidth - viewportPadding
    );
    const estimatedHeight = element.classList.contains("lexiloop-card") ? 330 : 38;
    const fitsBelow = rect.bottom + gap + estimatedHeight < window.innerHeight;
    const top = fitsBelow
      ? rect.bottom + gap
      : Math.max(viewportPadding, rect.top - estimatedHeight - gap);
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  }

  function positionNear(element, rect, width, gap) {
    const viewportPadding = 12;
    const effectiveWidth = Math.min(width, window.innerWidth - viewportPadding * 2);
    const left = Math.min(
      Math.max(viewportPadding, rect.left + window.scrollX),
      window.scrollX + window.innerWidth - effectiveWidth - viewportPadding
    );
    const estimatedHeight = element.classList.contains("lexiloop-card") ? 330 : 38;
    const fitsBelow = rect.bottom + gap + estimatedHeight < window.innerHeight;
    const top = fitsBelow
      ? rect.bottom + window.scrollY + gap
      : Math.max(window.scrollY + viewportPadding, rect.top + window.scrollY - estimatedHeight - gap);
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  }

  function hideBubble(force = false) {
    if (!force && bubbleLatched) return;
    if (force) bubbleLatched = false;
    bubble?.classList.remove("is-visible");
  }

  function broadcastPointerUp() {
    let frames = [];
    try { frames = [...document.querySelectorAll("iframe, frame")]; } catch { frames = []; }
    frames.forEach((frame) => {
      try { frame.contentWindow?.postMessage({ channel: selectionRelay, type: "pointerup" }, "*"); } catch { /* 跨域帧读不到 */ }
    });
  }

  function finishSelectionGesture() {
    const wasDown = pointerDown;
    pointerDown = false;
    gestureFinishedAt = Date.now();
    const live = readSelection(false);
    if (live) {
      rememberSelection(live);
      deferredSelection = live;
    }
    // pointerup 有时比选区提交更早，也比 mouseup 更早。
    // 此刻如果立刻把「译」盖到内嵌帧上，松手会打在按钮上，选区被清掉，按钮闪一下就没了。
    if (!wasDown && !live && !deferredSelection) return;
    scheduleReveal();
  }

  function scheduleReveal() {
    clearTimeout(revealTimer);
    revealTimer = setTimeout(() => {
      revealTimer = 0;
      pointerDown = false;
      handleSelection();
    }, REVEAL_DELAY_MS);
  }

  function removeCard() {
    if (!card) return;
    try { if (card.matches(":popover-open")) card.hidePopover(); } catch { /* already closed */ }
    card.remove();
    card = null;
  }

  function hideCard() {
    if (cardPinned) return;
    removeCard();
  }

  function hideAll() {
    forceDismiss();
  }

  function escapeHtml(value) {
    return String(value || "").replace(/[&<>'"]/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"
    })[char]);
  }

  function markAuxiliarySelection() {
    auxiliarySelectionUntil = Date.now() + 1600;
  }

  function auxiliarySelectionAllowed(force) {
    if (force || Date.now() < auxiliarySelectionUntil) return true;
    const active = document.activeElement;
    if (active && (active.tagName === "IFRAME" || active.tagName === "FRAME") && canBridgeFrame(active)) return true;
    const deep = deepActiveElement();
    return Boolean(deep && typeof ShadowRoot !== "undefined" && deep.getRootNode?.() instanceof ShadowRoot);
  }

  function pathHasOpenShadow(event) {
    const path = typeof event?.composedPath === "function" ? event.composedPath() : [];
    return path.some((node) => typeof ShadowRoot !== "undefined" && node instanceof ShadowRoot);
  }

  const selectionRelay = "lexiloop-selection-relay";
  let publishedText = "";
  let relayVisible = false;

  function plainRect(rect) {
    if (!isVisibleRect(rect)) return null;
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    };
  }

  function presentSelection(selection, fromRelay = false) {
    if (!fromRelay && revealTimer) {
      if (selection?.text) {
        rememberSelection(selection);
        deferredSelection = selection;
      }
      return;
    }
    const candidate = selection?.text && selection.text.length <= 500
      ? selection
      : deferredSelection;
    const action = LexiLoopSelectionBridge.bubbleGestureAction({
      pointerDown,
      hasSelection: Boolean(candidate?.text) && candidate.text.length <= 500,
      explicitDismiss: false,
      latched: bubbleLatched && (window === window.top || relayVisible),
      fromRelay
    });
    if (action === "defer") {
      rememberSelection(candidate);
      deferredSelection = candidate;
      return;
    }
    if (action === "ignore" || action === "hold") return;
    if (action === "hide") {
      deferredSelection = null;
      // 内嵌帧里的选区经常在松手后被页面清掉。这时不能向上发 hide，否则顶层「译」刚出现就被收掉。
      if (window !== window.top) return;
      if (fromRelay && bubbleLatched) return;
      relayVisible = false;
      hideBubble(true);
      return;
    }
    deferredSelection = null;
    rememberSelection(candidate);
    if (!settings.selectionBubbleEnabled || card || usesIntegratedPdfToolbar) return;
    publishedText = candidate.text;
    if (window !== window.top) {
      relayShow(candidate);
      return;
    }
    relayVisible = fromRelay;
    showBubble(candidate.rect);
  }

  function relayShow(candidate) {
    const rect = plainRect(candidate.rect);
    if (!rect) {
      showBubble(candidate.rect);
      return;
    }
    const nonce = ++relayNonce;
    relayAcked = false;
    try {
      window.parent.postMessage({
        channel: selectionRelay,
        type: "show",
        text: candidate.text,
        context: candidate.context || "",
        rect
      }, "*");
    } catch {
      showBubble(candidate.rect);
      return;
    }
    // 父页面没接住时，在当前帧自己画。延迟已经过了松手，不会再把 mouseup 抢走。
    setTimeout(() => {
      if (nonce !== relayNonce || relayAcked) return;
      showBubble(candidate.rect);
    }, 180);
  }

  function ackRelay(source) {
    if (!source) return;
    try { source.postMessage({ channel: selectionRelay, type: "ack" }, "*"); } catch { /* detached */ }
  }

  function relayedSelection(data, frame) {
    const box = frame.getBoundingClientRect();
    let rect = LexiLoopSelectionBridge.translateClientRect(data.rect, box.left, box.top);
    if (!rect || !isVisibleRect(rect)) {
      if (!(box.width || box.height)) return null;
      rect = { left: box.left, top: box.top, right: box.left + 8, bottom: box.top + 8, width: 8, height: 8 };
    }
    if (window === window.top && !LexiLoopSelectionBridge.rectIntersectsViewport(rect, window.innerWidth, window.innerHeight)) {
      const left = Math.min(Math.max(rect.left, 12), Math.max(12, window.innerWidth - 48));
      const top = Math.min(Math.max(rect.top, 12), Math.max(12, window.innerHeight - 48));
      rect = { left, top, right: left + 8, bottom: top + 8, width: 8, height: 8 };
    }
    const text = cleanSelectionText(data.text);
    if (!text || text.length > 500) return null;
    return {
      text,
      context: cleanSelectionText(data.context || text).slice(0, 300),
      rect,
      fixed: true
    };
  }

  function installSelectionRelay() {
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (!data || data.channel !== selectionRelay) return;
      if (data.type === "ack") {
        relayAcked = true;
        ackRelay(relaySource);
        relaySource = null;
        return;
      }
      if (data.type === "pointerup") {
        // 来自父页面：松手发生在内嵌帧外面时，子帧收不到自己的 pointerup。
        broadcastPointerUp();
        finishSelectionGesture();
        return;
      }
      let frames = [];
      try { frames = [...document.querySelectorAll("iframe, frame")]; } catch { frames = []; }
      const frame = frames.find((item) => item.contentWindow === event.source);
      if (!frame) return;
      if (data.type === "hide") {
        // 顶层一旦显示出「译」，就只接受点击空白或 Esc 关掉。子帧的 hide 多半是选区被页面清掉，不能跟着闪掉。
        if (window !== window.top) {
          try { window.parent.postMessage({ channel: selectionRelay, type: "hide" }, "*"); } catch { /* detached */ }
        }
        return;
      }
      if (data.type === "outside" || data.type === "dismiss") {
        if (window !== window.top) {
          try { window.parent.postMessage({ channel: selectionRelay, type: data.type }, "*"); } catch { /* detached */ }
          return;
        }
        if (data.type === "dismiss") forceDismiss();
        else notifyOutside();
        return;
      }
      if (data.type !== "show") return;
      const selection = relayedSelection(data, frame);
      if (!selection) return;
      relaySource = event.source;
      if (window === window.top) {
        presentSelection(selection, true);
        ackRelay(event.source);
        return;
      }
      relayAcked = false;
      const nonce = ++relayNonce;
      const forwarded = plainRect(selection.rect);
      if (!forwarded) {
        presentSelection(selection, true);
        ackRelay(event.source);
        return;
      }
      try {
        window.parent.postMessage({
          channel: selectionRelay,
          type: "show",
          text: selection.text,
          context: selection.context || "",
          rect: forwarded
        }, "*");
      } catch {
        presentSelection(selection, true);
        ackRelay(event.source);
        return;
      }
      setTimeout(() => {
        if (nonce !== relayNonce || relayAcked) return;
        presentSelection(selection, true);
        ackRelay(event.source);
      }, 180);
    });
  }

  function installSelectionBridge() {
    bindReachableFrames(document);
    installSelectionRelay();
    if (!document.documentElement) return;
    const observer = new MutationObserver(() => scheduleBridgeScan());
    observer.observe(document.documentElement, { childList: true, subtree: true });
    [50, 200, 800, 2000, 5000].forEach((delay) => setTimeout(scheduleBridgeScan, delay));
    setInterval(() => {
      if (usesIntegratedPdfToolbar || document.visibilityState === "hidden") return;
      if (!document.hasFocus() && !bridgeWatchTimer) watchBridgedSelection();
      const local = readLocalDomSelection();
      if (local) {
        if (pointerDown || revealTimer) {
          rememberSelection(local);
          deferredSelection = local;
          return;
        }
        if (local.text === publishedText && bubbleLatched) return;
        presentSelection(local);
        return;
      }
      // 父页面读内嵌帧时，自己的 pointerdown 是 false。不能一看到选区就画按钮，否则会盖住正在拖的选区。
      considerBridgedSelection(readBridgedFrameSelection(window, 0, 0, new Set()));
    }, 280);
  }

  let bridgeScanTimer = 0;
  let bridgeWatchTimer = 0;
  let bridgedStableText = "";
  let bridgedStableAt = 0;
  function considerBridgedSelection(selection) {
    if (!selection?.text || selection.text.length > 500) return;
    rememberSelection(selection);
    deferredSelection = selection;
    if (pointerDown || revealTimer || card) return;
    if (selection.text !== bridgedStableText) {
      bridgedStableText = selection.text;
      bridgedStableAt = Date.now();
      return;
    }
    // 选区连续不变，才当作已经松手。拖选过程中文字一直在变，不会提前把按钮盖上去。
    if (Date.now() - bridgedStableAt < 240) return;
    if (selection.text === publishedText && bubbleLatched) return;
    presentSelection(selection);
  }

  function watchBridgedSelection() {
    if (usesIntegratedPdfToolbar || bridgeWatchTimer) return;
    const started = Date.now();
    const tick = () => {
      bindReachableFrames(document);
      markAuxiliarySelection();
      considerBridgedSelection(readBridgedFrameSelection(window, 0, 0, new Set())
        || readOpenShadowSelection(document, window, 0, 0));
      const elapsed = Date.now() - started;
      if (elapsed < 3200 && (elapsed < 500 || !document.hasFocus())) {
        bridgeWatchTimer = setTimeout(tick, 90);
      } else {
        bridgeWatchTimer = 0;
      }
    };
    tick();
  }

  function scheduleBridgeScan() {
    if (bridgeScanTimer) return;
    bridgeScanTimer = setTimeout(() => {
      bridgeScanTimer = 0;
      bindReachableFrames(document);
    }, 60);
  }

  // Google Sites 自定义 HTML 会写进没有 src 的 about:blank 子帧。
  // content script 只匹配 http/https，读不到那里的选区；右键菜单仍能拿到 selectionText。
  function bindReachableFrames(doc, depth = 0, seen = new Set()) {
    if (!doc || depth > 6 || seen.has(doc)) return;
    seen.add(doc);
    let frames = [];
    try { frames = [...doc.querySelectorAll("iframe, frame")]; } catch { frames = []; }
    frames.forEach((frame) => bindFrameElement(frame, depth, seen));
  }

  function bindFrameElement(frame, depth, seen) {
    if (!hookedFrames.has(frame)) {
      hookedFrames.add(frame);
      frame.addEventListener("load", () => bindFrameDocument(frame, depth));
    }
    bindFrameDocument(frame, depth, seen);
  }

  function bindFrameDocument(frame, depth, seen = new Set()) {
    if (!canBridgeFrame(frame)) return;
    let childDoc;
    try { childDoc = frame.contentDocument; } catch { return; }
    if (!childDoc) return;
    if (!boundFrameDocuments.has(childDoc)) {
      boundFrameDocuments.add(childDoc);
      childDoc.addEventListener("selectionchange", () => {
        markAuxiliarySelection();
        scheduleSelectionCheck(90);
      }, true);
      childDoc.addEventListener("mouseup", () => {
        markAuxiliarySelection();
        finishSelectionGesture();
      }, true);
      childDoc.addEventListener("pointerup", () => {
        markAuxiliarySelection();
        finishSelectionGesture();
      }, true);
      childDoc.addEventListener("keyup", (event) => {
        if (event.key === "Escape") {
          forceDismiss();
          return;
        }
        markAuxiliarySelection();
        if (String(event.key || "").startsWith("Arrow") || event.key === "Shift" || event.key === "Home" || event.key === "End") {
          scheduleSelectionCheck(36, event);
        }
      }, true);
      childDoc.addEventListener("mousedown", (event) => {
        if (event.button !== 0) return;
        pointerDown = true;
        deferredSelection = null;
        if (event.target?.closest?.(".lexiloop-root")) return;
        auxiliarySelectionUntil = 0;
        clearSelectionCache();
        notifyOutside();
      }, true);
    }
    bindReachableFrames(childDoc, depth + 1, seen);
  }

  function canBridgeFrame(frame) {
    try {
      const href = String(frame.contentWindow?.location?.href || "");
      const childDoc = frame.contentDocument;
      if (!childDoc) return false;
      if (childDoc.documentElement?.dataset?.lexiloopFrame === "1") return false;
      if (LexiLoopSelectionBridge.frameNeedsSelectionBridge(href)) return true;
      // 没有 src 的帧内容是脚本写进去的。个别情况下 location 仍报父页面 URL。
      return !frame.getAttribute("src") && !frame.getAttribute("srcdoc");
    } catch {
      return false;
    }
  }

  function readBridgedFrameSelection(win, offsetX, offsetY, seen) {
    let doc;
    try { doc = win.document; } catch { return null; }
    if (!doc || seen.has(doc)) return null;
    seen.add(doc);
    let frames = [];
    try { frames = [...doc.querySelectorAll("iframe, frame")]; } catch { frames = []; }
    for (const frame of frames) {
      const found = readOneBridgedFrame(frame, offsetX, offsetY, seen);
      if (found) return found;
    }
    return null;
  }

  function readOneBridgedFrame(frame, offsetX, offsetY, seen) {
    let childWin;
    let childDoc;
    try {
      childWin = frame.contentWindow;
      childDoc = frame.contentDocument;
    } catch { return null; }
    if (!childWin || !childDoc || seen.has(childDoc)) return null;
    // 子帧有自己的内容脚本时，不再重复绑事件，但父页面仍要能读到选区。
    // 否则消息没传到顶层时，「译」会完全不出现。
    const ownScript = childDoc.documentElement?.dataset?.lexiloopFrame === "1";
    if (!ownScript && !canBridgeFrame(frame)) return null;
    const box = frame.getBoundingClientRect();
    if (!(box.width || box.height)) return null;
    const nextX = offsetX + box.left;
    const nextY = offsetY + box.top;
    return readForeignWindowSelection(childWin, nextX, nextY)
      || readOpenShadowSelection(childDoc, childWin, nextX, nextY)
      || readBridgedFrameSelection(childWin, nextX, nextY, seen);
  }

  function readForeignWindowSelection(win, offsetX, offsetY) {
    let doc;
    try { doc = win.document; } catch { return null; }
    const active = doc.activeElement;
    if (isTextControl(active)) {
      const control = readTextControlSelection(active);
      if (control) {
        const rect = LexiLoopSelectionBridge.translateClientRect(control.rect, offsetX, offsetY);
        return rect && isVisibleRect(rect) ? { ...control, rect, fixed: true } : null;
      }
    }
    const selection = win.getSelection?.();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
    const text = cleanSelectionText(selection.toString());
    if (!text) return null;
    const range = selection.getRangeAt(0);
    const bounds = range.getBoundingClientRect();
    const viewportWidth = win.innerWidth || doc.documentElement?.clientWidth || 0;
    const viewportHeight = win.innerHeight || doc.documentElement?.clientHeight || 0;
    const raw = (viewportWidth && viewportHeight
      ? LexiLoopSelectionBridge.lastIntersectingRect(range.getClientRects(), viewportWidth, viewportHeight)
        || (LexiLoopSelectionBridge.rectIntersectsViewport(bounds, viewportWidth, viewportHeight) ? bounds : null)
      : null) || (isVisibleRect(bounds) ? bounds : null);
    if (!raw) return null;
    const rect = LexiLoopSelectionBridge.translateClientRect(raw, offsetX, offsetY);
    if (!rect || !isVisibleRect(rect)) return null;
    const container = range.commonAncestorContainer.nodeType === Node.TEXT_NODE
      ? range.commonAncestorContainer.parentElement
      : range.commonAncestorContainer;
    const editingRoot = container?.closest?.("[contenteditable]:not([contenteditable='false']), [role='textbox']");
    const contextNode = editingRoot || container?.closest?.("p, li, blockquote, article, section, h1, h2, h3") || container;
    const context = cleanSelectionText(contextNode?.innerText || contextNode?.textContent || text).slice(0, 300);
    return { text, context, rect, fixed: true };
  }

  function readOpenShadowSelection(root, win, offsetX, offsetY) {
    const shadows = [];
    const visit = (node) => {
      let elements;
      try { elements = node.querySelectorAll?.("*"); } catch { return; }
      if (!elements) return;
      for (const element of elements) {
        if (!element.shadowRoot) continue;
        shadows.push(element.shadowRoot);
        visit(element.shadowRoot);
      }
    };
    visit(root);
    for (const shadow of shadows) {
      const selection = shadow.getSelection?.();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) continue;
      const text = cleanSelectionText(selection.toString());
      if (!text) continue;
      const range = selection.getRangeAt(0);
      const raw = LexiLoopSelectionBridge.lastIntersectingRect(range.getClientRects(), win.innerWidth, win.innerHeight)
        || range.getBoundingClientRect();
      if (!isVisibleRect(raw)) continue;
      const rect = offsetX || offsetY
        ? LexiLoopSelectionBridge.translateClientRect(raw, offsetX, offsetY)
        : raw;
      if (!rect || !isVisibleRect(rect)) continue;
      const container = range.commonAncestorContainer.nodeType === Node.TEXT_NODE
        ? range.commonAncestorContainer.parentElement
        : range.commonAncestorContainer;
      return {
        text,
        context: cleanSelectionText(container?.textContent || text).slice(0, 300),
        rect,
        fixed: Boolean(offsetX || offsetY)
      };
    }
    return null;
  }
})();
}

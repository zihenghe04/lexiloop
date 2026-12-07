(() => {
  const MATH_TOKEN_PREFIX = "LEXILOOPMATHEXPRESSION";
  const CODE_TOKEN_PREFIX = "LEXILOOPCODESEGMENT";

  function prepareRichText(value) {
    const codeSegments = [];
    const math = [];
    let markdown = String(value || "").replace(/\r\n?/g, "\n");

    markdown = markdown.replace(/```[^\n]*\n[\s\S]*?```|~~~[^\n]*\n[\s\S]*?~~~|`[^`\n]+`/g, (source) => {
      const token = `${CODE_TOKEN_PREFIX}${codeSegments.length}PLACEHOLDER`;
      codeSegments.push(source);
      return token;
    });

    const addMath = (source, formula, displayMode) => {
      const token = `${MATH_TOKEN_PREFIX}${math.length}PLACEHOLDER`;
      math.push({ formula: String(formula || "").trim(), displayMode, source });
      return token;
    };

    markdown = markdown
      .replace(/\\\[([\s\S]+?)\\\]/g, (source, formula) => addMath(source, formula, true))
      .replace(/\$\$([\s\S]+?)\$\$/g, (source, formula) => addMath(source, formula, true))
      .replace(/\\\((.+?)\\\)/g, (source, formula) => addMath(source, formula, false))
      .replace(/(^|[^\\$])\$([^$\n]+?)\$/g, (source, prefix, formula) => {
        const looksLikeMath = /[\\_^{}=+\-*/]|^[A-Za-z]$/.test(formula);
        return looksLikeMath ? `${prefix}${addMath(source.slice(prefix.length), formula, false)}` : source;
      });

    codeSegments.forEach((source, index) => {
      markdown = markdown.replace(`${CODE_TOKEN_PREFIX}${index}PLACEHOLDER`, source);
    });
    return { markdown, math };
  }

  function renderInto(container, value) {
    const content = String(value || "");
    container.classList.add("is-rich-text");
    if (!globalThis.marked?.parse || !globalThis.DOMPurify?.sanitize) {
      container.textContent = content;
      return;
    }

    const prepared = prepareRichText(content);
    const images = [];
    const renderer = new globalThis.marked.Renderer();
    renderer.image = (href, _title, alt) => {
      const index = images.push({ href, alt }) - 1;
      return `<span data-lexiloop-image="${index}"></span>`;
    };
    const rendered = globalThis.marked.parse(prepared.markdown, {
      gfm: true,
      breaks: true,
      renderer,
      async: false
    });
    const fragment = globalThis.DOMPurify.sanitize(rendered, {
      RETURN_DOM_FRAGMENT: true,
      USE_PROFILES: { html: true },
      FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option", "iframe", "object", "embed", "img", "video", "audio", "source"],
      FORBID_ATTR: ["style", "src", "srcset", "poster"]
    });
    fragment.querySelectorAll("[data-lexiloop-image]").forEach((placeholder) => {
      const image = images[Number(placeholder.dataset.lexiloopImage)];
      const display = image && answerImage(image.href, image.alt);
      placeholder.replaceWith(display || document.createTextNode(image?.alt || "图片不可用"));
    });
    container.replaceChildren(fragment);
    restoreMath(container, prepared.math);
    secureLinks(container);
  }

  function restoreMath(container, expressions) {
    if (!expressions.length) return;
    const pattern = new RegExp(`${MATH_TOKEN_PREFIX}(\\d+)PLACEHOLDER`, "g");
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
      if (walker.currentNode.nodeValue.includes(MATH_TOKEN_PREFIX)) nodes.push(walker.currentNode);
    }

    nodes.forEach((node) => {
      const fragment = document.createDocumentFragment();
      let cursor = 0;
      let match;
      pattern.lastIndex = 0;
      while ((match = pattern.exec(node.nodeValue))) {
        if (match.index > cursor) fragment.append(node.nodeValue.slice(cursor, match.index));
        const expression = expressions[Number(match[1])];
        fragment.append(createMathElement(expression));
        cursor = match.index + match[0].length;
      }
      if (cursor < node.nodeValue.length) fragment.append(node.nodeValue.slice(cursor));
      node.replaceWith(fragment);
    });
  }

  function createMathElement(expression) {
    const element = document.createElement("span");
    element.className = expression?.displayMode ? "pdf-ai-math is-display" : "pdf-ai-math is-inline";
    if (!expression?.formula || !globalThis.katex?.render) {
      element.textContent = expression?.source || "";
      return element;
    }
    try {
      globalThis.katex.render(expression.formula, element, {
        displayMode: expression.displayMode,
        throwOnError: false,
        strict: "ignore",
        trust: false,
        output: "htmlAndMathml"
      });
    } catch {
      element.textContent = expression.source;
      element.classList.add("is-invalid");
    }
    return element;
  }

  function secureLinks(container) {
    container.querySelectorAll("a[href]").forEach((link) => {
      let url;
      try {
        url = new URL(link.href);
      } catch {
        link.removeAttribute("href");
        return;
      }
      if (!["http:", "https:"].includes(url.protocol)) {
        link.removeAttribute("href");
        return;
      }
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    });
  }

  function answerImage(source, alt = "AI 返回的图片", offerDownload = false) {
    if (typeof source !== "string" || source.length > 24_000_000) return null;
    const inline = source.match(/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i);
    let url;
    if (!inline) {
      if (source.length > 8192) return null;
      try { url = new URL(source); } catch { return null; }
      if (url.protocol !== "https:" || url.username || url.password) return null;
    }
    const item = document.createElement("span");
    item.className = "pdf-ai-answer-image";
    const image = document.createElement("img");
    image.alt = alt || "AI 返回的图片";
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";
    image.addEventListener("error", () => {
      const unavailable = document.createElement("span");
      unavailable.textContent = "图片加载失败";
      image.replaceWith(unavailable);
    }, { once: true });
    if (inline) {
      image.src = source;
      item.appendChild(image);
      if (offerDownload) {
        const download = document.createElement("a");
        download.href = source;
        download.download = `lexiloop-ai-${Date.now()}.${inline[1].toLowerCase()}`;
        download.textContent = "保存图片";
        item.appendChild(download);
      }
    } else {
      const load = document.createElement("button");
      load.type = "button";
      load.className = "pdf-ai-message-action";
      load.textContent = `加载图片 · ${url.hostname}`;
      load.title = image.alt;
      load.addEventListener("click", () => {
        image.src = url.href;
        load.replaceWith(image);
      }, { once: true });
      item.appendChild(load);
    }
    return item;
  }

  function pageReferences(value) {
    return [...String(value || "").matchAll(/\[p\.\s*(\d+)(?:\s*[,，]\s*excerpt\s+(\d+))?\s*\]/gi)].map(match => ({
      label: match[0], index: match.index, pageNumber: Number(match[1]), fragmentNumber: match[2] ? Number(match[2]) : null
    }));
  }

  function linkPageReferences(container, maxPage, navigate) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.parentElement?.closest("a,button,pre,code,.pdf-ai-math") && /\[p\./i.test(node.nodeValue)) textNodes.push(node);
    }
    for (const node of textNodes) {
      const text = node.nodeValue;
      const references = pageReferences(text).filter(item => item.pageNumber > 0 && item.pageNumber <= maxPage);
      if (!references.length) continue;
      const fragment = document.createDocumentFragment();
      let cursor = 0;
      for (const reference of references) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "pdf-ai-citation";
        button.textContent = reference.label;
        button.title = `查看原文第 ${reference.pageNumber} 页`;
        button.addEventListener("click", () => navigate(reference));
        fragment.append(text.slice(cursor, reference.index), button);
        cursor = reference.index + reference.label.length;
      }
      fragment.append(text.slice(cursor));
      node.replaceWith(fragment);
    }
  }

  const api = Object.freeze({ prepareRichText, renderInto, answerImage, pageReferences, linkPageReferences });
  globalThis.LexiLoopPdfAiRenderer = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();

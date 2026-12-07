(function initializePdfAiContext(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.LexiLoopPdfAiContext = api;
})(typeof globalThis !== "undefined" ? globalThis : this, () => {
  const STOP_WORDS = new Set([
    "about", "and", "are", "can", "does", "explain", "for", "from", "how", "into", "is", "of", "on", "the", "this", "to", "what", "why", "with"
  ]);

  function pageTextFromItems(items) {
    let text = "";
    let previousEndedLine = false;
    for (const item of Array.isArray(items) ? items : []) {
      const value = String(item?.str || "").replace(/\s+/g, " ").trim();
      if (!value) continue;
      if (text) text += previousEndedLine ? "\n" : " ";
      text += value;
      previousEndedLine = Boolean(item?.hasEOL);
    }
    return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  function selectPdfContext(pages, question, currentPage, options = {}) {
    const normalizedPages = (Array.isArray(pages) ? pages : [])
      .map((page, index) => ({
        pageNumber: Math.max(1, Number(page?.pageNumber || index + 1)),
        text: String(page?.text || "").trim()
      }))
      .filter((page) => page.text);
    const mode = classifyQuestion(question, options.mode, currentPage);
    const defaultPages = mode === "current" ? 1 : mode === "broad" ? 6 : mode === "contextual" ? 5 : 4;
    const defaultChars = mode === "current" ? 8000 : mode === "broad" ? 20_000 : 14_000;
    const maxPages = clampNumber(options.maxPages, 1, 8, defaultPages);
    const maxChars = clampNumber(options.maxChars, 2000, 24_000, defaultChars);
    const tokens = [...new Set([...queryTokens(question), ...(mode === "contextual" ? queryTokens(options.priorQuestion) : [])])];
    if (!normalizedPages.length) return { context: "", pageNumbers: [], citations: [], mode, fragmentCount: 0 };

    if (mode === "current") {
      const page = normalizedPages.find((item) => item.pageNumber === Number(currentPage));
      if (!page) return { context: "", pageNumbers: [], citations: [], mode, fragmentCount: 0 };
      const citations = [];
      const context = appendExcerpt("Relevant current-page excerpt:\n", page, maxChars, citations);
      return { context, pageNumbers: [page.pageNumber], citations, mode, fragmentCount: citations.length };
    }

    if (mode === "broad") {
      const selected = selectBroadPages(normalizedPages, currentPage, maxPages);
      const mapped = samplePages(normalizedPages, Math.min(18, normalizedPages.length));
      const map = mapped
        .map((page) => `[p. ${page.pageNumber}] ${compactSnippet(page.text, 140)}`)
        .join("\n");
      const mapHeader = map ? `Document map:\n${map}\n\nRepresentative excerpts:\n` : "";
      let context = mapHeader && mapHeader.length < maxChars ? mapHeader : "Representative excerpts:\n";
      const citations = [];
      for (const page of selected) {
        context = appendExcerpt(context, { ...page, text: page.text.slice(0, 2600) }, maxChars, citations);
      }
      const fragmentCount = citations.length;
      const pageNumbers = uniqueNumbers(citations.map(page => page.pageNumber));
      if (context.startsWith("Document map:")) {
        for (const page of mapped) {
          if (!citations.some(item => item.pageNumber === page.pageNumber)) {
            citations.push({ pageNumber: page.pageNumber, snippet: compactSnippet(page.text, 120) });
          }
        }
      }
      return {
        context,
        pageNumbers,
        citations,
        mode,
        fragmentCount
      };
    }

    const candidates = mode === "nearby"
      ? normalizedPages.filter(page => nearbyPageNumbers(currentPage).includes(page.pageNumber))
      : normalizedPages;
    const selectedFragments = selectRelevantFragments(candidates, tokens, Number(currentPage), maxPages, question, mode);
    let context = `Reading anchor: [p. ${currentPage}]. Use the other supplied excerpts where relevant.\nRetrieved PDF excerpts:\n`;
    if (!selectedFragments.length) return { context: "", pageNumbers: [], citations: [], mode, fragmentCount: 0 };
    const citations = [];
    for (const fragment of selectedFragments) {
      context = appendExcerpt(context, fragment, maxChars, citations);
    }
    return {
      context,
      pageNumbers: uniqueNumbers(citations.map(fragment => fragment.pageNumber)),
      citations,
      mode,
      fragmentCount: citations.length
    };
  }

  function classifyQuestion(question, requestedMode = "", currentPage) {
    if (["current", "nearby", "contextual", "specific", "broad"].includes(requestedMode)) return requestedMode;
    const value = String(question || "");
    if (/(?:只|仅)(?:限于?|关注|看|读|阅读|参考|基于|根据|依据|使用|分析|解释|总结|用|结合)?\s*(?:当前页|这一页|这页|本页)|\b(?:only|solely)\s+(?:(?:use|read|explain|summarize|look at|focused on|based on)\s+)?(?:the\s+)?(?:current|this)\s+page\b|\b(?:this|current) page only\b/i.test(value)) return "current";
    if (/全文|整份|全篇|整个文档|整篇|整本|whole (?:document|pdf|paper)|entire (?:document|pdf|paper)|throughout the (?:document|paper)/i.test(value)) return "broad";
    if (referencedPages(value).some(page => page !== Number(currentPage)) || /上下文|前后文|上文|下文|前文|后文|前后页|(?:上一|下一|前几|后几|前面几|后面几|其他|其它|相邻)页|跨页|前面(?:的|提到|讲到)|后面(?:的|提到|讲到)|\b(?:context|surrounding (?:pages|text)|earlier|later|cross-page|other pages|previous page|next page)\b/i.test(value)) return "contextual";
    if (/当前页|这一页|这页|本页|current page|this page/i.test(value) || requestedMode === "screenshot") return "nearby";
    if (/总结|概括|主要内容|核心观点|overview|summar|main idea/i.test(value)) return "broad";
    return "specific";
  }

  function nearbyPageNumbers(currentPage) {
    const page = Number(currentPage);
    return [page, page - 1, page + 1].filter(number => Number.isSafeInteger(number) && number > 0);
  }

  function referencedPages(question) {
    return uniqueNumbers([...String(question).matchAll(/第\s*(\d+)\s*页|\b(?:p\.|pages?\b)\s*(\d+)/gi)]
      .map(match => Number(match[1] || match[2])).filter(page => page > 0));
  }

  function selectRelevantFragments(pages, tokens, currentPage, limit, question, mode) {
    const fragments = pages.flatMap((page) => pageFragments(page).map((fragment) => ({
      ...fragment,
      score: scorePage(fragment.text, tokens)
    })));
    const selected = [];
    const add = (fragment, distinctPage = true) => {
      if (selected.length < limit && fragment && !selected.some((item) => item.pageNumber === fragment.pageNumber
        && (distinctPage || item.fragmentNumber === fragment.fragmentNumber))) {
        selected.push(fragment);
      }
    };
    const ranked = fragments.sort((a, b) => b.score - a.score
      || Math.abs(a.pageNumber - currentPage) - Math.abs(b.pageNumber - currentPage)
      || a.pageNumber - b.pageNumber || a.fragmentNumber - b.fragmentNumber);
    const bestByPage = new Map();
    for (const fragment of ranked) if (!bestByPage.has(fragment.pageNumber)) bestByPage.set(fragment.pageNumber, fragment);
    add(bestByPage.get(currentPage));
    for (const page of referencedPages(question)) add(bestByPage.get(page));
    const neighbors = nearbyPageNumbers(currentPage).slice(1).map(page => bestByPage.get(page)).filter(Boolean);
    if (mode === "contextual" || mode === "nearby") neighbors.sort((a, b) => b.score - a.score).forEach(fragment => add(fragment));
    for (const fragment of bestByPage.values()) if (fragment.score > 0) add(fragment);
    for (const fragment of neighbors) add(fragment);
    for (const fragment of ranked) if (fragment.score > 0) add(fragment, false);
    return selected;
  }

  function pageFragments(page, size = 2400, overlap = 240) {
    const text = String(page.text || "").trim();
    const fragments = [];
    let start = 0;
    while (start < text.length) {
      let end = Math.min(text.length, start + size);
      if (end < text.length) {
        const boundary = Math.max(text.lastIndexOf("\n", end), text.lastIndexOf(". ", end), text.lastIndexOf("。", end));
        if (boundary > start + Math.floor(size * 0.55)) end = boundary + 1;
      }
      fragments.push({
        pageNumber: page.pageNumber,
        fragmentNumber: fragments.length + 1,
        text: text.slice(start, end).trim()
      });
      if (end >= text.length) break;
      start = Math.max(start + 1, end - overlap);
    }
    return fragments.filter((fragment) => fragment.text);
  }

  function selectBroadPages(pages, currentPage, limit) {
    const selected = [];
    const add = (page) => {
      if (page && !selected.some((item) => item.pageNumber === page.pageNumber)) selected.push(page);
    };
    add(pages.find((page) => page.pageNumber === Number(currentPage)));
    pages.filter((page) => /\b(?:abstract|introduction|conclusion)\b|摘要|引言|结论/i.test(page.text.slice(0, 1600))).forEach(add);
    add(pages[0]);
    add(pages.at(-1));
    samplePages(pages, limit).forEach(add);
    return selected.slice(0, limit);
  }

  function appendExcerpt(current, excerpt, maxChars, citations) {
    const { pageNumber, fragmentNumber, text } = excerpt;
    const label = `\n[p. ${pageNumber}]\n${fragmentNumber ? `[excerpt ${fragmentNumber}]\n` : ""}`;
    const remaining = maxChars - current.length - label.length;
    if (remaining <= 0) return current;
    const included = text.slice(0, remaining).trim();
    if (!included) return current;
    citations.push({ pageNumber, ...(fragmentNumber ? { fragmentNumber } : {}), snippet: compactSnippet(included, 120) });
    return current + label + included;
  }

  function uniqueNumbers(values) {
    return [...new Set(values.map(Number).filter(Number.isFinite))];
  }

  function queryTokens(value) {
    const text = String(value || "").toLowerCase();
    const tokens = (text.match(/[a-z0-9][a-z0-9'-]{1,}/g) || [])
      .filter((token) => !STOP_WORDS.has(token));
    const cjkRuns = text.match(/[\u3400-\u9fff]+/gu) || [];
    for (const run of cjkRuns) {
      if (run.length === 1) tokens.push(run);
      for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2));
    }
    return [...new Set(tokens)].slice(0, 24);
  }

  function scorePage(text, tokens) {
    const haystack = String(text || "").toLowerCase();
    return tokens.reduce((score, token) => {
      const first = haystack.indexOf(token);
      if (first < 0) return score;
      const second = haystack.indexOf(token, first + token.length);
      return score + (second >= 0 ? 3 : 2);
    }, 0);
  }

  function samplePages(pages, limit) {
    if (pages.length <= limit) return [...pages];
    const sampled = [];
    for (let index = 0; index < limit; index += 1) {
      const pageIndex = Math.round(index * (pages.length - 1) / Math.max(1, limit - 1));
      const page = pages[pageIndex];
      if (page && !sampled.includes(page)) sampled.push(page);
    }
    return sampled;
  }

  function compactSnippet(text, limit) {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, limit);
  }

  function clampNumber(value, minimum, maximum, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, Math.round(number))) : fallback;
  }

  return { pageTextFromItems, selectPdfContext, classifyQuestion, nearbyPageNumbers, pageFragments, queryTokens };
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const { pageTextFromItems, selectPdfContext } = require("../pdf-ai-context.js");

function readerContext(overrides) {
  const source = fs.readFileSync(require.resolve("../pdf-reader.js"), "utf8");
  const functions = source.slice(source.indexOf("async function ensurePdfAiContext("), source.indexOf("async function togglePdfCaptureMode("));
  return vm.runInNewContext(functions + "\nensurePdfAiContext", {
    documentGeneration: 1,
    documentKey: "pdf-fingerprint",
    pdfDocument: { numPages: 2 },
    pdfLibraryPaperId: "paper",
    aiContextPages: [],
    LexiLoopPdfIndex: { INDEX_VERSION: 1 },
    updateAiContextStatus() {},
    ...overrides
  });
}

test("the first PDF AI question can reuse a complete matching document index", async () => {
  const pages = [{ pageNumber: 1, text: "Indexed page 1" }, { pageNumber: 2, text: "Indexed page 2" }];
  const ensure = readerContext({
    LexiLoopPdfLibrary: { async getPdfIndex() { return { version: 1, fingerprint: "pdf-fingerprint", pages }; } },
    readAiPage() { assert.fail("Do not extract PDF pages when the index already contains them"); }
  });
  assert.deepEqual(structuredClone(await ensure()), pages);
});

test("cancelling during PDF text extraction stops the question without starting later pages", async () => {
  const requested = [];
  const controller = new AbortController();
  const ensure = readerContext({
    pdfLibraryPaperId: "",
    readAiPage(page) {
      requested.push(page);
      return new Promise(() => {});
    }
  });
  const result = ensure(controller.signal);
  controller.abort();
  await assert.rejects(result, /已停止生成/);
  assert.deepEqual(requested, [1]);
});

test("builds readable page text from PDF text items", () => {
  assert.equal(pageTextFromItems([
    { str: "Linear maps", hasEOL: true },
    { str: "preserve", hasEOL: false },
    { str: "addition.", hasEOL: true }
  ]), "Linear maps\npreserve addition.");
});

test("selects the current page and lexically relevant PDF pages", () => {
  const result = selectPdfContext([
    { pageNumber: 1, text: "Preface and notation." },
    { pageNumber: 2, text: "Vectors and matrix multiplication." },
    { pageNumber: 3, text: "A linear map preserves vector addition and scalar multiplication." },
    { pageNumber: 4, text: "Eigenvalues and eigenvectors." }
  ], "What does a linear map preserve?", 2);

  assert.equal(result.pageNumbers[0], 2);
  assert.ok(result.pageNumbers.includes(3));
  assert.match(result.context, /\[p\. 3\]/);
});

test("samples the document for broad summary questions", () => {
  const pages = Array.from({ length: 20 }, (_, index) => ({
    pageNumber: index + 1,
    text: `Chapter content on page ${index + 1}.`
  }));
  const result = selectPdfContext(pages, "总结整份文档", 10, { maxPages: 5 });

  assert.equal(result.pageNumbers[0], 10);
  assert.ok(result.pageNumbers.length <= 5);
  assert.match(result.context, /Document map/);
});

test("uses fragment-level retrieval and a bounded context for specific questions", () => {
  const pages = [
    { pageNumber: 1, text: "Unrelated preface. ".repeat(500) },
    { pageNumber: 2, text: `${"General discussion. ".repeat(200)}The spectral theorem applies to normal operators.${" More detail. ".repeat(200)}` },
    { pageNumber: 3, text: "Appendix material. ".repeat(500) }
  ];
  const result = selectPdfContext(pages, "Where is the spectral theorem discussed?", 1);

  assert.equal(result.mode, "specific");
  assert.ok(result.pageNumbers.includes(2));
  assert.ok(result.fragmentCount <= 4);
  assert.ok(result.context.length <= 14_000);
  assert.match(result.context, /spectral theorem/i);
});

test("anchor wording includes nearby pages; only an explicit restriction locks to the current page", () => {
  const pages = [
    { pageNumber: 1, text: "First page." },
    { pageNumber: 2, text: "Current page evidence." },
    { pageNumber: 3, text: "Third page." }
  ];
  const local = selectPdfContext(pages, "请解释本页", 2);
  assert.equal(local.mode, "nearby");
  assert.deepEqual(local.pageNumbers, [2, 1, 3]);
  const result = selectPdfContext(pages, "请只根据本页回答，不要阅读全文", 2);

  assert.equal(result.mode, "current");
  assert.deepEqual(result.pageNumbers, [2]);
  assert.doesNotMatch(result.context, /Third page/);
});

test("expands vague follow-ups beyond the current page without sending the whole PDF", () => {
  const pages = Array.from({ length: 30 }, (_, index) => ({ pageNumber: index + 1, text: "Section text. ".repeat(310) }));
  pages[1].text = "ZetaKernel is defined as a periodic convolution operator.";
  const result = selectPdfContext(pages, "结合前后文解释一下本页", 15, { priorQuestion: "What is ZetaKernel?" });
  assert.equal(result.mode, "contextual");
  assert.equal(result.pageNumbers[0], 15);
  assert.ok(result.pageNumbers.includes(14) && result.pageNumbers.includes(16));
  assert.ok(result.pageNumbers.includes(2));
  assert.ok(result.fragmentCount <= 5);
  assert.ok(result.context.length <= 14_000);
  assert.match(result.context, /ZetaKernel is defined/);
  const referenced = selectPdfContext(pages, "结合第 29 页和本页解释", 15);
  assert.deepEqual(referenced.pageNumbers.slice(0, 2), [15, 29]);
});

test("the reader retrieves all pages only when the question needs wider context", async () => {
  const source = fs.readFileSync(require.resolve("../pdf-reader.js"), "utf8");
  const functionSource = source.slice(source.indexOf("async function buildAiQuestionContext("), source.indexOf("async function readAiPage("));
  const pages = [{ pageNumber: 1, text: "ZetaKernel definition" }, { pageNumber: 3, text: "Previous page" }, { pageNumber: 4, text: "Anchor" }, { pageNumber: 5, text: "Next page" }];
  const requested = [];
  let full = 0;
  const build = vm.runInNewContext(functionSource + "\nbuildAiQuestionContext", {
    LexiLoopPdfAiContext: require("../pdf-ai-context.js"),
    waitForAiContext: promise => promise,
    async readAiPage(pageNumber) { requested.push(pageNumber); return pages.find(item => item.pageNumber === pageNumber); },
    async ensurePdfAiContext() { full += 1; return pages; },
    updateAiContextStatus() {}
  });
  assert.deepEqual((await build("请解释第 4 页截图中的内容", 4, true)).pageNumbers, [4, 3, 5]);
  assert.deepEqual(requested, [4, 3, 5]);
  assert.equal(full, 0);
  const expanded = await build("请结合其他页解释本页截图", 4, true, undefined, [{ role: "user", content: "ZetaKernel" }]);
  assert.ok(expanded.pageNumbers.includes(1));
  assert.equal(full, 1);
});

test("AI citation snippets come only from fragments that fit the request budget", () => {
  const text = "Spectral theorem evidence. ".repeat(260);
  const result = selectPdfContext([{ pageNumber: 1, text }, { pageNumber: 2, text }], "spectral theorem", 1, { maxChars: 2000 });
  assert.ok(result.context.length <= 2000);
  assert.equal(result.citations.length, 1);
  const { pageNumber, fragmentNumber, snippet } = result.citations[0];
  assert.ok(fragmentNumber > 0);
  assert.ok(result.context.includes(`[p. ${pageNumber}]\n[excerpt ${fragmentNumber}]`));
  assert.ok(result.context.includes(snippet));
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

let JSDOM;
try { ({ JSDOM } = require(require.resolve("jsdom", { paths: [`${__dirname}/../ui`] }))); }
catch { /* optional UI dependencies */ }
const options = { skip: !JSDOM && "run npm ci in ui to enable DOM tests" };
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZQAAAAASUVORK5CYII=";
const imageDataUrl = `data:image/png;base64,${png}`;
const read = file => fs.readFileSync(require.resolve(`../${file}`), "utf8");

function installRenderer(window) {
  for (const file of ["vendor/marked/marked.min.js", "vendor/dompurify/purify.min.js", "pdf-ai-renderer.js"]) {
    window.eval(read(file));
  }
}

test("renders generated images, defers external images, and ignores raw or unsafe HTML images", options, () => {
  const { window } = new JSDOM("<div id='answer'></div>", { runScripts: "outside-only" });
  try {
    installRenderer(window);
    const renderer = window.LexiLoopPdfAiRenderer;
    const answer = window.document.getElementById("answer");
    renderer.renderInto(answer, "![diagram](https://example.org/image.png)\n\n<img src='https://example.org/tracker.png'>");
    assert.equal(answer.querySelectorAll("img").length, 0);
    const load = answer.querySelector("button");
    assert.match(load.textContent, /example.org/);
    load.click();
    assert.equal(answer.querySelector("img").getAttribute("src"), "https://example.org/image.png");
    assert.equal(answer.querySelector("img").referrerPolicy, "no-referrer");
    const generated = renderer.answerImage(imageDataUrl, "生成图片", true);
    assert.equal(generated.querySelector("img").getAttribute("src"), imageDataUrl);
    assert.match(generated.querySelector("a").download, /\.png$/);
    assert.equal(renderer.answerImage("data:image/svg+xml;base64,AAAA"), null);
  } finally { window.close(); }
});

test("pasting and removing images, then submitting an image-only question over the reader port", options, async () => {
  const { window } = new JSDOM(read("pdf-reader.html"), {
    runScripts: "outside-only", url: "https://extension.test/reader", pretendToBeVisual: true
  });
  const requests = [];
  const recorded = [];
  try {
    installRenderer(window);
    window.eval(read("pdf-bilingual.js"));
    const noListener = { addListener() {} };
    window.chrome = {
      storage: { onChanged: noListener },
      runtime: {
        onMessage: noListener,
        connect() {
          let listener;
          return {
            onMessage: { addListener: fn => { listener = fn; } },
            onDisconnect: noListener,
            disconnect() {},
            postMessage(message) {
              requests.push(message);
              queueMicrotask(() => listener({ type: "done", ok: true, answer: "", images: [imageDataUrl] }));
            }
          };
        }
      }
    };
    window.recorded = recorded;
    window.LexiLoopPdfAiPanel = { DEFAULT_WIDTH: 500 };
    window.LexiLoopReaderCenter = { bind() {} };
    window.ResizeObserver = class { observe() {} };
    window.HTMLCanvasElement.prototype.getContext = () => ({});
    window.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
    window.eval(read("pdf-reader.js").replace(/^initialize\(\);$/m, "") + `
      pdfDocument = { numPages: 2 };
      setAiPanelOpen = () => {};
      setAiConversationMenuOpen = () => {};
      persistAiConversation = change => window.recorded.push(...change.messages);
      buildAiQuestionContext = async (_question, _page, screenshotOnly) => {
        if (screenshotOnly) throw new Error("An uploaded image is not a PDF screenshot");
        return { context: "PDF text", pageNumbers: [], citations: [] };
      };
      renderAiMessageNodes = () => {};
      scrollAiMessagesToBottom = () => {};
    `);
    const get = id => window.document.getElementById(id);
    const paste = file => {
      const event = new window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { files: file ? [file] : [] } });
      return get("aiQuestionInput").dispatchEvent(event);
    };
    const until = async predicate => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.ok(predicate(), "reader did not finish");
    };
    const file = new window.File([Buffer.from(png, "base64")], "diagram.png", { type: "image/png" });
    assert.equal(paste(), true);
    assert.equal(paste(file), false);
    await until(() => !get("aiDraftImage").hidden);
    assert.equal(get("aiDraftImagePreview").src, imageDataUrl);
    get("removeAiImageButton").click();
    assert.ok(get("aiDraftImage").hidden);
    assert.equal(paste(file), false);
    await until(() => !get("aiDraftImage").hidden);
    get("aiQuestionForm").requestSubmit();
    await until(() => get("aiMessages").querySelector(".pdf-ai-answer-image img"));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].imageDataUrl, imageDataUrl);
    assert.equal(requests[0].question, "请解释这张图片。");
    assert.equal(requests[0].context, "PDF text");
    assert.equal(requests[0].generateImage, false);
    assert.ok(get("aiDraftImage").hidden);
    assert.equal(recorded[0].attachment, "image");
    assert.ok(recorded.at(-1).hasImages);
    assert.doesNotMatch(JSON.stringify(recorded), /data:image/);
    get("aiQuestionInput").value = "画一张示意图";
    get("generateAiImageButton").click();
    get("aiQuestionForm").requestSubmit();
    await until(() => requests.length === 2 && !get("sendAiQuestionButton").disabled);
    assert.equal(requests[1].generateImage, true);
    assert.equal(get("generateAiImageButton").getAttribute("aria-pressed"), "false");
  } finally { window.close(); }
});

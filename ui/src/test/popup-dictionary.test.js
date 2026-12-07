import { afterEach, expect, test, vi } from "vitest";
import { JSDOM } from "jsdom";
import contentScript from "../../../content.js?raw";

let dom;
afterEach(() => dom?.window.close());

function setupPopup(result) {
  dom = new JSDOM('<html data-lexiloop-pdf-reader><body></body></html>', {
    url: "https://example.com/pdf-preview",
    runScripts: "outside-only",
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.__lexiloopPreview = true;
  const sendMessage = vi.fn(async () => ({ ok: true, result }));
  const event = { addListener() {} };
  window.chrome = { storage: { local: { async get() { return {}; } }, onChanged: event }, runtime: { onMessage: event, sendMessage } };
  window.eval(contentScript);
  window.document.dispatchEvent(new window.CustomEvent("lexiloop:pdf-translate-selection", {
    detail: {
      text: result.original, context: "She sat on the river bank.",
      rect: { left: 20, top: 60, right: 60, bottom: 80, width: 40, height: 20 }
    }
  }));
  return window.document;
}

test("划词结果按词性逐条显示词义，不截掉第五组，也不把释义当 HTML 执行", async () => {
  const document = setupPopup({ original: "bank", translated: "银行", meanings: [
    { partOfSpeech: "n.", definitions: ["银行", "河岸", "<em>原样文字</em>"] },
    { partOfSpeech: "v.", definitions: ["存入", "倾斜"] },
    { partOfSpeech: "adj.", definitions: ["形容词释义"] },
    { partOfSpeech: "adv.", definitions: ["副词释义"] },
    { partOfSpeech: "其他", definitions: ["第五组释义"] }
  ] });
  await vi.waitFor(() => expect(document.querySelectorAll(".lexiloop-meaning-row")).toHaveLength(5));
  const groups = [...document.querySelectorAll(".lexiloop-meaning-row")];
  expect([...groups[0].querySelectorAll("ol li")].map(item => item.textContent)).toEqual(["银行", "河岸", "<em>原样文字</em>"]);
  expect(groups[1].querySelector("ol li:last-child")?.textContent).toBe("倾斜");
  expect(groups[4].textContent).toContain("第五组释义");
  expect(groups[0].querySelector("em")).toBeNull();
});

test("没有词典义项的整句仍显示普通译文", async () => {
  const document = setupPopup({ original: "She sat on the river bank.", translated: "她坐在河岸边。", meanings: [], recorded: false });
  await vi.waitFor(() => expect(document.querySelector(".lexiloop-translation")?.textContent).toBe("她坐在河岸边。"));
  expect(document.querySelector(".lexiloop-meanings")).toBeNull();
});

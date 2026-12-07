const test = require("node:test");
const assert = require("node:assert/strict");

test("a failed reimport preserves an already saved PDF and can be retried", async (t) => {
  const library = require("../pdf-library.js");
  const previousChrome = globalThis.chrome;
  t.after(() => {
    globalThis.chrome = previousChrome;
    globalThis.LexiLoopPdfLibrary = library;
  });
  const blobs = new Map();
  let fail = false;
  globalThis.LexiLoopPdfLibrary = {
    async keepPdfBlob(id, file) {
      if (!blobs.has(id)) blobs.set(id, file);
    },
    async deletePdfBlob(id) { blobs.delete(id); }
  };
  globalThis.chrome = { runtime: {
    id: "test",
    async sendMessage({ paper }) {
      return fail ? { ok: false, error: "mock metadata write failure" } : { ok: true, paper };
    }
  } };
  const { importLocalPdf } = await import("../ui/src/lib/bridge.js");
  const bytes = ["%PDF-1.7\nexample"];
  const original = new File(bytes, "原始文件名.pdf", { type: "application/pdf" });
  const { id } = await importLocalPdf(original);
  const duplicate = new File(bytes, "副本.pdf", { type: "application/pdf" });
  fail = true;
  await assert.rejects(importLocalPdf(duplicate), /mock metadata write failure/);
  assert.equal(blobs.get(id), original);
  fail = false;
  assert.equal((await importLocalPdf(duplicate)).id, id);
  assert.equal(blobs.size, 1);
});

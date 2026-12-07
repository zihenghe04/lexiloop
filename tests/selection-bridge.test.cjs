const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const bridge = require("../content.js");

test("content script is injected into about:blank embeds and relays the bubble upward", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../manifest.json"), "utf8"));
  const script = manifest.content_scripts[0];
  assert.equal(script.all_frames, true);
  assert.equal(script.match_about_blank, true);
  assert.equal(script.match_origin_as_fallback, true);
  const source = fs.readFileSync(path.join(__dirname, "../content.js"), "utf8");
  assert.match(source, /lexiloop-selection-relay/);
});

test("bridges blank embed frames and leaves http(s) frames to their own content script", () => {
  assert.equal(bridge.frameNeedsSelectionBridge("about:blank"), true);
  assert.equal(bridge.frameNeedsSelectionBridge("about:srcdoc"), true);
  assert.equal(bridge.frameNeedsSelectionBridge("about:blank#fragment"), true);
  assert.equal(bridge.frameNeedsSelectionBridge("blob:https://corl.org/8c0c2c3e-1"), true);
  assert.equal(bridge.frameNeedsSelectionBridge("data:text/html,hello"), true);
  assert.equal(bridge.frameNeedsSelectionBridge("https://corl.org/attending/poster-printing"), false);
  assert.equal(bridge.frameNeedsSelectionBridge("https://1076863652-atari-embeds.googleusercontent.com/embeds/x/inner-frame-minified.html"), false);
  assert.equal(bridge.frameNeedsSelectionBridge("http://example.com/page"), false);
  assert.equal(bridge.frameNeedsSelectionBridge("chrome-extension://abc/pdf-reader.html"), false);
  assert.equal(bridge.frameNeedsSelectionBridge("chrome://print/"), false);
  assert.equal(bridge.frameNeedsSelectionBridge(""), false);
  assert.equal(bridge.frameNeedsSelectionBridge(null), false);
});

test("translates a nested frame client rect into the owner viewport", () => {
  const rect = bridge.translateClientRect(
    { left: 12, top: 20, right: 80, bottom: 36, width: 68, height: 16 },
    300,
    140
  );
  assert.deepEqual(rect, { left: 312, top: 160, right: 380, bottom: 176, width: 68, height: 16 });
  assert.equal(bridge.translateClientRect({ left: 0, top: 0, width: 0, height: 0 }, 8, 8), null);
  assert.equal(bridge.translateClientRect(null, 1, 1), null);
});

test("ignores selection rects that sit completely outside the frame viewport", () => {
  const offscreen = { left: 4, top: -40, right: 90, bottom: -8, width: 86, height: 32 };
  const visible = { left: 18, top: 12, right: 140, bottom: 30, width: 122, height: 18 };
  const below = { left: 10, top: 320, right: 40, bottom: 340, width: 30, height: 20 };
  assert.equal(bridge.rectIntersectsViewport(offscreen, 400, 300), false);
  assert.equal(bridge.rectIntersectsViewport(visible, 400, 300), true);
  assert.equal(bridge.rectIntersectsViewport(below, 400, 300), false);
  assert.equal(bridge.rectIntersectsViewport({ left: -4, top: 8, right: 6, bottom: 20, width: 10, height: 12 }, 100, 80), true);
  assert.equal(bridge.lastIntersectingRect([offscreen, visible, below], 400, 300), visible);
  assert.equal(bridge.lastIntersectingRect([offscreen, below], 400, 300), null);
});

test("clamps a translation card that hangs below the viewport back into view", () => {
  const fitted = bridge.clampPopupRect({
    left: 18,
    top: 640,
    width: 360,
    height: 330,
    viewportWidth: 800,
    viewportHeight: 700,
    padding: 12
  });
  assert.equal(fitted.top + fitted.height <= 700 - 12, true);
  assert.equal(fitted.left >= 12, true);
  assert.equal(fitted.width, 360);
  assert.equal(fitted.height, 330);
});

test("keeps a card that already fits and shrinks one taller than the viewport", () => {
  const fitted = bridge.clampPopupRect({
    left: 40,
    top: 80,
    width: 360,
    height: 220,
    viewportWidth: 900,
    viewportHeight: 800,
    padding: 12
  });
  assert.deepEqual(fitted, { left: 40, top: 80, width: 360, height: 220 });
  const tall = bridge.clampPopupRect({
    left: -40,
    top: -20,
    width: 900,
    height: 1200,
    viewportWidth: 400,
    viewportHeight: 300,
    padding: 12
  });
  assert.equal(tall.left, 12);
  assert.equal(tall.top, 12);
  assert.equal(tall.width, 400 - 24);
  assert.equal(tall.height, 300 - 24);
});

test("normalizes wheel deltas for line and page modes", () => {
  assert.deepEqual(bridge.popupScrollDelta({ deltaX: 0, deltaY: 48, deltaMode: 0 }), { x: 0, y: 48 });
  assert.deepEqual(bridge.popupScrollDelta({ deltaX: 1, deltaY: -2, deltaMode: 1 }), { x: 16, y: -32 });
  assert.deepEqual(bridge.popupScrollDelta({ deltaY: 1, deltaMode: 2 }), { x: 0, y: 240 });
  assert.deepEqual(bridge.popupScrollDelta({}), { x: 0, y: 0 });
});

test("translation card can be dragged, scrolled, pinned and closed", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  assert.match(source, /popover", "manual"/);
  assert.match(source, /data-drag/);
  assert.match(source, /data-pin/);
  assert.match(source, /data-close/);
  assert.match(source, /lexiloop-card-scroll/);
  assert.match(source, /window\.addEventListener\("wheel", \(event\) => \{[\s\S]*passive: false/);
  assert.match(source, /if \(!cardPinned\) removeCard\(\)/);
  assert.match(source, /type: "outside"/);
  assert.match(source, /type: "dismiss"/);
});

test("keeps the translate bubble until an explicit dismiss", () => {
  assert.equal(bridge.bubbleGestureAction({ pointerDown: true, hasSelection: true }), "defer");
  assert.equal(bridge.bubbleGestureAction({ pointerDown: true, hasSelection: false }), "ignore");
  assert.equal(bridge.bubbleGestureAction({ hasSelection: true }), "show");
  assert.equal(bridge.bubbleGestureAction({ pointerDown: true, hasSelection: true, fromRelay: true }), "show");
  assert.equal(bridge.bubbleGestureAction({ hasSelection: false, latched: true }), "hold");
  assert.equal(bridge.bubbleGestureAction({ hasSelection: false, latched: true, explicitDismiss: true }), "hide");
  assert.equal(bridge.bubbleGestureAction({}), "hide");
  const source = fs.readFileSync(path.join(__dirname, "../content.js"), "utf8");
  assert.match(source, /bubbleLatched = true/);
  assert.match(source, /type: "pointerup"/);
  assert.match(source, /attachShadow/);
  assert.match(source, /function scheduleReveal\(/);
  assert.match(source, /function relayShow\(/);
  assert.match(source, /type: "ack"/);
  assert.match(source, /considerBridgedSelection/);
});

test("content script still keeps the integrated PDF toolbar path", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  assert.match(source, /usesIntegratedPdfToolbar && window\.LexiLoopPdfSelection/);
  assert.match(source, /function showBubble\(rect\) \{\n    if \(usesIntegratedPdfToolbar\) return;/);
  assert.match(source, /if \(!settings\.selectionBubbleEnabled \|\| card \|\| usesIntegratedPdfToolbar\) return;/);
  assert.match(source, /showBubble\(candidate\.rect\)/);
});

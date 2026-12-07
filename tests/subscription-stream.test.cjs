const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { readSubscriptionAnswer } = require('../native/answer-stream.cjs');

function connectMockHost(fetchImpl) {
  let onMessage;
  const port = {
    onMessage: { addListener(listener) { onMessage = listener; } },
    onDisconnect: { addListener() {} },
    postMessage({ id, action, input }) {
      if (action !== 'ask') return;
      const emit = (text) => onMessage({ id, type: text === undefined ? 'activity' : 'chunk', text });
      readSubscriptionAnswer(fetchImpl, 'https://example.test/responses', {}, {
        input, signal: new AbortController().signal, emit, label: 'Subscription'
      }).then(
        (result) => onMessage({ id, type: 'done', ok: true, ...result }),
        (error) => onMessage({ id, type: 'done', ok: false, error: error.message, category: error.category })
      );
    }
  };
  const context = vm.createContext({
    chrome: { runtime: { connectNative: () => port } }, setTimeout, clearTimeout
  });
  vm.runInContext(fs.readFileSync(require.resolve('../oauth-provider.js'), 'utf8'), context);
  return context.LexiLoopOAuth;
}

const delta = (text) => Buffer.from(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`);

test('native subscription and its bridge allow a long answer with thinking traffic between text chunks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  // Native fetch returns an async iterable body, like Node's fetch response.
  const oauth = connectMockHost(async (_url, { signal }) => ({
    ok: true,
    body: (async function* () {
      for (const part of [delta('开头'), Buffer.from(': thinking\n\n'), Buffer.from(': thinking\n\n'), Buffer.from(': thinking\n\n'), delta('结尾')]) {
        t.mock.timers.tick(7500);
        signal.throwIfAborted();
        yield part;
      }
      yield Buffer.from('data: {"type":"response.completed"}\n\n');
    })()
  }));
  const chunks = [];
  const result = await oauth.request('ask', { timeoutMs: 10000 }, (text) => chunks.push(text));
  assert.equal(result.answer, '开头结尾');
  assert.equal(result.incompleteReason, '');
  assert.deepEqual(chunks, ['开头', '结尾']);
});

test('subscription preserves text and marks an incomplete response', async () => {
  const oauth = connectMockHost(async () => ({
    ok: true,
    body: (async function* () {
      yield delta('未写完的回答');
      yield Buffer.from('data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}\n\n');
    })()
  }));
  const result = await oauth.request('ask', { timeoutMs: 0 });
  assert.equal(result.answer, '未写完的回答');
  assert.match(result.incompleteReason, /输出上限/);
});

test('native idle timeout reaches the reader as a timeout after retaining streamed text', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const oauth = connectMockHost(async (_url, { signal }) => ({
    ok: true,
    body: (async function* () {
      yield delta('已输出');
      t.mock.timers.tick(10001);
      signal.throwIfAborted();
    })()
  }));
  const chunks = [];
  await assert.rejects(oauth.request('ask', { timeoutMs: 10000 }, (text) => chunks.push(text)),
    (error) => error.category === 'timeout' && /10 秒未收到数据/.test(error.message));
  assert.deepEqual(chunks, ['已输出']);
});

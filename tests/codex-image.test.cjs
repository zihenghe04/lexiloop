const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const vm = require('node:vm');
const { generateCodexImage, imageThreadParams, sendImages } = require('../native/codex-image.cjs');
const { resolveCodexBinary } = require('../native/codex-bin.cjs');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZQAAAAASUVORK5CYII=', 'base64');
const dataUrl = bytes => 'data:image/png;base64,' + bytes.toString('base64');

function stubCodex({ items = [], end = true, beforeFinish = () => {}, login = 'chatgpt', thread = { ephemeral: true } } = {}) {
  let listener;
  const calls = [];
  const notify = (method, params) => listener?.({ method, params });
  return {
    calls,
    subscribe(callback) { listener = callback; return () => { listener = null; }; },
    async rpc(method, params) {
      calls.push({ method, params });
      if (method === 'account/read') return { account: { type: login } };
      if (method === 'thread/start') {
        return { thread: { id: 'ephemeral-thread', ...thread }, modelProvider: 'openai',
          sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' };
      }
      if (method === 'turn/start') {
        notify('item/completed', { threadId: 'another-thread', turnId: 't', item: { type: 'agentMessage', id: 'wrong', text: 'wrong thread' } });
        for (const item of items) notify('item/completed', { threadId: 'ephemeral-thread', turnId: 't', item });
        beforeFinish();
        if (end) notify('turn/completed', { threadId: 'ephemeral-thread', turn: { id: 't', status: 'completed', items: [] } });
        return { turn: { id: 't', status: 'inProgress' } };
      }
    }
  };
}

test('ChatGPT generation starts an isolated temporary turn and reads only its image items', async () => {
  const codex = stubCodex({ items: [
    { type: 'imageGeneration', id: 'generated', status: 'completed', result: png.toString('base64') },
    { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: '生成了卷积示意图。' }
  ] });
  const result = await generateCodexImage({
    model: 'selected-model', question: '画卷积示意图', title: '文档标题', context: '[p. 18] Convolution',
    imageDataUrl: dataUrl(png), timeoutMs: 0
  }, { ...codex, home: os.tmpdir(), signal: new AbortController().signal });
  const start = codex.calls.find(call => call.method === 'thread/start').params;
  assert.equal(start.ephemeral, true);
  assert.equal(start.approvalPolicy, 'never');
  assert.equal(start.sandbox, 'read-only');
  assert.equal(start.config.web_search, 'disabled');
  assert.equal(start.config.features.shell_tool, false);
  assert.equal(start.config.features.image_generation, true);
  assert.equal(start.model, 'selected-model');
  const turn = codex.calls.find(call => call.method === 'turn/start').params;
  assert.deepEqual(JSON.parse(turn.input[0].text), { request: '画卷积示意图', title: '文档标题', pdfEvidence: '[p. 18] Convolution' });
  assert.equal(turn.input[1].url, dataUrl(png));
  assert.deepEqual(result.images, [dataUrl(png)]);
  assert.equal(result.answer, '生成了卷积示意图。');
  assert.ok(codex.calls.some(call => call.method === 'thread/unsubscribe'));
  assert.ok(!fs.existsSync(start.cwd));
});

test('only an authenticated, safely restricted thread may generate an image', async () => {
  for (const codex of [stubCodex({ login: 'apiKey' }), stubCodex({ thread: { ephemeral: false } })]) {
    await assert.rejects(generateCodexImage({ model: 'm', question: '画图' }, {
      ...codex, home: os.tmpdir(), signal: new AbortController().signal
    }), /请先.*登录 ChatGPT|受限的临时生图会话/);
    assert.ok(!codex.calls.some(call => call.method === 'turn/start'));
  }
});

test('handles cancellation and quota exhaustion without retrying or losing the error category', async () => {
  const controller = new AbortController();
  const stopped = stubCodex({ end: false, beforeFinish: () => controller.abort() });
  await assert.rejects(generateCodexImage({ model: 'm', question: '画图' }, {
    ...stopped, home: os.tmpdir(), signal: controller.signal
  }), { category: 'cancelled' });
  assert.deepEqual(stopped.calls.find(call => call.method === 'turn/interrupt').params, { threadId: 'ephemeral-thread', turnId: 't' });
  const limited = stubCodex({ items: [
    { type: 'imageGeneration', id: 'failure', status: 'failed', failure: { type: 'usageLimitExceeded' } }
  ] });
  await assert.rejects(generateCodexImage({ model: 'm', question: '画图' }, {
    ...limited, home: os.tmpdir(), signal: new AbortController().signal
  }), { category: 'rate_limit' });
  assert.equal(limited.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('downloads only file-backed results belonging to the active generation directory', async t => {
  const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lexiloop-test-image-'));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true }));
  const folder = path.join(home, 'generated_images', 'ephemeral-thread');
  await fs.promises.mkdir(folder, { recursive: true });
  const owned = path.join(folder, 'generated.png');
  const another = path.join(home, 'unrelated.png');
  await Promise.all([fs.promises.writeFile(owned, png), fs.promises.writeFile(another, png)]);
  const symlink = path.join(folder, 'unrelated.png');
  await fs.promises.symlink(another, symlink);
  const run = savedPath => generateCodexImage({ model: 'm', question: '画图' }, {
    ...stubCodex({ items: [{ type: 'imageGeneration', id: 'generated', status: 'completed', fileId: 'file-id', savedPath }] }),
    home, signal: new AbortController().signal
  });
  assert.deepEqual((await run(owned)).images, [dataUrl(png)]);
  await assert.rejects(run(another), /未提供可读取/);
  await assert.rejects(run(symlink), /未提供可读取/);
});

test('native messaging safely reassembles images above Chrome’s single-message quota', async () => {
  const large = dataUrl(Buffer.concat([png, Buffer.alloc(1_100_000)]));
  let receive;
  const sent = [];
  const post = message => { sent.push(message); receive(message); };
  const port = {
    onMessage: { addListener(listener) { receive = listener; } },
    onDisconnect: { addListener() {} },
    postMessage({ id, action, input }) {
      if (action !== 'generate-image') return;
      const result = sendImages({ answer: '', images: [large] }, chunk => {
        if (!input.corrupt || chunk.part !== 1) post({ id, ...chunk });
      });
      post({ id, type: 'done', ok: true, ...result });
    }
  };
  const context = vm.createContext({ chrome: { runtime: { connectNative: () => port } }, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(require.resolve('../oauth-provider.js'), 'utf8'), context);
  const result = await context.LexiLoopOAuth.request('generate-image', { timeoutMs: 0 });
  assert.equal(result.images[0], large);
  assert.ok(sent.length >= 6);
  assert.ok(sent.every(message => Buffer.byteLength(JSON.stringify(message)) < 1024 * 1024));
  await assert.rejects(context.LexiLoopOAuth.request('generate-image', { timeoutMs: 0, corrupt: true }), { category: 'parse' });
});

test('local Codex accepts the ephemeral image thread config without sign-in or a model request', {
  skip: !process.env.LEXILOOP_CODEX_PROTOCOL_TEST, timeout: 20000
}, async () => {
  const codex = resolveCodexBinary();
  assert.ok(codex, 'Codex CLI is required for this opt-in test');
  const empty = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lexiloop-protocol-test-'));
  const env = { ...process.env, CODEX_HOME: empty };
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_BASE_URL;
  const child = spawn(codex, ['app-server'], { cwd: empty, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let id = 0;
  function fail(error) { for (const request of pending.values()) request.reject(error); pending.clear(); }
  child.on('error', fail);
  child.on('exit', code => fail(new Error('Codex CLI exited: ' + code)));
  child.stdin.on('error', fail);
  lines.on('line', line => {
    const message = JSON.parse(line);
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) request?.reject(new Error(message.error.message));
    else request?.resolve(message.result);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const key = ++id;
    pending.set(key, { resolve, reject });
    child.stdin.write(JSON.stringify({ id: key, method, params }) + '\n');
  });
  try {
    await rpc('initialize', { clientInfo: { name: 'lexiloop-test', version: '0.27.13' } });
    child.stdin.write('{"method":"initialized"}\n');
    const params = imageThreadParams(null, empty);
    const result = await rpc('thread/start', params);
    assert.equal(result.thread.ephemeral, true);
    assert.equal(result.modelProvider, 'openai');
    assert.equal(result.approvalPolicy, 'never');
    assert.deepEqual(result.sandbox, { type: 'readOnly', networkAccess: false });
    await rpc('thread/unsubscribe', { threadId: result.thread.id });
  } finally {
    child.kill();
    lines.close();
    await fs.promises.rm(empty, { recursive: true, force: true });
  }
});

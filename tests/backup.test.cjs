const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../backup.js'), 'utf8');
const api = require('../backup.js');
test('rejects secrets, unsupported versions and malformed PDF records before restore', () => {
  const data = { format: 'lexiloop-backup', version: 1, local: {}, files: [], indexes: [] };
  assert.equal(api.validate(data), data);
  assert.throws(() => api.validate({ ...data, version: 9 }));
  assert.throws(() => api.validate({ ...data, local: { lexiloopTranslationSecrets: {} } }));
  assert.throws(() => api.validate({ ...data, files: [{ id: 'a', base64: 'invalid%' }] }));
  assert.throws(() => api.validate({ ...data, local: { lexiloopPdfKnowledge: [] } }));
});
test('round trips PDF bytes and rolls back interrupted storage restore', { skip: !process.env.LEXILOOP_TEST_DEPS }, async () => {
  const { IDBFactory } = require(process.env.LEXILOOP_TEST_DEPS + '/fake-indexeddb');
  const state = { lexiloopWords: [{ id: 'original' }], lexiloopTranslationSecrets: { apiKey: 'not-exported' } };
  let failNextSet = false;
  const local = {
    async get(keys) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(k => k in state).map(k => [k, structuredClone(state[k])])); },
    async set(items) { if (failNextSet && items.lexiloopWords) { failNextSet = false; throw new Error('injected failure'); } Object.assign(state, structuredClone(items)); },
    async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key]; }
  };
  class Reader {
    async readAsDataURL(blob) { this.result = 'data:application/pdf;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64'); this.onload(); }
  }
  const context = vm.createContext({ indexedDB: new IDBFactory(), Blob, FileReader: Reader, atob, crypto: require('node:crypto').webcrypto,
    chrome: { storage: { local } }, Uint8Array, console });
  vm.runInContext(source, context);
  const backup = context.LexiLoopBackup;
  const incoming = { format: 'lexiloop-backup', version: 1,
    local: { lexiloopWords: [{ id: 'new' }], lexiloopPdfLibrary: [{ id: 'pdf-a' }] },
    files: [{ id: 'pdf-a', base64: Buffer.from('%PDF-1.7\nExample').toString('base64') }], indexes: [{ id: 'pdf-a', pages: [] }] };
  const file = new Blob([JSON.stringify(incoming)]);
  await backup.importData(file);
  const exported = JSON.parse(await (await backup.exportData()).text());
  assert.deepEqual(exported.files, incoming.files);
  assert.deepEqual(exported.local, incoming.local);
  assert.ok(!JSON.stringify(exported).includes('not-exported'));
  await backup.recover();
  assert.equal(state.lexiloopWords[0].id, 'original');
  assert.equal(state.lexiloopTranslationSecrets.apiKey, 'not-exported');
  failNextSet = true;
  await assert.rejects(backup.importData(file), /injected failure/);
  assert.equal(state.lexiloopWords[0].id, 'original');
  assert.equal(state.lexiloopRestorePending, undefined);

  await backup.importData(file);
  const light = await backup.exportData({ light: true });
  const lightweight = JSON.parse(await light.text());
  assert.equal(lightweight.scope, 'light');
  assert.equal(lightweight.files, undefined);
  assert.equal(lightweight.indexes, undefined);
  state.lexiloopWords = [{ id: 'changed' }];
  await backup.importData(light);
  assert.deepEqual(state.lexiloopWords, incoming.local.lexiloopWords);
  assert.deepEqual(JSON.parse(await (await backup.exportData()).text()).files, incoming.files);
  await backup.recover();
  assert.equal(state.lexiloopWords[0].id, 'changed');

  const parts = new Map();
  const folder = { async getFileHandle(name) {
    return { async createWritable() {
      return { async write(data) { parts.set(name, new Blob([data])); }, async close() {}, async abort() {} };
    } };
  } };
  await backup.exportFolder({ async getDirectoryHandle() { return folder; } });
  assert.equal(await parts.get('files-1.pdf').text(), '%PDF-1.7\nExample');
  const absent = new Map(parts);
  absent.delete('files-1.pdf');
  state.lexiloopWords = [{ id: 'before-folder' }];
  await assert.rejects(backup.importFolder(absent), /files-1.pdf/);
  assert.equal(state.lexiloopWords[0].id, 'before-folder');
  await backup.importFolder(parts);
  assert.equal(state.lexiloopWords[0].id, 'changed');
  const restored = JSON.parse(await (await backup.exportData()).text());
  assert.deepEqual(restored.files, incoming.files);
  assert.deepEqual(restored.indexes, incoming.indexes);

  const oversized = new Blob(['%PDF-large\n', ...Array(101).fill(new Blob([new Uint8Array(1024 * 1024)])), '\n%%EOF']);
  const largeManifest = JSON.parse(await parts.get('lexiloop-backup.json').text());
  largeManifest.files[0].size = oversized.size;
  await backup.importFolder(new Map([
    ...parts,
    ['lexiloop-backup.json', new Blob([JSON.stringify(largeManifest)])],
    ['files-1.pdf', oversized]
  ]));
  await assert.rejects(backup.exportData(), /单文件备份上限/);
  await backup.exportFolder({ async getDirectoryHandle() { return folder; } });
  const largeRoundTrip = parts.get('files-1.pdf');
  assert.equal(largeRoundTrip.size, oversized.size);
  assert.equal(await largeRoundTrip.slice(0, 11).text(), '%PDF-large\n');
  assert.equal(await largeRoundTrip.slice(-6).text(), '\n%%EOF');
});

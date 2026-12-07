(() => {
  const LIBRARY = 'lexiloopPdfLibrary';
  const TRASH = 'lexiloopPdfTrash';
  const KEYS = ['lexiloopWords', 'lexiloopSettings', LIBRARY, TRASH, 'lexiloopPdfAnnotations', 'lexiloopPdfAiHistory', 'lexiloopPdfKnowledge'];
  const MANIFEST = 'lexiloop-backup.json';
  const MAX_BYTES = 100 * 1024 * 1024;
  function validateLocal(local) {
    if (!local || typeof local !== 'object' || Array.isArray(local)) throw new Error('备份数据无效');
    for (const key of Object.keys(local)) if (!KEYS.includes(key)) throw new Error('备份包含不允许导入的字段');
    for (const key of ['lexiloopWords', LIBRARY, TRASH]) {
      if (local[key] !== undefined && !Array.isArray(local[key])) throw new Error('备份列表无效');
    }
    for (const key of ['lexiloopSettings', 'lexiloopPdfAnnotations', 'lexiloopPdfAiHistory', 'lexiloopPdfKnowledge']) {
      const item = local[key];
      if (item !== undefined && (!item || typeof item !== 'object' || Array.isArray(item))) throw new Error('备份记录无效');
    }
  }
  function validate(value) {
    if (!value || value.format !== 'lexiloop-backup'
      || (value.version !== 1 && !(value.version === 2 && value.scope === 'light'))) throw new Error('不是受支持的 LexiLoop 备份');
    validateLocal(value.local);
    if (value.version === 2) return value;
    if (!Array.isArray(value.files) || !Array.isArray(value.indexes)) throw new Error('备份缺少 PDF 数据');
    const seen = new Set();
    for (const file of value.files) {
      if (!file || typeof file.id !== 'string' || !file.id || seen.has(file.id) || typeof file.base64 !== 'string'
        || !isBase64(file.base64)) throw new Error('PDF 备份记录无效');
      seen.add(file.id);
    }
    for (const item of value.indexes) if (!item || typeof item.id !== 'string') throw new Error('索引记录无效');
    return value;
  }
  // 线性检查（大 PDF 的 base64 有几十 MB，带重复分组的正则会栈溢出）
  function isBase64(value) {
    return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
  }
  function database() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('lexiloopPdfFiles', 2);
      request.onupgradeneeded = () => {
        for (const name of ['files', 'indexes']) if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function readStores() {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['files', 'indexes'], 'readonly');
      const files = tx.objectStore('files').getAll(), indexes = tx.objectStore('indexes').getAll();
      tx.oncomplete = () => { db.close(); resolve({ files: files.result, indexes: indexes.result }); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }
  async function readStoreRequest(name, action) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(name, 'readonly');
      const request = action(tx.objectStore(name));
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error('读取备份数据失败')); };
    });
  }
  async function replaceStores(data) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['files', 'indexes'], 'readwrite');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error || new Error('恢复 PDF 数据失败')); };
      try {
        for (const name of ['files', 'indexes']) {
          const store = tx.objectStore(name); store.clear();
          for (const item of data[name]) store.put(item);
        }
      } catch (error) { tx.abort(); }
    });
  }
  function base64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader(); reader.onerror = () => reject(reader.error);
      reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.readAsDataURL(blob);
    });
  }
  async function exportData(options = {}) {
    if (options.light) {
      const local = await chrome.storage.local.get(KEYS);
      const result = { format: 'lexiloop-backup', version: 2, scope: 'light', createdAt: new Date().toISOString(), local };
      return new Blob([JSON.stringify(result)], { type: 'application/json' });
    }
    const stores = await readStores();
    const size = stores.files.reduce((sum, item) => sum + item.blob.size, 0);
    if (size > MAX_BYTES * 0.7) throw new Error('PDF 总量超过当前单文件备份上限，请先单独保存大文件');
    const result = { format: 'lexiloop-backup', version: 1, createdAt: new Date().toISOString(),
      local: await chrome.storage.local.get(KEYS), files: [], indexes: stores.indexes };
    for (const item of stores.files) result.files.push({ id: item.id, base64: await base64(item.blob) });
    const blob = new Blob([JSON.stringify(result)], { type: 'application/json' });
    if (blob.size > MAX_BYTES) throw new Error('备份超过 100 MB，请先清理可重建的索引');
    return blob;
  }
  async function importData(file) {
    const parsed = validate(JSON.parse(await file.text()));
    if (parsed.scope === 'light') return restoreData(resetIndexStatus(parsed.local), null);
    const files = parsed.files.map(item => {
      const binary = atob(item.base64);
      return { id: item.id, blob: new Blob([Uint8Array.from(binary, c => c.charCodeAt(0))], { type: 'application/pdf' }), updatedAt: Date.now() };
    });
    return restoreData(parsed.local, { files, indexes: parsed.indexes });
  }

  function resetIndexStatus(local) {
    const reset = (paper) => paper && typeof paper === 'object' ? {
      ...paper, indexStatus: 'idle', indexVersion: 0, indexedPageCount: 0, indexCharacterCount: 0,
      indexTruncated: false, indexError: '', indexedAt: ''
    } : paper;
    return {
      ...local,
      ...(local[LIBRARY] ? { [LIBRARY]: local[LIBRARY].map(reset) } : {}),
      ...(local[TRASH] ? { [TRASH]: local[TRASH].map(item => ({ ...item, paper: reset(item?.paper) })) } : {})
    };
  }

  async function writePart(folder, name, data) {
    const file = await folder.getFileHandle(name, { create: true });
    const writer = await file.createWritable();
    try {
      await writer.write(data);
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
  }

  async function exportFolder(parent, onProgress = () => {}) {
    const createdAt = new Date().toISOString();
    const name = `LexiLoop-${createdAt.slice(0, 10)}-${crypto.randomUUID()}`;
    const folder = await parent.getDirectoryHandle(name, { create: true });
    const local = await chrome.storage.local.get(KEYS);
    const manifest = { format: 'lexiloop-backup', version: 2, scope: 'folder', createdAt, local, files: [], indexes: [] };
    let done = 0;
    for (const storeName of ['files', 'indexes']) {
      const keys = await readStoreRequest(storeName, store => store.getAllKeys());
      for (const id of keys) {
        const record = await readStoreRequest(storeName, store => store.get(id));
        if (!record) throw new Error('备份期间文献发生变化，请重新备份');
        const isPdf = storeName === 'files';
        const part = `${storeName}-${manifest[storeName].length + 1}.${isPdf ? 'pdf' : 'json'}`;
        const data = isPdf ? record.blob : new Blob([JSON.stringify(record)], { type: 'application/json' });
        await writePart(folder, part, data);
        manifest[storeName].push({ id, name: part, size: data.size });
        onProgress(++done);
      }
    }
    // A folder is importable only after its final manifest is committed.
    await writePart(folder, MANIFEST, JSON.stringify(manifest));
    return name;
  }

  async function importFolder(parts) {
    const manifestFile = parts.get(MANIFEST);
    if (!manifestFile) throw new Error('请选择包含 lexiloop-backup.json 的备份子文件夹');
    const manifest = JSON.parse(await manifestFile.text());
    if (manifest?.format !== 'lexiloop-backup' || manifest.version !== 2 || manifest.scope !== 'folder') throw new Error('备份目录格式不受支持');
    validateLocal(manifest.local);
    const stores = {};
    for (const storeName of ['files', 'indexes']) {
      const entries = manifest[storeName];
      if (!Array.isArray(entries)) throw new Error('备份目录缺少文件清单');
      const seen = new Set();
      stores[storeName] = [];
      for (const [index, entry] of entries.entries()) {
        const isPdf = storeName === 'files';
        const name = `${storeName}-${index + 1}.${isPdf ? 'pdf' : 'json'}`;
        if (!entry || typeof entry.id !== 'string' || !entry.id || seen.has(entry.id) || entry.name !== name) {
          throw new Error('备份目录的文件清单无效');
        }
        seen.add(entry.id);
        const file = parts.get(name);
        if (!file || file.size !== entry.size) throw new Error(`备份文件缺失或大小不符：${name}`);
        const record = isPdf
          ? { id: entry.id, blob: file.slice(0, file.size, 'application/pdf'), updatedAt: Date.now() }
          : JSON.parse(await file.text());
        if (record?.id !== entry.id) throw new Error(`索引与备份清单不符：${name}`);
        stores[storeName].push(record);
      }
    }
    return restoreData(manifest.local, stores);
  }

  function lockRestore(work) {
    return globalThis.navigator?.locks?.request
      ? navigator.locks.request('lexiloop-restore', work) : work();
  }

  function restoreData(local, stores) {
    return lockRestore(() => replaceData(local, stores));
  }

  async function replaceData(local, stores) {
    if ((await chrome.storage.local.get('lexiloopRestorePending')).lexiloopRestorePending) throw new Error('上次恢复未结束，请点击恢复上次数据');
    const before = { local: await chrome.storage.local.get(KEYS), ...(stores ? await readStores() : {}) };
    await journal(before);
    await chrome.storage.local.set({ lexiloopRestorePending: true });
    try {
      if (stores) await replaceStores(stores);
      await chrome.storage.local.remove(KEYS);
      await chrome.storage.local.set(local);
      await chrome.storage.local.remove('lexiloopRestorePending');
    } catch (error) { await recoverSnapshot(); throw error; }
  }
  async function journal(value) {
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('lexiloopRestoreJournal', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('snapshot');
      r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
    });
    return new Promise((resolve, reject) => {
      const tx = db.transaction('snapshot', value ? 'readwrite' : 'readonly');
      const r = value ? tx.objectStore('snapshot').put(value, 'before') : tx.objectStore('snapshot').get('before');
      tx.oncomplete = () => { db.close(); resolve(r.result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }
  async function recoverSnapshot() {
    const before = await journal();
    if (!before) throw new Error('没有恢复前的数据快照');
    if (Array.isArray(before.files) && Array.isArray(before.indexes)) await replaceStores(before);
    await chrome.storage.local.remove(KEYS);
    await chrome.storage.local.set(before.local);
    await chrome.storage.local.remove('lexiloopRestorePending');
  }
  const recover = () => lockRestore(recoverSnapshot);
  const api = { validate, exportData, importData, exportFolder, importFolder, recover, KEYS };
  globalThis.LexiLoopBackup = api;
  if (typeof module !== 'undefined') module.exports = api;
})();

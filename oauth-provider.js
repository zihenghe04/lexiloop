(() => {
  let port, seq = 0;
  const pending = new Map();
  function request(action, input = {}, onChunk = () => {}, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new Error('已停止生成')); return; }
      if (!port) {
        port = chrome.runtime.connectNative('com.lexiloop.oauth');
        port.onMessage.addListener(msg => {
          const task = pending.get(msg.id); if (!task) return;
          if (msg.type === 'image_chunk') {
            if (!task.imageRequest) return;
            const { index, part, data } = msg;
            const validIndex = Number.isSafeInteger(index) && index >= 0;
            const existing = validIndex ? task.images[index] : null;
            if (typeof data !== 'string' || !data.length || data.length > 256_000 || task.imageChars + data.length > 24_000_000
                || !validIndex || !(part === 0 && index === task.images.length || index === task.images.length - 1 && part === existing?.length)) {
              task.cancel('订阅生图返回了无效的图片分片', 'parse');
              return;
            }
            if (!existing) task.images.push([data]);
            else existing.push(data);
            task.imageChars += data.length;
            task.armTimeout();
            return;
          }
          if (msg.type === 'chunk' || msg.type === 'activity') {
            if (task.streaming) task.armTimeout();
            if (msg.type === 'chunk') task.onChunk(msg.text);
            return;
          }
          pending.delete(msg.id); clearTimeout(task.timer); task.cleanup();
          if (msg.ok && task.imageRequest) {
            const images = task.images.map(chunks => chunks.join(''));
            if (!images.length || images.length !== msg.imageCount || images.some(source => !/^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(source))) {
              task.reject(Object.assign(new Error('订阅生图返回的图片不完整'), { category: 'parse' }));
            } else task.resolve({ ...msg, images });
          } else if (msg.ok) task.resolve(msg);
          else task.reject(Object.assign(new Error(msg.error), { category: msg.category || 'unknown' }));
        });
        port.onDisconnect.addListener(() => {
          const reason = chrome.runtime.lastError?.message || '';
          port = null;
          const message = reason
            ? `OAuth 辅助程序未连接（${reason}）。请在扩展目录运行 node native/install.cjs 后重启 Chrome`
            : 'OAuth 辅助程序未连接，请先运行 native/install.cjs 后重启 Chrome';
          for (const task of pending.values()) { clearTimeout(task.timer); task.cleanup(); task.reject(new Error(message)); }
          pending.clear();
        });
      }
      const id = ++seq;
      const cancel = (reason = '已停止生成', category = 'cancelled') => {
        if (!pending.delete(id)) return;
        try { port?.postMessage({ id: ++seq, action: 'cancel', input: { id } }); } catch {}
        clearTimeout(task.timer); cleanup(); reject(Object.assign(new Error(reason), { category }));
      };
      const onAbort = () => cancel();
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const imageRequest = action === 'generate-image';
      const duration = action === 'ask' || imageRequest ? Number(input.timeoutMs) : 30000;
      const streaming = imageRequest || action === 'ask' && input.purpose !== 'translate';
      const task = { resolve, reject, onChunk, cleanup, streaming, timer: null, armTimeout, cancel, imageRequest, images: [], imageChars: 0 };
      function armTimeout() {
        if (!Number.isFinite(duration) || duration <= 0) return;
        clearTimeout(task.timer);
        task.timer = setTimeout(() => cancel('OAuth 辅助程序长时间未响应', 'timeout'), Math.min(duration + 15000, 2_147_483_647));
      }
      pending.set(id, task);
      armTimeout();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        port.postMessage({ id, action, input });
      } catch (error) {
        pending.delete(id);
        clearTimeout(task.timer);
        cleanup();
        reject(error);
      }
    });
  }
  globalThis.LexiLoopOAuth = { request };
})();

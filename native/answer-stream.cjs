const { formatUpstreamError } = require('./xai-oauth.cjs');

async function readSubscriptionAnswer(fetchImpl, url, options, { input, signal, emit, label }) {
  const configured = Number(input.timeoutMs);
  const timeoutMs = Number.isFinite(configured) && configured > 0 ? Math.min(configured, 2_147_483_647) : 0;
  const idle = input.purpose !== 'translate';
  const controller = new AbortController();
  const requestSignal = AbortSignal.any([signal, controller.signal]);
  let timer;
  let lastActivity;
  function resetTimer() {
    if (!timeoutMs || requestSignal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const message = idle
        ? `${label} 连续 ${Math.ceil(timeoutMs / 1000)} 秒未收到数据，连接已停止`
        : `${label} 请求超时`;
      controller.abort(Object.assign(new Error(message), { category: 'timeout' }));
    }, timeoutMs);
  }
  function receivedData() {
    if (!idle) return;
    resetTimer();
    // Notify the extension of network progress without forwarding hidden reasoning.
    const now = Date.now();
    if (lastActivity === undefined || now - lastActivity >= 5000) {
      lastActivity = now;
      emit();
    }
  }
  resetTimer();
  try {
    const response = await fetchImpl(url, { ...options, signal: requestSignal });
    receivedData();
    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      const error = new Error(formatUpstreamError(label, response.status, raw));
      if (response.status === 408 || response.status === 504) error.category = 'timeout';
      throw error;
    }
    const result = await consumeSse(response.body, emit, label, receivedData);
    if (!idle && result.incompleteReason) throw new Error(result.incompleteReason);
    return result;
  } catch (error) {
    if (controller.signal.aborted && !signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function consumeSse(body, emit, label, receivedData) {
  let answer = '';
  let rest = '';
  let sawEnd = false;
  let incompleteReason = '';
  const decoder = new TextDecoder();
  function consume(line) {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') { sawEnd = true; return; }
    if (!payload) return;
    let event;
    try { event = JSON.parse(payload); } catch { return; }
    if (event.type === 'response.failed' || event.type === 'error') {
      throw new Error(label + ' 未完成回答，请检查模型权限和额度');
    }
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      answer += event.delta;
      emit(event.delta);
    }
    if (event.type === 'response.incomplete') {
      sawEnd = true;
      incompleteReason = event.response?.incomplete_details?.reason === 'max_output_tokens'
        ? '回答达到服务端输出上限'
        : '服务端返回了未完成的回答';
    } else if (event.type === 'response.completed') {
      sawEnd = true;
    }
    if (!answer && sawEnd && Array.isArray(event.response?.output)) {
      for (const item of event.response.output) {
        if (item.type !== 'message') continue;
        for (const block of Array.isArray(item.content) ? item.content : []) {
          if (block.type !== 'output_text' || typeof block.text !== 'string') continue;
          answer += block.text;
          emit(block.text);
        }
      }
    }
  }
  for await (const part of body) {
    if (part.length) receivedData();
    rest += decoder.decode(part, { stream: true });
    const lines = rest.split(/\r?\n/);
    rest = lines.pop();
    lines.forEach(consume);
    if (sawEnd) { rest = ''; break; }
  }
  rest += decoder.decode();
  if (rest) consume(rest);
  if (!answer.trim()) throw new Error(incompleteReason || label + ' 没有返回最终答案');
  if (!sawEnd && !incompleteReason) incompleteReason = '流式连接提前结束，回答可能不完整';
  return { answer, incompleteReason };
}

module.exports = { readSubscriptionAnswer };

// Knodo web chat protocol: POST .../chat/submit, then GET .../stream (SSE).
// This is an internal browser protocol, not the official Knodo OpenAPI contract.

export function normalizeBaseUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('Knodo base URL is required. Set KNODO_BASE_URL or pass --base-url.');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid Knodo base URL: must be an absolute http(s) URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Invalid Knodo base URL: must be an absolute http(s) URL.');
  }
  if (url.username || url.password) {
    throw new Error('Invalid Knodo base URL: must not include embedded credentials.');
  }
  if (url.search || url.hash) {
    throw new Error('Invalid Knodo base URL: must not include a query string or fragment.');
  }
  return raw.replace(/\/+$/, '');
}

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

export class KnodoHttpError extends Error {
  constructor(message, { status = 502, code = 'KNODO_HTTP_ERROR', body = null } = {}) {
    super(message);
    this.name = 'KnodoHttpError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export class KnodoStreamError extends Error {
  constructor(message, { code = 'KNODO_STREAM_ERROR', partial = '' } = {}) {
    super(message);
    this.name = 'KnodoStreamError';
    this.code = code;
    this.partial = partial;
  }
}

export function toPublicModelId(rawOption) {
  return String(rawOption).replace(/^knodo\//, '').replace(/@@/g, '@');
}

export function parseModelConfig(config) {
  const entries = Array.isArray(config?.data) ? config.data : [];
  const modelEntry = entries.find((x) => x && x.name === 'model') || entries[0];
  const options = Array.isArray(modelEntry?.options) ? modelEntry.options.filter((x) => typeof x === 'string') : [];
  const valueMap = config?.modelValueMap && typeof config.modelValueMap === 'object' ? config.modelValueMap : {};
  const runtimeMap = config?.modelRuntimeMap && typeof config.modelRuntimeMap === 'object' ? config.modelRuntimeMap : {};
  const annotations = config?.modelAnnotations && typeof config.modelAnnotations === 'object' ? config.modelAnnotations : {};
  const models = options.map((option) => ({
    publicId: toPublicModelId(option),
    option,
    upstreamModel: typeof valueMap[option] === 'string' ? valueMap[option] : option,
    sdkType: typeof runtimeMap[option] === 'string' ? runtimeMap[option] : 'claude-code',
    annotation: annotations[option] || null,
  }));
  const defaultOption = typeof modelEntry?.value === 'string' && options.includes(modelEntry.value) ? modelEntry.value : options[0];
  const defaultModel = models.find((m) => m.option === defaultOption) || models[0] || null;
  return { models, defaultModel };
}

/** Incremental SSE parser for Knodo's `data: {...}\n\n` event stream. */
export class SseDecoder {
  constructor() {
    this.buffer = '';
  }

  push(text) {
    this.buffer += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const out = [];
    let boundary;
    while ((boundary = this.buffer.indexOf('\n\n')) !== -1) {
      const block = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const event = parseSseBlock(block);
      if (event) out.push(event);
    }
    return out;
  }

  flush() {
    if (!this.buffer.trim()) return [];
    const event = parseSseBlock(this.buffer);
    this.buffer = '';
    return event ? [event] : [];
  }
}

function parseSseBlock(block) {
  const data = [];
  let idText;
  for (const line of block.split('\n')) {
    if (line.startsWith('data:')) {
      let v = line.slice(5);
      if (v.startsWith(' ')) v = v.slice(1);
      data.push(v);
    } else if (line.startsWith('id:')) {
      idText = line.slice(3).trim();
    }
  }
  if (!data.length) return null;
  let event;
  try { event = JSON.parse(data.join('\n')); } catch { return null; }
  if (!event || typeof event !== 'object') return null;
  if (event.eventIndex === undefined && idText && /^\d+$/.test(idText)) event.eventIndex = Number(idText);
  return event;
}

export class KnodoWebClient {
  constructor({ cookie, baseUrl, workspaceId = null, fetchImpl = globalThis.fetch, timeoutMs = 180000 }) {
    if (!cookie) throw new Error('A Knodo web Cookie header is required');
    this.cookie = cookie;
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.workspaceId = workspaceId || null;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.modelCache = null;
  }

  headers(extra = {}) {
    const referer = this.workspaceId ? `${this.baseUrl}/workspaces/${this.workspaceId}` : `${this.baseUrl}/`;
    return {
      cookie: this.cookie,
      origin: this.baseUrl,
      referer,
      'accept-language': 'zh-CN',
      'user-agent': BROWSER_UA,
      ...extra,
    };
  }

  async requestJson(path, { method = 'GET', body, signal, headers = {} } = {}) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: this.headers({ accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: combinedSignal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new KnodoHttpError(`无法连接 Knodo 网页服务：${err.message}`, { code: 'KNODO_NETWORK_ERROR' });
    }
    let text = '';
    try { text = await res.text(); } catch (err) { throw new KnodoHttpError(`读取 Knodo 响应失败：${err.message}`, { status: res.status }); }
    let payload = null;
    try { payload = JSON.parse(text); } catch {}
    if (!res.ok) {
      const detail = payload?.message || payload?.error?.message || payload?.chatError?.message || text.slice(0, 200) || res.statusText;
      throw new KnodoHttpError(`Knodo 返回 HTTP ${res.status}: ${detail}`, { status: res.status, code: payload?.code || `HTTP_${res.status}`, body: payload });
    }
    if (payload && typeof payload === 'object' && 'code' in payload && payload.code !== 'SUCCESS') {
      throw new KnodoHttpError(`Knodo 接口错误：${payload.message || payload.code}`, { status: res.status, code: String(payload.code), body: payload });
    }
    return payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
  }

  async getMe() {
    return this.requestJson('/api/v1/auth/me');
  }

  async getWorkspaces() {
    const data = await this.requestJson('/api/v1/workspaces?page=1&pageSize=100');
    return Array.isArray(data?.list) ? data.list : [];
  }

  async resolveWorkspaceId() {
    if (this.workspaceId) return this.workspaceId;
    const workspaces = await this.getWorkspaces();
    const writable = workspaces.find((w) => ['admin', 'owner'].includes(String(w.userRole || '').toLowerCase()));
    const chosen = writable || workspaces[0];
    if (!chosen?.id) throw new KnodoHttpError('当前账号没有可用的 Knodo 工作空间', { code: 'NO_WORKSPACE' });
    this.workspaceId = String(chosen.id);
    return this.workspaceId;
  }

  async getConfigOptions({ signal } = {}) {
    await this.resolveWorkspaceId();
    return this.requestJson(`/api/v1/workspaces/${encodeURIComponent(this.workspaceId)}/chat/config-options`, { signal });
  }

  async getModels({ refresh = false, signal } = {}) {
    if (!this.modelCache || refresh) {
      const parsed = parseModelConfig(await this.getConfigOptions({ signal }));
      if (!parsed.models.length) throw new KnodoHttpError('Knodo 没有返回任何可用模型', { code: 'NO_MODELS' });
      this.modelCache = parsed;
    }
    return this.modelCache;
  }

  async resolveModel(id) {
    const cached = await this.getModels();
    const wanted = typeof id === 'string' ? id.trim() : '';
    if (!wanted) return cached.defaultModel;
    const found = cached.models.find((m) => m.publicId === wanted || m.option === wanted || m.upstreamModel === wanted);
    if (!found) {
      const known = cached.models.map((m) => m.publicId).join(', ');
      throw new KnodoHttpError(`未知的 Knodo 模型 "${wanted}"。可用模型：${known}`, { status: 400, code: 'UNKNOWN_MODEL' });
    }
    return found;
  }

  async submitChat({ message, model, sdkType, effortLevel = 'auto', permissionMode = 'default', conversationId, signal }) {
    if (typeof message !== 'string' || !message.trim()) throw new KnodoHttpError('message 不能为空', { status: 400, code: 'EMPTY_MESSAGE' });
    await this.resolveWorkspaceId();
    const payload = {
      message,
      clientMessageId: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      permissionMode,
      model,
      effortLevel,
      attachmentRefs: [],
    };
    if (conversationId) payload.conversationId = conversationId;
    if (sdkType) payload.sdkType = sdkType;
    const data = await this.requestJson(`/api/v1/workspaces/${encodeURIComponent(this.workspaceId)}/chat/submit`, {
      method: 'POST', body: payload, signal,
    });
    if (!data?.accepted || !data?.conversationId || !data?.activeResponseId) {
      throw new KnodoHttpError('Knodo 未接受这次提交（缺少 accepted/conversationId/activeResponseId）', { code: 'SUBMIT_NOT_ACCEPTED', body: data });
    }
    return {
      accepted: true,
      conversationId: String(data.conversationId),
      messageId: String(data.messageId || ''),
      activeResponseId: String(data.activeResponseId),
      route: String(data.route || 'started'),
    };
  }

  async getStatus(conversationId, { signal } = {}) {
    await this.resolveWorkspaceId();
    return this.requestJson(`/api/v1/workspaces/${encodeURIComponent(this.workspaceId)}/chat/conversations/${encodeURIComponent(conversationId)}/status`, { signal });
  }

  /** Yield submit-stream events belonging to `responseId`, de-duplicated by eventIndex. */
  async *streamChat({ conversationId, responseId, fromIndex = 0, signal }) {
    await this.resolveWorkspaceId();
    const q = new URLSearchParams({ expectedResponseId: responseId, fromIndex: String(fromIndex) });
    const url = `${this.baseUrl}/api/v1/workspaces/${encodeURIComponent(this.workspaceId)}/chat/conversations/${encodeURIComponent(conversationId)}/stream?${q}`;
    let res;
    try {
      res = await this.fetchImpl(url, { headers: this.headers({ accept: 'text/event-stream' }), signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new KnodoStreamError(`无法连接 Knodo 流式接口：${err.message}`, { code: 'STREAM_NETWORK_ERROR' });
    }
    if (!res.ok) {
      let detail = '';
      try { const t = await res.text(); detail = t.slice(0, 400); } catch {}
      throw new KnodoHttpError(`Knodo stream HTTP ${res.status}${detail ? `: ${detail}` : ''}`, { status: res.status, code: `STREAM_HTTP_${res.status}` });
    }
    if (!res.body) throw new KnodoStreamError('Knodo stream 没有响应体', { code: 'EMPTY_STREAM' });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const sse = new SseDecoder();
    let lastIndex = fromIndex - 1;
    let sawEnd = false;
    try {
      while (!sawEnd) {
        let chunk;
        try { chunk = await reader.read(); } catch (err) {
          if (signal?.aborted) throw err;
          throw new KnodoStreamError(`Knodo 流式响应中断：${err.message}`, { code: 'STREAM_INTERRUPTED' });
        }
        if (chunk.done) break;
        const events = sse.push(decoder.decode(chunk.value, { stream: true }));
        for (const event of events) {
          if (event.responseId && event.responseId !== responseId) continue;
          if (Number.isInteger(event.eventIndex)) {
            if (event.eventIndex <= lastIndex) continue;
            lastIndex = event.eventIndex;
          }
          yield event;
          if (event.type === 'stream_end') { sawEnd = true; break; }
        }
      }
      if (!sawEnd) {
        // A final buffer without the trailing blank line is unusual, but still valid SSE.
        for (const event of sse.flush()) {
          if (event.responseId && event.responseId !== responseId) continue;
          yield event;
          if (event.type === 'stream_end') { sawEnd = true; break; }
        }
      }
    } finally {
      try { await reader.cancel(); } catch {}
    }
    if (!sawEnd) throw new KnodoStreamError('Knodo 流式响应在收到 stream_end 前结束', { code: 'MISSING_STREAM_END' });
  }
}

export function usageFromEvent(event) {
  if (!event || event.type !== 'token_usage') return null;
  const pick = (...keys) => {
    for (const k of keys) if (typeof event[k] === 'number' && Number.isFinite(event[k])) return event[k];
    return null;
  };
  const prompt = pick('inputTokens', 'promptTokens') ?? 0;
  const completion = pick('outputTokens', 'completionTokens') ?? 0;
  const total = pick('totalTokens', 'total') ?? prompt + completion;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}

/** Consume a submitted response, forwarding content deltas to `onDelta` and returning the assembled answer. */
export async function consumeChat(client, { conversationId, activeResponseId, signal, onDelta }) {
  let content = '';
  let usage = null;
  let finishStatus = 'failed';
  let responseId = activeResponseId;
  for await (const event of client.streamChat({ conversationId, responseId: activeResponseId, signal })) {
    if (event.type === 'content') {
      const delta = typeof event.content === 'string' ? event.content : '';
      if (delta) {
        content += delta;
        if (onDelta) await onDelta(delta);
      }
    } else if (event.type === 'token_usage') {
      usage = usageFromEvent(event) || usage;
    } else if (event.type === 'error') {
      throw new KnodoStreamError(event.message || event.error || 'Knodo 流式响应返回 error 事件', { code: 'STREAM_ERROR_EVENT', partial: content });
    } else if (event.type === 'stream_end') {
      finishStatus = String(event.status || 'completed');
    }
  }
  if (finishStatus !== 'completed') {
    throw new KnodoStreamError(`Knodo 响应未成功完成（status=${finishStatus}）`, { code: 'STREAM_NOT_COMPLETED', partial: content });
  }
  return { content, usage, finishStatus, responseId };
}

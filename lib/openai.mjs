// Translation helpers between OpenAI Chat Completions data shapes and Knodo's web chat.

export class OpenAiRequestError extends Error {
  constructor(message, { status = 400, code = 'invalid_request_error', param = null } = {}) {
    super(message);
    this.name = 'OpenAiRequestError';
    this.status = status;
    this.type = status === 400 ? 'invalid_request_error' : 'server_error';
    this.code = code;
    this.param = param;
  }
}

function contentText(content, role, index) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    throw new OpenAiRequestError(`messages[${index}].content 必须是字符串或文本分片数组`, { code: 'invalid_message_content', param: `messages[${index}].content` });
  }
  const parts = [];
  for (let j = 0; j < content.length; j++) {
    const part = content[j];
    if (typeof part === 'string') { parts.push(part); continue; }
    if (!part || typeof part !== 'object') {
      throw new OpenAiRequestError(`messages[${index}].content[${j}] 不是有效的文本分片`, { code: 'invalid_message_content', param: `messages[${index}].content[${j}]` });
    }
    const type = String(part.type || '');
    if (['text', 'input_text', 'output_text'].includes(type) || (type === '' && typeof part.text === 'string')) {
      if (typeof part.text === 'string') parts.push(part.text);
    } else {
      throw new OpenAiRequestError(`暂不支持 ${role} 消息里的 ${type || '未知'} 内容分片；适配器只支持文本`, { code: 'unsupported_content_type', param: `messages[${index}].content[${j}]` });
    }
  }
  return parts.join('');
}

export function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new OpenAiRequestError('messages 必须是非空数组', { code: 'invalid_messages', param: 'messages' });
  }
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message || typeof message !== 'object') {
      throw new OpenAiRequestError(`messages[${i}] 必须是对象`, { code: 'invalid_message', param: `messages[${i}]` });
    }
    const role = String(message.role || '').trim().toLowerCase();
    if (!['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(role)) {
      throw new OpenAiRequestError(`messages[${i}].role 不支持：${role || '(空)'}`, { code: 'invalid_role', param: `messages[${i}].role` });
    }
    const content = contentText(message.content, role, i);
    out.push({ role, content, ...(message.name ? { name: String(message.name) } : {}) });
  }
  const lastUser = [...out].reverse().find((m) => m.role === 'user' && m.content.trim());
  if (!lastUser) {
    throw new OpenAiRequestError('messages 至少需要一条非空的 user 消息', { code: 'missing_user_message', param: 'messages' });
  }
  return out;
}

const ROLE_LABEL = {
  system: 'SYSTEM',
  developer: 'SYSTEM',
  user: 'USER',
  assistant: 'ASSISTANT',
  tool: 'TOOL',
  function: 'TOOL',
};

/**
 * Knodo's /chat/submit takes one message per call, not an OpenAI messages array.
 * For a fresh conversation, flatten the full transcript into that one message so the
 * endpoint remains stateless from the OpenAI client's point of view.
 */
export function buildKnodoPrompt(messages) {
  const normalized = normalizeMessages(messages);
  const header = [
    'You are acting as the assistant in an OpenAI-compatible chat transcript.',
    'Answer the final user message directly. Use the earlier turns only as conversation history.',
    'Reply with text only. Do not call tools, run commands, edit files, create tasks, or perform workspace actions.',
    'If the user asks for work that would need tools, provide your best text/code answer but do not claim you executed anything.',
    '',
  ];
  const blocks = normalized.map((m) => {
    let label = ROLE_LABEL[m.role] || m.role.toUpperCase();
    if (m.name) label += ` (${m.name})`;
    return `[${label}]\n${m.content}`;
  });
  return `${header.join('\n')}${blocks.join('\n\n')}\n[ASSISTANT]`;
}

const EFFORTS = new Set(['auto', 'disabled', 'low', 'medium', 'high', 'max']);

export function normalizeEffort(value, fallback = 'auto') {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const v = value.trim().toLowerCase();
  if (EFFORTS.has(v)) return v;
  if (v === 'none') return 'disabled';
  if (v === 'minimal') return 'low';
  if (v === 'xhigh') return 'max';
  return fallback;
}

export function makeCompletionId(responseId) {
  const suffix = String(responseId || '').replace(/^assistant-/, '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `chatcmpl-${suffix || Date.now().toString(36)}`;
}

export function completionChunk({ id, created, model, delta, finishReason = null, usage, systemFingerprint = 'knodo-web-adapter' }) {
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    system_fingerprint: systemFingerprint,
    choices: [{ index: 0, delta: delta || {}, logprobs: null, finish_reason: finishReason }],
  };
  if (usage !== undefined) chunk.usage = usage;
  return chunk;
}

export function completionObject({ id, created, model, content, usage, systemFingerprint = 'knodo-web-adapter' }) {
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    system_fingerprint: systemFingerprint,
    choices: [{ index: 0, message: { role: 'assistant', content, refusal: null }, logprobs: null, finish_reason: 'stop' }],
    usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

export function errorPayload(message, { type = 'server_error', code = null, param = null } = {}) {
  return { error: { message: String(message || 'Unknown error'), type, param: param ?? null, code: code ?? null } };
}

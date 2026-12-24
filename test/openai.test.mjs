import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAiRequestError, buildKnodoPrompt, completionChunk, makeCompletionId, normalizeEffort, normalizeMessages } from '../lib/openai.mjs';
import { KnodoHttpError, KnodoWebClient, SseDecoder, normalizeBaseUrl, parseModelConfig, toPublicModelId, usageFromEvent } from '../lib/knodo.mjs';

test('normalizeMessages accepts text arrays and maps developer to a system prompt block', () => {
  const messages = normalizeMessages([
    { role: 'developer', content: 'rules' },
    { role: 'user', content: [{ type: 'text', text: 'hello ' }, { type: 'input_text', text: 'world' }] },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'again' },
  ]);
  assert.equal(messages[0].role, 'developer');
  assert.equal(messages[1].content, 'hello world');
  const prompt = buildKnodoPrompt(messages);
  assert.match(prompt, /\[SYSTEM\]\nrules/);
  assert.match(prompt, /\[ASSISTANT\]\nhi/);
  assert.match(prompt, /\[USER\]\nagain\n\[ASSISTANT\]$/);
});

test('normalizeMessages rejects malformed or non-text requests', () => {
  assert.throws(() => normalizeMessages([]), OpenAiRequestError);
  assert.throws(() => normalizeMessages([{ role: 'assistant', content: 'only assistant' }]), /user/);
  assert.throws(() => normalizeMessages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }]), /只支持文本/);
  assert.throws(() => normalizeMessages([{ role: 'bogus', content: 'x' }]), /role/);
});

test('effort and completion identifiers are normalized', () => {
  assert.equal(normalizeEffort('xhigh'), 'max');
  assert.equal(normalizeEffort('none'), 'disabled');
  assert.equal(normalizeEffort('minimal'), 'low');
  assert.equal(normalizeEffort('nonsense'), 'auto');
  assert.equal(normalizeEffort(null, 'high'), 'high');
  assert.equal(makeCompletionId('assistant-abc-123'), 'chatcmpl-abc-123');
});

test('completionChunk produces the expected OpenAI streaming shape', () => {
  const c = completionChunk({ id: 'chatcmpl-x', created: 1, model: 'm', delta: { content: 'OK' } });
  assert.equal(c.object, 'chat.completion.chunk');
  assert.equal(c.choices[0].delta.content, 'OK');
  assert.equal(c.choices[0].finish_reason, null);
});

test('parseModelConfig maps Knodo web model options to public ids and upstream fields', () => {
  const cfg = {
    runtimeType: 'claude-code',
    modelRuntimeMap: { 'knodo/a[1m]': 'claude-code', 'knodo/a[1m]@@codex': 'codex' },
    modelAnnotations: { 'knodo/a[1m]': { multiplier: 0.2 } },
    data: [{ name: 'model', value: 'knodo/a[1m]', options: ['knodo/a[1m]', 'knodo/a[1m]@@codex'] }],
  };
  cfg.modelValueMap = { 'knodo/a[1m]': 'knodo/a[1m]', 'knodo/a[1m]@@codex': 'knodo/a[1m]' };
  const parsed = parseModelConfig(cfg);
  assert.equal(parsed.defaultModel.publicId, 'a[1m]');
  assert.deepEqual(parsed.models.map((m) => m.publicId), ['a[1m]', 'a[1m]@codex']);
  assert.equal(parsed.models[1].sdkType, 'codex');
  assert.equal(parsed.models[0].annotation.multiplier, 0.2);
  assert.equal(toPublicModelId('knodo/x@@codex'), 'x@codex');
});

test('SseDecoder handles split chunks, comments, id fallback and eventIndex de-duplication input', () => {
  const decoder = new SseDecoder();
  assert.deepEqual(decoder.push(': keepalive\n\ndata: {"type":"content","content":"你'), []);
  const events = decoder.push('好","eventIndex":3}\n\nid: 4\ndata: {"type":"stream_end"}\n\n');
  assert.equal(events.length, 2);
  assert.equal(events[0].content, '你好');
  assert.equal(events[0].eventIndex, 3);
  assert.equal(events[1].type, 'stream_end');
  assert.equal(events[1].eventIndex, 4);
});

test('SseDecoder supports multi-line data, CRLF and trailing buffered events', () => {
  const decoder = new SseDecoder();
  const events = decoder.push('data: {"type":"content",\r\ndata: "content":"ok",\r\ndata: "eventIndex":7}\r\n\r\n');
  assert.deepEqual(events, [{ type: 'content', content: 'ok', eventIndex: 7 }]);
  const tail = decoder.push('data: {"type":"stream_end","eventIndex":8}');
  assert.deepEqual(tail, []);
  assert.equal(decoder.flush()[0].type, 'stream_end');
});

test('usage and error helpers are well formed', () => {
  assert.deepEqual(usageFromEvent({ type: 'token_usage', inputTokens: 3, outputTokens: 2 }), { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
  assert.equal(usageFromEvent({ type: 'content' }), null);
  const e = new KnodoHttpError('unauthorized', { status: 401, code: 'HTTP_401' });
  assert.equal(e.status, 401);
});

test('base URL must be supplied explicitly and be a clean http(s) URL', () => {
  assert.equal(normalizeBaseUrl('https://knodo.example.com:8443/'), 'https://knodo.example.com:8443');
  assert.equal(normalizeBaseUrl(' https://knodo.example.com/base/ '), 'https://knodo.example.com/base');
  assert.throws(() => normalizeBaseUrl(''), /base URL is required/);
  assert.throws(() => normalizeBaseUrl('not-a-url'), /Invalid Knodo base URL/);
  assert.throws(() => normalizeBaseUrl('ftp://knodo.example.com'), /Invalid Knodo base URL/);
  assert.throws(() => normalizeBaseUrl('https://user:pass@knodo.example.com'), /embedded credentials/);
  assert.throws(() => normalizeBaseUrl('https://knodo.example.com/?x=1'), /query string or fragment/);
  assert.throws(() => new KnodoWebClient({ cookie: 'test-cookie' }), /base URL is required/);
});

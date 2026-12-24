#!/usr/bin/env node
// Local-only smoke test against a running adapter. Does not need or print Knodo credentials.
const base = (process.env.KNODO_ADAPTER_URL || 'http://127.0.0.1:8787/v1').replace(/\/+$/, '');
const model = process.env.KNODO_SMOKE_MODEL || 'deepseek-v4-flash[1m]';
const apiKey = process.env.KNODO_ADAPTER_API_KEY || 'local-placeholder';
const headers = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };

async function nonStreaming() {
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: 'You are a concise assistant.' },
        { role: 'user', content: 'Remember the codeword: MANGO. Reply with exactly STORED.' },
        { role: 'assistant', content: 'STORED' },
        { role: 'user', content: 'What was the codeword? Reply with only the codeword.' },
      ],
    }),
  });
  if (!res.ok) throw new Error(`non-stream HTTP ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.object !== 'chat.completion' || json.choices?.[0]?.message?.role !== 'assistant') throw new Error('invalid completion shape');
  const content = json.choices[0].message.content;
  console.log('non-stream:', JSON.stringify(content), 'usage:', JSON.stringify(json.usage), 'model:', json.model);
  if (!/MANGO/i.test(content)) throw new Error('multi-turn transcript was not reflected in answer');
  return json;
}

async function streaming() {
  const started = Date.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model, stream: true, stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'Reply with exactly STREAM_OK and do not use any tools.' }],
    }),
  });
  if (!res.ok) throw new Error(`stream HTTP ${res.status}: ${await res.text()}`);
  if (!String(res.headers.get('content-type')).startsWith('text/event-stream')) throw new Error('stream content-type is not SSE');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let chunks = 0;
  let deltas = 0;
  let finished = false;
  let usage = null;
  let done = false;
  while (!done) {
    const { value, done: eof } = await reader.read();
    if (eof) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (!data) continue;
      if (data === '[DONE]') { done = true; break; }
      const obj = JSON.parse(data);
      if (obj.error) throw new Error(`stream error payload: ${JSON.stringify(obj.error)}`);
      if (obj.object !== 'chat.completion.chunk') throw new Error(`invalid stream object: ${obj.object}`);
      chunks++;
      const choice = obj.choices?.[0];
      if (choice?.delta?.content) {
        text += choice.delta.content;
        deltas++;
        console.log(`  +${Date.now() - started}ms delta ${JSON.stringify(choice.delta.content)}`);
      }
      if (choice?.finish_reason) finished = true;
      if (obj.usage) usage = obj.usage;
    }
  }
  await reader.cancel();
  console.log('stream:', JSON.stringify(text), 'chunks:', chunks, 'content-deltas:', deltas, 'finish:', finished, 'usage:', JSON.stringify(usage), 'elapsed_ms:', Date.now() - started);
  if (!finished || !deltas || !text) throw new Error('stream was not a valid incremental completion');
  return { text, usage };
}

try {
  const models = await (await fetch(`${base}/models`, { headers })).json();
  if (!Array.isArray(models.data) || !models.data.length) throw new Error('models endpoint returned no models');
  console.log('models:', models.data.map((m) => m.id).join(', '));
  await nonStreaming();
  await streaming();
  console.log('SMOKE_OK');
} catch (err) {
  console.error('SMOKE_FAILED:', err.message);
  process.exit(1);
}

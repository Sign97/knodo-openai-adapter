#!/usr/bin/env node
/**
 * Local, unofficial OpenAI Chat Completions adapter for the Knodo web chat API.
 *
 * Flow per request:
 *   POST /v1/chat/completions
 *     -> Knodo POST .../chat/submit (new conversation)
 *     -> Knodo GET  .../stream (SSE), forwarding only `content` events
 *     -> OpenAI JSON or `chat.completion.chunk` SSE
 *
 * The adapter binds 127.0.0.1 only. Credentials are read from the environment or
 * directly from an explicitly-debuggable Chromium instance at startup; they are
 * never logged, returned, or persisted by this program.
 */
import http from 'node:http';
import process from 'node:process';
import { timingSafeEqual } from 'node:crypto';
import { getCookiesFromCdp } from './lib/cdp.mjs';
import { KnodoHttpError, KnodoStreamError, KnodoWebClient, consumeChat, normalizeBaseUrl } from './lib/knodo.mjs';
import {
  OpenAiRequestError, buildKnodoPrompt, completionChunk, completionObject, errorPayload,
  makeCompletionId, normalizeEffort,
} from './lib/openai.mjs';

const VERSION = '0.1.0';
const MAX_BODY_BYTES = 16 * 1024 * 1024;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) out[arg.slice(2, eq)] = arg.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[arg.slice(2)] = argv[++i];
    else out[arg.slice(2)] = 'true';
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Knodo web -> OpenAI adapter ${VERSION}

Usage:
  node server.mjs [options]

Options (or matching environment variables):
  --port=8787                     KNODO_ADAPTER_PORT       loopback listen port
  --base-url=<url>                KNODO_BASE_URL           required; Knodo deployment URL
  --workspace=<id>                KNODO_WORKSPACE_ID       optional; auto-detected when omitted
  --model=<public model id>       KNODO_MODEL              default model
  --effort-level=auto             KNODO_EFFORT_LEVEL       auto|disabled|low|medium|high|max
  --permission-mode=default       KNODO_PERMISSION_MODE    default is safer than bypassPermissions
  --timeout-ms=180000             KNODO_TIMEOUT_MS
  --cdp-port=9225                 KNODO_CDP_PORT           read Cookie in memory from this debugging browser
  --api-key=<local key>           KNODO_ADAPTER_API_KEY    optional auth required by this local server

Environment:
  KNODO_BASE_URL=https://...      required Knodo deployment URL (e.g. https://your-knodo-host.example)
  KNODO_COOKIE='session_id=...'   Cookie header copied from the logged-in Knodo web session
                                  (used when --cdp-port is not provided)

OpenAI-compatible endpoints:
  GET  /health
  GET  /v1/models
  POST /v1/chat/completions       stream:true and stream:false, text only

Limitations: no tool/function calling, no embeddings, no image input. Each call creates a
new Knodo conversation. This is an unofficial browser-protocol adapter, not a stable API.`);
  process.exit(0);
}

function positiveInt(value, name, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) throw new Error(`${name} must be a port-like integer (1..65535)`);
  return n;
}

let baseUrl;
try {
  baseUrl = normalizeBaseUrl(args['base-url'] ?? process.env.KNODO_BASE_URL);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

const config = {
  port: positiveInt(args.port ?? process.env.KNODO_ADAPTER_PORT, 'port', 8787),
  cdpPort: args['cdp-port'] !== undefined
    ? positiveInt(args['cdp-port'], '--cdp-port')
    : (process.env.KNODO_CDP_PORT ? positiveInt(process.env.KNODO_CDP_PORT, 'KNODO_CDP_PORT') : null),
  baseUrl,
  workspaceId: args.workspace ?? process.env.KNODO_WORKSPACE_ID ?? '',
  model: args.model ?? process.env.KNODO_MODEL ?? '',
  effortLevel: normalizeEffort(args['effort-level'] ?? process.env.KNODO_EFFORT_LEVEL ?? 'auto', 'auto'),
  permissionMode: args['permission-mode'] ?? process.env.KNODO_PERMISSION_MODE ?? 'default',
  timeoutMs: positiveInt(args['timeout-ms'] ?? process.env.KNODO_TIMEOUT_MS, 'timeout-ms', 180000),
  localApiKey: String(args['api-key'] ?? process.env.KNODO_ADAPTER_API_KEY ?? ''),
  cookieFromEnv: process.env.KNODO_COOKIE || '',
};

let cookie = config.cookieFromEnv;
if (config.cdpPort) {
  process.stderr.write(`Reading Knodo web login from loopback CDP port ${config.cdpPort} (cookie stays in memory)...\n`);
  cookie = await getCookiesFromCdp(config.cdpPort, new URL(config.baseUrl).hostname);
} else if (!cookie) {
  console.error('Missing Knodo web Cookie.\n  Option A: $env:KNODO_COOKIE = (node scripts/cookie.mjs --port=9225)\n  Option B: node server.mjs --cdp-port=9225\nNever commit a Cookie or an internal deployment URL to source control.');
  process.exit(2);
}
if (args['cdp-port'] && config.cookieFromEnv) delete process.env.KNODO_COOKIE;

if (!['default', 'plan', 'acceptEdits', 'bypassPermissions'].includes(config.permissionMode)) {
  console.error(`Unsupported permission mode: ${config.permissionMode}`);
  process.exit(2);
}

const client = new KnodoWebClient({
  cookie,
  baseUrl: config.baseUrl,
  workspaceId: config.workspaceId || null,
  timeoutMs: config.timeoutMs,
});

let initialModels;
try {
  await client.resolveWorkspaceId();
  initialModels = await client.getModels({ refresh: true });
} catch (err) {
  console.error(`Startup failed while contacting Knodo: ${err.message}`);
  if (err.status === 401 || err.status === 403) console.error('The Knodo login Cookie is probably expired or invalid. Log in to the web app again and refresh the Cookie.');
  process.exit(1);
}
if (config.model) {
  try { await client.resolveModel(config.model); } catch (err) { console.error(`Startup failed: ${err.message}`); process.exit(2); }
}

function json(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function openAiError(res, status, message, { type = 'server_error', code = null, param = null } = {}) {
  json(res, status, errorPayload(message, { type, code, param }));
}

function errorDetails(err) {
  if (err instanceof OpenAiRequestError) {
    return { status: err.status, type: err.type, code: err.code, param: err.param, message: err.message };
  }
  if (err instanceof KnodoHttpError) {
    let status = 502;
    if ([400, 413, 429].includes(err.status)) status = err.status;
    else if (err.status === 401 || err.status === 403) status = 401;
    let message = err.message;
    if (status === 401) message += '。Knodo 网页登录可能已过期，请重新登录并更新 Cookie。';
    return { status, type: status === 401 ? 'authentication_error' : 'server_error', code: err.code || 'upstream_error', message };
  }
  if (err instanceof KnodoStreamError) return { status: 502, type: 'server_error', code: err.code, message: err.message };
  if (err?.name === 'TimeoutError') return { status: 504, type: 'server_error', code: 'upstream_timeout', message: 'Knodo 响应超时' };
  if (err?.name === 'AbortError') return { status: 499, type: 'server_error', code: 'aborted', message: '请求已取消' };
  return { status: 500, type: 'server_error', code: 'internal_error', message: err?.message || 'Internal error' };
}

function checkLocalAuth(req) {
  if (!config.localApiKey) return true;
  const auth = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(config.localApiKey);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new OpenAiRequestError(`请求体超过 ${MAX_BODY_BYTES} 字节`, { status: 413, code: 'request_too_large' });
    chunks.push(chunk);
  }
  let text;
  try { text = Buffer.concat(chunks).toString('utf8'); } catch { throw new OpenAiRequestError('无法读取请求体'); }
  let body;
  try { body = JSON.parse(text); } catch { throw new OpenAiRequestError('请求体不是有效的 JSON', { code: 'invalid_json' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new OpenAiRequestError('请求体必须是 JSON 对象', { code: 'invalid_body' });
  return body;
}

async function writeSse(res, value) {
  if (res.destroyed || res.writableEnded) return false;
  const ok = res.write(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`);
  if (ok) return true;
  // Respect backpressure, but do not hang if the client disconnects while waiting.
  await new Promise((resolve) => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done);
    res.once('close', done);
  });
  return !res.destroyed && !res.writableEnded;
}

const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  let pathname = '/';
  try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch {}
  res.setHeader('x-knodo-adapter', `v${VERSION}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { allow: 'GET,POST,OPTIONS', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' });
    res.end();
    return;
  }

  try {
    if (req.method === 'GET' && pathname === '/health') {
      json(res, 200, {
        ok: true,
        service: 'knodo-openai-adapter',
        version: VERSION,
        workspaceId: client.workspaceId,
        defaultModel: config.model ? (await client.resolveModel(config.model)).publicId : initialModels.defaultModel.publicId,
        upstreamBaseUrl: config.baseUrl,
      });
      return;
    }

    if (pathname === '/v1/models' || pathname.startsWith('/v1/models/')) {
      if (!checkLocalAuth(req)) { openAiError(res, 401, 'Invalid local adapter API key', { type: 'authentication_error', code: 'invalid_api_key' }); return; }
      if (req.method !== 'GET') { openAiError(res, 405, 'Method not allowed', { code: 'method_not_allowed' }); return; }
      const data = await client.getModels({ refresh: pathname === '/v1/models' });
      const modelObject = (m) => ({ id: m.publicId, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'knodo-web', root: m.upstreamModel, ...(m.annotation?.multiplier !== undefined ? { x_knodo_multiplier: m.annotation.multiplier } : {}) });
      if (pathname === '/v1/models') {
        json(res, 200, { object: 'list', data: data.models.map(modelObject) });
      } else {
        const id = decodeURIComponent(pathname.slice('/v1/models/'.length));
        const m = data.models.find((x) => x.publicId === id);
        if (!m) { openAiError(res, 404, `Model not found: ${id}`, { code: 'model_not_found', type: 'invalid_request_error' }); return; }
        json(res, 200, modelObject(m));
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      if (!checkLocalAuth(req)) { openAiError(res, 401, 'Invalid local adapter API key', { type: 'authentication_error', code: 'invalid_api_key' }); return; }
      const body = await readJsonBody(req);
      const prompt = buildKnodoPrompt(body.messages);
      if (body.n !== undefined && body.n !== 1) throw new OpenAiRequestError('只支持 n=1', { code: 'unsupported_parameter', param: 'n' });
      if (body.tools?.length) console.error(`[chat] warning: tools 参数已忽略（此适配器不是工具调用桥）`);
      const selected = await client.resolveModel(body.model || config.model);
      const effortLevel = normalizeEffort(body.reasoning_effort ?? body.effort_level, config.effortLevel);
      const shouldStream = body.stream === true;
      const abort = new AbortController();
      res.on('close', () => { if (!res.writableEnded) abort.abort(); });

      const submit = await client.submitChat({
        message: prompt,
        model: selected.upstreamModel,
        sdkType: selected.sdkType,
        effortLevel,
        permissionMode: config.permissionMode,
        signal: abort.signal,
      });
      const id = makeCompletionId(submit.activeResponseId);
      const created = Math.floor(Date.now() / 1000);
      console.error(`[chat] model=${selected.publicId} stream=${shouldStream} conversation=${submit.conversationId} response=${submit.activeResponseId}`);
      const onEvent = shouldStream ? async (delta) => {
        await writeSse(res, completionChunk({ id, created, model: selected.publicId, delta: { content: delta } }));
      } : undefined;

      if (!shouldStream) {
        const result = await consumeChat(client, { conversationId: submit.conversationId, activeResponseId: submit.activeResponseId, signal: abort.signal });
        json(res, 200, completionObject({ id, created, model: selected.publicId, content: result.content, usage: result.usage }));
        console.error(`[chat] done in ${Date.now() - startedAt}ms chars=${result.content.length}`);
        return;
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders?.();
      await writeSse(res, completionChunk({ id, created, model: selected.publicId, delta: { role: 'assistant', content: '' } }));
      try {
        const result = await consumeChat(client, { conversationId: submit.conversationId, activeResponseId: submit.activeResponseId, signal: abort.signal, onDelta: onEvent });
        await writeSse(res, completionChunk({ id, created, model: selected.publicId, delta: {}, finishReason: 'stop' }));
        if (body.stream_options?.include_usage) {
          await writeSse(res, {
            id, object: 'chat.completion.chunk', created, model: selected.publicId,
            choices: [], usage: result.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          });
        }
        await writeSse(res, '[DONE]');
        if (!res.writableEnded) res.end();
        console.error(`[chat] stream done in ${Date.now() - startedAt}ms chars=${result.content.length}`);
      } catch (err) {
        if (abort.signal.aborted || res.destroyed) return;
        const d = errorDetails(err);
        console.error(`[chat] stream error: ${d.code} ${d.message}`);
        await writeSse(res, errorPayload(d.message, { type: d.type, code: d.code }));
        await writeSse(res, '[DONE]');
        if (!res.writableEnded) res.end();
      }
      return;
    }

    openAiError(res, 404, `Not found: ${req.method} ${pathname}`, { type: 'invalid_request_error', code: 'not_found' });
  } catch (err) {
    const d = errorDetails(err);
    if (d.code !== 'aborted') console.error(`[http ${d.status}] ${d.code}: ${d.message}`);
    if (res.headersSent) { if (!res.writableEnded) res.end(); }
    else openAiError(res, d.status, d.message, { type: d.type, code: d.code, param: d.param || null });
  }
});

server.requestTimeout = 0; // streaming answers can legitimately outlive Node's default
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;
server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

server.listen(config.port, '127.0.0.1', () => {
  console.error(`Knodo web -> OpenAI adapter v${VERSION} listening on http://127.0.0.1:${config.port}/v1`);
  console.error(`Workspace: ${client.workspaceId}`);
  console.error(`Models: ${initialModels.models.map((m) => m.publicId).join(', ')}`);
  console.error(`Default model: ${config.model ? (initialModels.models.find((m) => m.publicId === config.model || m.option === config.model)?.publicId || config.model) : initialModels.defaultModel.publicId}`);
  console.error(`Permission mode sent to Knodo: ${config.permissionMode}; effort: ${config.effortLevel}`);
  console.error(`Local API-key requirement: ${config.localApiKey ? 'enabled' : 'disabled (loopback only)'}`);
});

function shutdown(signal) {
  console.error(`\n${signal}: shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

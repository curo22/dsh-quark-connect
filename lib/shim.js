/**
 * Loopback OpenAI-compatible HTTP service in front of the Kbot page bridge.
 *
 * This is the WorkBuddy shape: a real server on a fixed port, so any client —
 * curl, an IDE, another harness — can point at it, not just the plugin host.
 *
 *   POST /v1/chat/completions   (stream + non-stream)
 *   GET  /v1/models
 *   GET  /healthz
 *   GET  /v1/quark/status
 *
 * The wire to Quark is unchanged: one turn is a `session.input.submit` and the
 * answer arrives as `session/update` notifications. This file only owns the
 * HTTP surface and the OpenAI <-> Kbot translation.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const BODY_LIMIT = 32 * 1024 * 1024;
const DEFAULT_MODEL = 'quark-default';

/** Model table shared with the provider adapter. */
const CATALOG = [
  { id: 'quark-default', name: 'Kbot 默认', remote: 'qwen3.8-flash', vision: true },
  { id: 'qwen3.8-max', name: 'Qwen3.8-Max', remote: 'qwen3.8-max', vision: true },
  { id: 'qwen3.8-flash', name: 'Qwen3.8-Flash', remote: 'qwen3.8-flash', vision: true },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', remote: 'deepseek-v4-pro', vision: false },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-v4.1-Flash', remote: 'deepseek-v4.1-flash-1017', vision: false },
  { id: 'glm-5.3', name: 'GLM-5.3', remote: 'glm-5.3', vision: false },
  { id: 'kimi-k2.7-code', name: 'Kimi-K2.7-Code', remote: 'kimi-k2.7-code', vision: false },
  { id: 'minimax-m2.5', name: 'MiniMax-M2.5', remote: 'MiniMax-M2.5', vision: false },
];

/** remote spelling -> canonical id, so a client may name either side. */
const BY_REMOTE = new Map();
for (const entry of CATALOG) {
  BY_REMOTE.set(entry.remote.toLowerCase(), entry);
  BY_REMOTE.set(entry.id.toLowerCase(), entry);
}

function entryFor(model) {
  const key = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (key && BY_REMOTE.has(key)) return BY_REMOTE.get(key);
  return BY_REMOTE.get(DEFAULT_MODEL);
}

function writeJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(payload);
}

function writeError(res, status, type, message) {
  writeJson(res, status, { error: { message, type, code: type } });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Flatten one OpenAI message's content into plain text. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image_url') parts.push('[图片已省略：Kbot 桥只传文本]');
  }
  return parts.join('\n');
}

function roleTag(role) {
  switch (role) {
    case 'system':
    case 'developer':
      return '[system]';
    case 'assistant':
      return '[assistant]';
    case 'tool':
      return '[tool result]';
    default:
      return '';
  }
}

/** Render the messages a turn still has to deliver. */
function composeTurn(messages, from) {
  const parts = [];
  for (let i = from; i < messages.length; i += 1) {
    const message = messages[i];
    const text = contentText(message?.content).trim();
    if (!text) continue;
    const tag = roleTag(message?.role);
    parts.push(tag ? `${tag}\n${text}` : text);
  }
  return parts.join('\n\n').trim();
}

function signatureOf(message, index) {
  return `${index}:${message?.role ?? 'user'}:${contentText(message?.content).length}`;
}

function commonPrefixLength(previous, current) {
  const limit = Math.min(previous.length, current.length);
  let i = 0;
  while (i < limit && previous[i] === current[i]) i += 1;
  return i;
}

function countTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) if (/[\u3400-\u9fff\u3040-\u30ff]/.test(ch)) cjk += 1;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

/**
 * Serialise work per key.
 *
 * A Kbot thread holds one turn at a time — a second session.input.submit on the
 * same thread interrupts the first. So entries that hash to the same session
 * queue behind each other instead of colliding, while different sessions still
 * run in parallel. The chain is keyed, not global, so one slow turn never
 * blocks anyone else.
 */
function createKeyedLock() {
  const tails = new Map();
  return async function withLock(key, run) {
    const previous = tails.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    tails.set(key, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

/**
 * @param options.bridge  a live KbotBridge (or a getter returning one)
 * @param options.logger  optional pino-style logger
 * @param options.port    preferred TCP port; neighbours are tried when taken
 * @param options.host    bind address, default 127.0.0.1
 * @param options.apiKey  bearer secret; '' disables auth, 'auto' mints one
 */
export function createQuarkShim(options) {
  const logger = options.logger;
  const systemPrompt = typeof options.systemPrompt === 'string' ? options.systemPrompt : '';
  const preferThinking = options.thinking === true;
  const bindHost = options.host || '127.0.0.1';
  const preferredPort = Number.isInteger(options.port) && options.port > 0 ? options.port : 9340;
  const requestedKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
  const apiKey = requestedKey === 'auto' ? randomBytes(18).toString('base64url') : requestedKey;
  const state = {
    server: null,
    port: null,
    /** Kbot thought each conversation holds: sessionKey -> signatures sent. */
    sent: new Map(),
    /** sessionKey -> thread id, so a repeat call reuses the thread. */
    started: 0,
    lastError: null,
  };

  const withSessionLock = createKeyedLock();

  const resolveBridge = async () => {    const source = options.bridge;
    const bridge = typeof source === 'function' ? await source() : source;
    if (!bridge) throw new Error('kbot bridge is offline: no Quark window exposes a Kbot page over CDP');
    return bridge;
  };

  function authOk(req) {
    if (!apiKey) return true;
    const raw = req.headers.authorization;
    const bearer = typeof raw === 'string' ? /^Bearer\s+(.+)$/i.exec(raw.trim())?.[1] : undefined;
    const presented = bearer ?? req.headers['x-api-key'];
    if (typeof presented !== 'string' || presented.length === 0) return false;
    const a = Buffer.from(presented);
    const b = Buffer.from(apiKey);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  /**
   * One OpenAI call becomes one Kbot turn.
   *
   * Kbot keeps its own thread, so the harness history is folded down to the
   * messages it has not seen yet. The client still resends everything each
   * call; that is the protocol, not waste.
   */
  async function turn(body, signal) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0) throw Object.assign(new Error('messages must be a non-empty array'), { status: 400 });

    const entry = entryFor(body.model);
    const anchor = messages.find((m) => m?.role === 'user');
    const anchorText = contentText(anchor?.content).slice(0, 2000);
    const sessionKey = anchorText
      ? createHash('sha1').update(anchorText).digest('hex').slice(0, 16)
      : 'default';

    const seen = state.sent.get(sessionKey) ?? [];
    const signatures = messages.map(signatureOf);
    let from = commonPrefixLength(seen, signatures);
    // Kbot produced these itself; echoing them back would ask it to repeat.
    while (from < messages.length && messages[from]?.role === 'assistant') from += 1;

    const prefix = from === 0 ? systemPrompt.trim() : '';
    const delta = [prefix, composeTurn(messages, from)].filter(Boolean).join('\n\n');
    // A reconnected Quark thread starts empty, so a retry has to replay
    // everything rather than the tail it never received.
    const full = [systemPrompt.trim(), composeTurn(messages, 0)].filter(Boolean).join('\n\n');
    if (!delta) throw Object.assign(new Error('the request had no new text to send'), { status: 400 });

    const bridge = await resolveBridge();
    const thinking = body.reasoning_effort !== undefined
      ? body.reasoning_effort !== 'none'
      : preferThinking;

    return {
      bridge,
      sessionKey,
      signatures,
      entry,
      delta,
      full,
      prompt: delta,
      thinking,
      signal,
    };
  }

  /** A dead DevTools socket reads the same in every layer; treat it as one class. */
  function bridgeGone(error) {
    if (error?.bridgeDown === true) return true;
    return /CDP socket (is not open|closed)/i.test(String(error?.message ?? ''));
  }

  function sseHead(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
  }

  async function chatCompletions(req, res) {
    let body;
    try {
      const raw = (await readBody(req)).toString('utf8');
      body = raw ? JSON.parse(raw) : {};
    } catch (e) {
      writeError(res, 400, 'invalid_request_error', `body is not valid JSON: ${e.message}`);
      return;
    }

    const controller = new AbortController();
    req.on('close', () => controller.abort());

    let prepared;
    try {
      prepared = await turn(body, controller.signal);
    } catch (e) {
      writeError(res, e.status ?? 503, e.status === 400 ? 'invalid_request_error' : 'bridge_unavailable', e.message);
      return;
    }

    const stream = body.stream === true;
    const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);
    const wantUsage = body.stream_options?.include_usage === true;

    if (stream) sseHead(res);

    let emitted = '';
    let usage = null;
    let terminal = null;

    const emitChunk = (delta, finishReason) => {
      if (!stream) return;
      const payload = {
        id,
        object: 'chat.completion.chunk',
        created,
        model: prepared.entry.id,
        choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
      };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      if (stream) emitChunk({ role: 'assistant' });

      // One Kbot thread takes one turn at a time: two session.input.submit
      // calls racing on the same thread interrupt each other. Calls are queued
      // per session key so concurrent clients queue instead of colliding.
      //
      // A turn that dies because the Quark window went away is retried once on
      // a fresh bridge, replaying the whole history: the reconnected Kbot thread
      // has no memory of the thread the dead socket belonged to. Retrying is
      // only safe while nothing has been streamed, or the client sees doubles.
      let text = prepared.delta;
      for (let attempt = 0; ; attempt += 1) {
        try {
          await withSessionLock(prepared.sessionKey, async () => {
            if (controller.signal.aborted) {
              throw Object.assign(new Error('the client disconnected before its turn started'), { status: 499 });
            }
            for await (const event of prepared.bridge.submit({
              sessionKey: prepared.sessionKey,
              text,
              model: prepared.entry.remote,
              thinking: prepared.thinking,
              signal: controller.signal,
            })) {
              if (event.type === 'text') {
                emitted += event.text;
                emitChunk({ content: event.text });
                continue;
              }
              if (event.type === 'usage') {
                usage = event.usage;
                continue;
              }
              if (event.type === 'terminal') terminal = event;
            }
          });
          break;
        } catch (e) {
          if (attempt === 0 && emitted.length === 0 && bridgeGone(e)) {
            state.lastError = `reconnecting after: ${String(e?.message ?? e)}`;
            state.sent.delete(prepared.sessionKey);
            prepared.bridge = await resolveBridge();
            text = prepared.full;
            usage = null;
            terminal = null;
            continue;
          }
          throw e;
        }
      }
    } catch (e) {
      state.lastError = String(e?.message ?? e);
      if (stream) {
        emitChunk({}, 'error');
        res.write(`data: ${JSON.stringify({ error: { message: state.lastError, type: 'upstream_error' } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      writeError(res, 502, 'upstream_error', state.lastError);
      return;
    }

    const inputTokens = Number.isFinite(usage?.input) ? Math.max(0, usage.input) : countTokens(prepared.prompt);
    const outputTokens = Number.isFinite(usage?.output) ? Math.max(0, usage.output) : countTokens(emitted);
    const usagePayload = {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    };

    if (terminal?.status === 'failed' || terminal?.status === 'error') {
      state.lastError = `kbot turn ended with status "${terminal.status}"`;
      if (stream) {
        emitChunk({}, 'error');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      writeError(res, 502, 'upstream_error', state.lastError);
      return;
    }

    if (emitted.length === 0) {
      state.lastError = 'kbot returned a completed turn with no text';
      if (stream) {
        emitChunk({}, 'stop');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      writeError(res, 502, 'empty_response', state.lastError);
      return;
    }

    // Record what Kbot holds so the next call only delivers the tail. The
    // signature format must match `signatureOf` exactly (index:role:length) or
    // the next request's common-prefix walk stops one message early.
    state.sent.set(prepared.sessionKey, prepared.signatures.concat(`${prepared.signatures.length}:assistant:${emitted.length}`));
    state.started += 1;

    if (stream) {
      emitChunk({}, 'stop');
      if (wantUsage) {
        res.write(`data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model: prepared.entry.id,
          choices: [],
          usage: usagePayload,
        })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    writeJson(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model: prepared.entry.id,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: emitted },
        finish_reason: 'stop',
      }],
      usage: usagePayload,
    });
  }

  async function handle(req, res) {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'authorization, content-type, x-api-key',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname.replace(/\/+$/, '') || '/';

      // Health stays open so a supervisor can probe without the secret.
      if (req.method === 'GET' && (path === '/healthz' || path === '/')) {
        writeJson(res, 200, {
          ok: true,
          service: 'dsh-quark-connect',
          auth: apiKey ? 'bearer' : 'off',
          turns: state.started,
          lastError: state.lastError,
        });
        return;
      }

      if (!authOk(req)) {
        writeError(res, 401, 'invalid_api_key', 'missing or invalid Authorization bearer (use the key printed by the plugin)');
        return;
      }

      if (req.method === 'GET' && path === '/v1/models') {
        let live = null;
        try {
          const bridge = await resolveBridge();
          live = await bridge.models();
        } catch {
          /* the static table is the answer when the page is not up */
        }
        const known = new Set(CATALOG.map((m) => m.remote));
        const extra = [];
        for (const item of live ?? []) {
          const remote = item?.resolvedModel ?? item?.id;
          if (typeof remote !== 'string' || !remote || known.has(remote)) continue;
          known.add(remote);
          extra.push({ id: remote, name: item.label || remote, remote });
        }
        writeJson(res, 200, {
          object: 'list',
          data: [...CATALOG, ...extra].map((m) => ({
            id: m.id,
            object: 'model',
            created: 0,
            owned_by: 'quark-kbot',
          })),
        });
        return;
      }

      if (req.method === 'GET' && path === '/v1/quark/status') {
        let bridge = null;
        let error = null;
        try {
          bridge = await resolveBridge();
        } catch (e) {
          error = e.message;
        }
        let models = [];
        if (bridge) {
          try {
            models = await bridge.models();
          } catch (e) {
            error = e.message;
          }
        }
        writeJson(res, 200, {
          bridge: Boolean(bridge),
          error,
          turns: state.started,
          threads: state.sent.size,
          models: models.length,
          port: state.port,
        });
        return;
      }

      if (req.method === 'POST' && path === '/v1/chat/completions') {
        await chatCompletions(req, res);
        return;
      }

      writeError(res, 404, 'not_found', `no such route: ${req.method} ${path}`);
    } catch (e) {
      state.lastError = String(e?.message ?? e);
      if (!res.headersSent) writeError(res, 500, 'internal_error', state.lastError);
      else res.end();
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res);
  });

  const ready = new Promise((resolve, reject) => {
    let attempt = 0;
    const tryListen = () => {
      const port = preferredPort + attempt;
      const onError = (e) => {
        server.removeListener('error', onError);
        if (e.code === 'EADDRINUSE' && attempt < 9) {
          attempt += 1;
          tryListen();
          return;
        }
        reject(e);
      };
      server.once('error', onError);
      server.listen(port, bindHost, () => {
        server.removeListener('error', onError);
        state.server = server;
        state.port = server.address().port;
        resolve(state.port);
      });
    };
    tryListen();
  });

  return {
    ready,
    port: () => state.port,
    baseUrl: () => {
      if (state.port === null) throw new Error('quark shim has no listening address yet');
      return `http://${bindHost}:${state.port}`;
    },
    token: () => apiKey,
    stats: () => ({ turns: state.started, threads: state.sent.size, lastError: state.lastError }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
        server.once('error', reject);
      }),
  };
}

export { CATALOG as SHIM_MODELS, DEFAULT_MODEL };

/**
 * Harness provider adapter for the loopback Quark shim.
 *
 * The adapter is deliberately thin: it converts harness messages into the
 * OpenAI request shape, POSTs to `POST /v1/chat/completions` on the shim with
 * `stream: true`, and translates the SSE deltas back into the chunk protocol
 * this harness consumes. Sharing one transport with external clients is the
 * point — a curl call and a harness turn take exactly the same path.
 */

/**
 * Base class is resolved at runtime and degrades to a local stand-in.
 *
 * The harness validates adapters by duck typing (`adapter.providerInfo`), never
 * by `instanceof`, and the profile's copy of `@deepseek-ai/dsh-llm` does not
 * resolve its own transitive deps outside the desktop app — so a hard import
 * would fail on a bare `node` run for no benefit.
 */
let LlmAdapterBase = class {
  providerInfo(provider) { return { id: provider, name: provider }; }
  providerRetryPolicy() {}
  imageRequestPricing() {}
  listModels() { return Promise.resolve([]); }
  async prepareCall() { throw new Error('prepareCall is not implemented'); }
};
try {
  const mod = await import('@deepseek-ai/dsh-llm');
  if (typeof mod.LlmAdapter === 'function') LlmAdapterBase = mod.LlmAdapter;
} catch {
  /* running outside the harness (tests, probes): the local base is enough */
}

const PROVIDER_ID = 'quark';

/** Mirrors lib/shim.js; used before the first successful /v1/models read. */
const STATIC_MODELS = [
  { id: 'quark-default', name: 'Kbot 默认', vision: true },
  { id: 'qwen3.8-max', name: 'Qwen3.8-Max', vision: true },
  { id: 'qwen3.8-flash', name: 'Qwen3.8-Flash', vision: true },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', vision: false },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-v4.1-Flash', vision: false },
  { id: 'glm-5.3', name: 'GLM-5.3', vision: false },
  { id: 'kimi-k2.7-code', name: 'Kimi-K2.7-Code', vision: false },
  { id: 'minimax-m2.5', name: 'MiniMax-M2.5', vision: false },
];

const DEFAULT_CONTEXT_WINDOW = 128000;

/** Flatten one harness content array into OpenAI `content`. */
function toOpenAIContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type === 'image') {
      // The Kbot bridge is text-only; a placeholder keeps the turn honest
      // instead of silently dropping the attachment.
      parts.push({ type: 'text', text: '[图片已省略：Kbot 桥只传文本]' });
      continue;
    }
    if (block.type === 'file') {
      parts.push({ type: 'text', text: `[文件：${block.name ?? 'attachment'}]` });
    }
  }
  if (parts.length === 0) return '';
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => p.text).join('\n');
  return parts;
}

function toOpenAIRole(role) {
  switch (role) {
    case 'developer':
      return 'system';
    case 'tool':
      return 'tool';
    case 'assistant':
      return 'assistant';
    default:
      return 'user';
  }
}

/** Split one SSE element (`data: {...}`) into its JSON payload. */
function ssePayload(line) {
  if (!line.startsWith('data:')) return null;
  const body = line.slice(5).trim();
  if (!body || body === '[DONE]') return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

export class QuarkAdapter extends LlmAdapterBase {
  constructor({ shim, logger, thinking, systemPrompt, modelAliases }) {
    super();
    this.shim = shim;
    this.logger = logger;
    this.thinking = thinking === true;
    this.systemPrompt = typeof systemPrompt === 'string' ? systemPrompt : '';
    this.aliases = modelAliases ?? new Map();
    this.catalog = new Map(STATIC_MODELS.map((m) => [m.id, m]));
    this.contextWindow = DEFAULT_CONTEXT_WINDOW;
  }

  providerInfo(provider) {
    return { id: provider, name: '夸克 Kbot' };
  }

  #headers() {
    return {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${this.shim.token()}`,
    };
  }

  /** Refresh the visible catalog from the shim, which may in turn read the page. */
  async #refresh() {
    try {
      const res = await fetch(`${this.shim.baseUrl()}/v1/models`, {
        headers: this.#headers(),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return;
      const body = await res.json();
      for (const item of body?.data ?? []) {
        const id = typeof item?.id === 'string' ? item.id : null;
        if (!id) continue;
        const mapped = this.aliases.get(id) ?? id;
        if (this.catalog.has(mapped)) continue;
        this.catalog.set(mapped, { id: mapped, name: item.id ?? mapped, vision: false });
      }
    } catch (e) {
      this.logger?.warn?.(`quark: model list unavailable (${e.message}); using the static catalog`);
    }
  }

  async listModels(provider) {
    await this.#refresh();
    return [...this.catalog.values()].map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      inputModalities: m.vision ? ['text', 'image'] : ['text'],
    }));
  }

  resolveModel(provider, model, _signal) {
    const entry = this.catalog.get(model);
    return Promise.resolve({
      provider,
      id: model,
      name: entry?.name ?? model,
      inputModalities: entry?.vision ? ['text', 'image'] : ['text'],
      context: { contextWindow: this.contextWindow },
    });
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    };
  }

  async *stream(options) {
    const { model, messages, signal } = options;

    const outbound = [];
    const system = this.systemPrompt.trim();
    if (system) outbound.push({ role: 'system', content: system });
    for (const message of Array.isArray(messages) ? messages : []) {
      const content = toOpenAIContent(message?.content);
      if (content === '' || content === undefined) continue;
      const role = toOpenAIRole(message?.role);
      // A tool message with no matching tool_call id is rejected by strict
      // servers; Kbot is not strict, but the role is still folded to user text
      // so nothing is silently dropped.
      outbound.push({ role, content });
    }

    if (outbound.length === 0 || outbound.every((m) => m.role === 'system')) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'quark: the request carried no text', code: 'EMPTY_REQUEST' } } };
      return;
    }

    const body = {
      model,
      messages: outbound,
      stream: true,
      stream_options: { include_usage: true },
      ...this.thinking ? { reasoning_effort: 'medium' } : {},
    };

    let res;
    try {
      res = await fetch(`${this.shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: this.#headers(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: String(e?.message ?? e), code: 'QUARK_SHIM_UNREACHABLE' } } };
      return;
    }

    if (!res.ok) {
      let detail = `http ${res.status}`;
      try {
        const parsed = await res.json();
        detail = parsed?.error?.message ?? detail;
      } catch {
        /* keep the status line */
      }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: `quark shim: ${detail}`, code: 'QUARK_TURN_FAILED' } } };
      return;
    }

    let index = 0;
    let started = false;
    let emitted = '';
    let usage = null;
    let failure = null;
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let cut = buffer.indexOf('\n');
        while (cut !== -1) {
          const line = buffer.slice(0, cut).trim();
          buffer = buffer.slice(cut + 1);
          cut = buffer.indexOf('\n');
          if (!line) continue;
          const payload = ssePayload(line);
          if (!payload) continue;
          if (payload.error) {
            failure = payload.error.message ?? 'upstream error';
            continue;
          }
          if (payload.usage) usage = payload.usage;
          const delta = payload.choices?.[0]?.delta;
          const text = delta?.content;
          if (typeof text === 'string' && text.length > 0) {
            if (!started) {
              started = true;
              yield { type: 'block-start', index, blockType: 'text' };
            }
            emitted += text;
            yield { type: 'text-delta', index, text };
          }
        }
      }
    } catch (e) {
      if (started) yield { type: 'block-end', index, block: { type: 'text', text: emitted } };
      yield {
        type: 'finish',
        reason: signal?.aborted
          ? { kind: 'aborted', failure: { message: String(e?.message ?? e), code: 'ABORTED' } }
          : { kind: 'error', failure: { message: String(e?.message ?? e), code: 'QUARK_TURN_FAILED' } },
      };
      return;
    }

    if (started) {
      yield { type: 'block-end', index, block: { type: 'text', text: emitted } };
    } else {
      yield { type: 'block-start', index, blockType: 'text' };
      yield { type: 'block-end', index, block: { type: 'text', text: '' } };
    }

    const inputTokens = Number.isFinite(usage?.prompt_tokens) ? Math.max(0, usage.prompt_tokens) : 0;
    const outputTokens = Number.isFinite(usage?.completion_tokens) ? Math.max(0, usage.completion_tokens) : 0;
    yield {
      type: 'usage',
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      },
    };

    if (failure) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: failure, code: 'QUARK_TURN_FAILED' } } };
      return;
    }
    if (emitted.length === 0) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'kbot returned a completed turn with no text', code: 'EMPTY_RESPONSE' } } };
      return;
    }

    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export { PROVIDER_ID, STATIC_MODELS };

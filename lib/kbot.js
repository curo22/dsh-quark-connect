/**
 * Kbot bridge: drives the Quark browser's own agent runtime through the
 * page-level JSON-RPC channel `chrome.quarkAiChatPrivate`.
 *
 * Why the page instead of HTTP: Kbot's chat path is not an HTTP API. Requests
 * travel over a native bridge (`sendToAgent`) and answers come back as
 * `onAgentMessage` notifications. The HTTP endpoints behind the same agent are
 * signature-gated (`wsg.sign`) and refuse replayed signatures, so reusing the
 * live page is both simpler and the only stable route.
 */

import { randomUUID } from 'node:crypto';

const DEFAULT_PROJECT_ID = '04053d8295486f3db824a8a19f78725d';
const EPOCH_ERR = 'RUNTIME_REPLACED';

/**
 * Installed into the page once. It keeps a rolling buffer of bridge messages
 * and exposes window.__dq (dsh quark) for structured calls.
 */
const PAGE_BOOTSTRAP = String.raw`
(() => {
  if (window.__dq?.version === 4) return window.__dq.version;
  const bridge = () => {
    const p = window.chrome?.quarkAiChatPrivate;
    if (!p?.sendToAgent || !p?.onAgentMessage) return null;
    return p;
  };
  const state = {
    version: 4,
    seq: 0,
    messages: [],
    listeners: new Set(),
    epoch: null,
    revision: 0,
    max: 4000,
    total: 0,
  };
  const remember = (msg) => {
    try {
      if (!msg || typeof msg !== 'object') return;
      state.messages.push(msg);
      state.total += 1;
      if (state.messages.length > state.max) state.messages.splice(0, state.messages.length - state.max);
      if (msg.method === 'agent/runtime-change') {
        const p = msg.params || {};
        if (p.state === 'ready' && typeof p.runtimeEpoch === 'string') {
          state.epoch = p.runtimeEpoch;
          state.revision = typeof p.revision === 'number' ? p.revision : state.revision;
        }
      }
      if (typeof msg.runtimeEpoch === 'string' && msg.runtimeEpoch) {
        state.epoch = msg.runtimeEpoch;
      }
      for (const fn of state.listeners) {
        try { fn(msg); } catch (e) {}
      }
    } catch (e) {}
  };
  const p0 = bridge();
  if (p0) {
    p0.onAgentMessage.addListener(remember);
  }
  const api = {
    version: 4,
    state,
    ready() { return !!bridge(); },
    bufferLen() { return state.messages.length; },
    mark() { return state.total; },
    since(n) {
      // The buffer evicts old messages, so a cursor counts from the start of
      // the log rather than from the buffer head.
      const first = state.total - state.messages.length;
      const from = Math.max(0, n - first);
      return state.messages.slice(from);
    },
    clear() { state.messages.length = 0; state.total = state.messages.length; },
    epoch() { return state.epoch; },
    send(method, params, epoch) {
      const p = bridge();
      if (!p) throw new Error('quark bridge unavailable');
      const id = (window.crypto?.randomUUID?.() ?? String(Date.now()) + '-' + (++state.seq));
      const msg = { id, method, params: params ?? {} };
      // A null from the host means "whatever the page last saw": only an explicit
      // epoch string overrides it. Everything except initialize and models.list
      // rejects a missing runtimeEpoch with RUNTIME_REPLACED.
      const wantEpoch = typeof epoch === 'string' && epoch ? epoch : state.epoch;
      if (typeof wantEpoch === 'string' && wantEpoch) msg.runtimeEpoch = wantEpoch;
      p.sendToAgent(msg);
      return id;
    },
    waitFor(id, timeoutMs) {
      const limit = timeoutMs || 15000;
      return new Promise((resolve) => {
        const t0 = Date.now();
        const tick = () => {
          for (const m of state.messages) {
            if (m && m.id === id && (m.result !== undefined || m.error !== undefined)) {
              resolve(m);
              return;
            }
          }
          if (Date.now() - t0 > limit) { resolve({ __timeout: true, id }); return; }
          setTimeout(tick, 120);
        };
        tick();
      });
    },
    async call(method, params, timeoutMs, epoch) {
      const id = api.send(method, params, epoch);
      return api.waitFor(id, timeoutMs);
    },
  };
  window.__dq = api;
  return api.version;
})()
`;

export class KbotBridge {
  constructor({ cdp, logger }) {
    this.cdp = cdp;
    this.logger = logger;
    this.projectId = DEFAULT_PROJECT_ID;
    this.threads = new Map(); // sessionKey -> threadId
    this.inflight = null;
    this.ready = false;
  }

  async ensurePage(port, timeoutMs = 10000) {
    // The port answers as soon as Chromium is up — well before the Kbot page has
    // booted. Navigation also wipes the injected script, so this has to be
    // re-run (and the reply verified) rather than trusted once.
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const v = await this.cdp.evaluate(PAGE_BOOTSTRAP, { timeoutMs: 12000 });
        if (v) {
          this.ready = true;
          return true;
        }
      } catch {
        /* page may not be loaded yet */
      }
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 700));
    }
  }

  /**
   * Re-inject the bootstrap and prove the page really has it.
   *
   * A freshly created Quark window commits its CDP target before the document
   * exists, so the first inject can land on a context that is then thrown away.
   * Reading `window.__dq.version` back is the only honest check.
   */
  async armPage(timeoutMs = 45000) {
    const deadline = Date.now() + timeoutMs;
    // `__dq.version` is a fixed constant, so reading it back proves nothing —
    // a pre-navigation context carries the old object too. Probe the function
    // the call actually needs instead.
    const probe = 'window.__dq && typeof window.__dq.call === "function" ? window.__dq.version : 0';
    for (;;) {
      try {
        await this.cdp.evaluate(PAGE_BOOTSTRAP, { timeoutMs: 12000 });
        const back = await this.cdp.evaluate(probe, { timeoutMs: 4000 });
        if (back === 4) return true;
      } catch {
        /* document still navigating */
      }
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 600));
    }
  }

  /** True once the page has handed out chrome.quarkAiChatPrivate. */
  async bridgePresent() {
    try {
      const v = await this.cdp.evaluate(
        'Boolean(window.chrome && window.chrome.quarkAiChatPrivate && window.chrome.quarkAiChatPrivate.sendToAgent)',
        { timeoutMs: 4000 },
      );
      return v === true;
    } catch {
      return false;
    }
  }

  async initialize() {
    if (!(await this.armPage())) {
      throw new Error('could not keep the bridge script alive on the Kbot page (document likely still navigating)');
    }
    // The bootstrap can land on a page whose bridge object appears a moment
    // later; sending before that throws inside the page.
    const deadline = Date.now() + 45000;
    while (!(await this.bridgePresent())) {
      if (Date.now() > deadline) {
        throw new Error('kbot page never exposed chrome.quarkAiChatPrivate');
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const reply = await this.call('initialize', {}, 12000);
    if (reply?.__timeout) throw new Error('kbot initialize timed out');
    if (reply?.error) throw new Error(`kbot initialize failed: ${reply.error.message ?? reply.error.code}`);
    const epoch = reply?.runtimeEpoch ?? reply?.result?.runtime?.runtimeEpoch ?? null;
    if (typeof epoch === 'string' && epoch) {
      await this.cdp.evaluate(`window.__dq.state.epoch = ${JSON.stringify(epoch)}; true`);
    }
    this.ready = true;
    return { epoch, capabilities: reply?.result?.capabilities ?? null, protocolVersion: reply?.result?.protocolVersion };
  }

  async call(method, params, timeoutMs = 20000, epoch) {
    // An SPA navigation can wipe the injected script between two calls, and the
    // resulting error ("Cannot read properties of undefined (reading 'call')")
    // says nothing about the real cause. Re-arm once and retry.
    try {
      return await this.cdp.evaluate(this.#callExpr(method, params, timeoutMs, epoch), { timeoutMs: timeoutMs + 4000 });
    } catch (e) {
      if (!/reading 'call'|__dq is not defined|Cannot read properties of undefined/.test(String(e?.message ?? ''))) throw e;
      if (!(await this.armPage(15000))) throw e;
      return this.cdp.evaluate(this.#callExpr(method, params, timeoutMs, epoch), { timeoutMs: timeoutMs + 4000 });
    }
  }

  #callExpr(method, params, timeoutMs, epoch) {
    return `window.__dq.call(${JSON.stringify(method)}, ${JSON.stringify(params ?? {})}, ${Number(timeoutMs)}, ${JSON.stringify(epoch ?? null)})`;
  }

  async models() {
    const reply = await this.call('models.list', {}, 10000, null);
    if (reply?.error) throw new Error(`models.list failed: ${reply.error.message ?? reply.error.code}`);
    return reply?.result?.models ?? [];
  }

  async ensureThread(sessionKey) {
    const cached = this.threads.get(sessionKey);
    if (cached) return cached;
    let reply = await this.call('thread.create', { projectId: this.projectId, sessionType: 'default' }, 15000);
    if (reply?.error?.code === -32043 || reply?.error?.data?.code === EPOCH_ERR) {
      await this.initialize();
      reply = await this.call('thread.create', { projectId: this.projectId, sessionType: 'default' }, 15000);
    }
    const threadId = reply?.result?.threadId ?? reply?.result?.thread?.id;
    if (!threadId) {
      throw new Error(`thread.create returned no threadId: ${JSON.stringify(reply).slice(0, 400)}`);
    }
    this.threads.set(sessionKey, threadId);
    return threadId;
  }

  /**
   * Send one user turn and stream assistant text out of `session/update`.
   * Yields incremental text chunks; returns usage on the way out.
   */
  async *submit({ sessionKey, text, model, thinking = false, signal }) {
    if (this.cdp.closed) {
      const err = new Error('CDP socket is not open: the Quark window is gone, re-attach required');
      err.bridgeDown = true;
      throw err;
    }
    const threadId = await this.ensureThread(sessionKey);
    const before = await this.cdp.evaluate('window.__dq.mark()', { timeoutMs: 8000 });
    const now = new Date().toISOString();
    const params = {
      threadId,
      projectId: this.projectId,
      sessionType: 'default',
      input: {
        kind: 'user_input',
        inputId: randomUUID(),
        revision: 0,
        createdAt: now,
        updatedAt: now,
        content: [{ type: 'text', text }],
      },
      execution: {
        model,
        operationPermissionMode: 'auto-approval',
        sandboxAccessMode: 'configured-grants',
        thinking,
      },
      role: 'user',
      threadFrom: 'chat',
    };

    let accepted = await this.call('session.input.submit', params, 20000);
    if (accepted?.error?.code === -32043 || accepted?.error?.data?.code === EPOCH_ERR) {
      await this.initialize();
      this.threads.delete(sessionKey);
      const retryThread = await this.ensureThread(sessionKey);
      params.threadId = retryThread;
      accepted = await this.call('session.input.submit', params, 20000);
    }
    if (accepted?.error) {
      throw new Error(`session.input.submit rejected: ${accepted.error.message ?? accepted.error.code}`);
    }
    if (accepted?.__timeout) throw new Error('session.input.submit timed out');

    const cursor = Number(before) || 0;
    let seen = cursor;
    let emitted = '';
    let turnDone = false;
    const deadline = Date.now() + 10 * 60 * 1000;

    while (!turnDone) {
      if (signal?.aborted) {
        try {
          await this.call('session.cancel', { threadId, sessionType: 'default' }, 8000);
        } catch {
          /* best effort */
        }
        return;
      }
      if (Date.now() > deadline) throw new Error('kbot turn exceeded the 10 minute ceiling');
      // Quark closing or updating kills the DevTools socket. The turn is gone
      // with it, so fail now instead of polling a page that cannot answer.
      if (this.cdp.closed) {
        this.threads.delete(sessionKey);
        const err = new Error('CDP socket closed mid-turn: the Quark window went away');
        err.bridgeDown = true;
        throw err;
      }

      let batch;
      try {
        batch = await this.cdp.evaluate(`window.__dq.since(${seen})`, { timeoutMs: 12000 });
      } catch (e) {
        // Page navigated or renderer restarted: re-arm and stop this turn.
        this.threads.delete(sessionKey);
        throw new Error(`kbot page read failed: ${e.message}`);
      }
      const messages = Array.isArray(batch) ? batch : [];
      seen += messages.length;

      for (const msg of messages) {
        if (!msg) continue;
        if (msg.method === 'agent/runtime-change') {
          const st = msg.params?.state;
          if (st === 'invalidated') {
            this.threads.delete(sessionKey);
            throw new Error('Kbot agent runtime was replaced mid-turn; the thread must be recreated');
          }
          continue;
        }
        if (msg.method !== 'session/update') continue;
        const p = msg.params ?? {};
        if (p.threadId && p.threadId !== threadId) continue;
        const event = p.event ?? {};
        if (event.type === 'item-delta') {
          const d = event.delta ?? {};
          if (d.target === 'text' && typeof d.delta === 'string' && d.delta.length > 0) {
            emitted += d.delta;
            yield { type: 'text', text: d.delta };
          }
          continue;
        }
        if (event.type === 'usage-updated') {
          yield { type: 'usage', usage: event.usage ?? null };
          continue;
        }
        if (event.type === 'turn-terminal') {
          yield { type: 'terminal', status: event.status ?? 'completed', text: emitted };
          turnDone = true;
          break;
        }
        if (event.type === 'item-completed' && event.item?.kind === 'message' && event.item.role === 'assistant') {
          // Guard against a terminal event we never saw: the final item is authoritative.
          const full = typeof event.item.text === 'string' ? event.item.text : '';
          if (full.length > emitted.length) {
            const rest = full.slice(emitted.length);
            emitted = full;
            yield { type: 'text', text: rest };
          }
        }
      }

      if (!turnDone) await new Promise((r) => setTimeout(r, 220));
    }
  }
}

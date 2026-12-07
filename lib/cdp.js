/**
 * Minimal CDP (Chrome DevTools Protocol) client over WebSocket.
 *
 * We only need Runtime.evaluate + Target discovery, so this stays dependency
 * free: Node 22+ ships a global WebSocket.
 */

const DEFAULT_PORTS = [9333, 9222, 9223, 9229];

function withTimeout(promise, ms, label) {
  if (!(ms > 0)) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
    this.targetInfo = null;
  }

  static async tryPort(port, timeoutMs = 1200) {
    try {
      const res = await withTimeout(fetch(`http://127.0.0.1:${port}/json/list`), timeoutMs, 'cdp discover');
      if (!res.ok) return null;
      const list = await res.json();
      return Array.isArray(list) ? list : null;
    } catch {
      return null;
    }
  }

  /**
   * Find a debuggable Quark window that already has a Kbot page open.
   * Returns { port, target } or null.
   */
  static async discover({ ports = DEFAULT_PORTS, urlPattern = /kbot\.quark\.cn\/(work|quarkchat)/ } = {}) {
    for (const port of ports) {
      const list = await CdpClient.tryPort(port);
      if (!list) continue;
      const page = list.find((t) => t.type === 'page' && urlPattern.test(t.url ?? ''));
      if (page?.webSocketDebuggerUrl) return { port, list, target: page };
    }
    return null;
  }

  async connect() {
    if (this.ws) return this;
    const ws = new WebSocket(this.wsUrl, { maxPayload: 64 * 1024 * 1024 });
    this.ws = ws;
    await withTimeout(
      new Promise((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', (e) => reject(new Error(`CDP socket error: ${e?.message ?? 'unknown'}`)), { once: true });
      }),
      8000,
      'cdp connect',
    );
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
      // CDP events are ignored: we poll page state instead of subscribing.
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, { reject, timer }] of this.pending) {
        clearTimeout(timer);
        reject(new Error('CDP socket closed'));
      }
      this.pending.clear();
    });
    return this;
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (!this.ws || this.closed) return Promise.reject(new Error('CDP socket is not open'));
    const id = ++this.nextId;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(payload);
      } catch (e) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(e);
      }
    });
  }

  /**
   * Evaluate an expression in the page and return its JSON value.
   * `awaitPromise` is on so an async IIFE resolves before we return.
   */
  async evaluate(expression, { timeoutMs = 20000, awaitPromise = true } = {}) {
    const result = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise, returnByValue: true, timeout: timeoutMs },
      timeoutMs + 5000,
    );
    if (result?.exceptionDetails) {
      const d = result.exceptionDetails;
      const text = d.exception?.description ?? d.text ?? 'evaluation failed';
      const err = new Error(`page exception: ${String(text).slice(0, 600)}`);
      err.pageException = d;
      throw err;
    }
    return result?.result?.value;
  }

  async close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }
}

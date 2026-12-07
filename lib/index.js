/**
 * dsh-quark-connect — expose Quark's Kbot agent as an OpenAI-compatible service
 * and register it with the harness as an LLM provider.
 *
 * Layering:
 *   any HTTP client  ─┐
 *   harness llm seam ─┴→ QuarkShim (OpenAI /v1 on 127.0.0.1)
 *                      → KbotBridge (JSON-RPC over the page bridge)
 *                      → CdpClient  (DevTools protocol to the live Quark window)
 *
 * The shim listens on a real port, so `curl` and an IDE reach the same agent
 * the harness does. `autoLaunch` closes the gap when Quark is running without
 * the debugging flag: it cannot be converted in place, so the plugin restarts
 * it once with the port.
 */

export const name = 'dsh-quark-connect';
export const inject = ['llm'];

import { CdpClient } from './cdp.js';
import { KbotBridge } from './kbot.js';
import { QuarkAdapter, PROVIDER_ID, STATIC_MODELS } from './provider.js';
import { createQuarkShim } from './shim.js';
import { ensureQuark } from './quark-launch.js';

const DEFAULTS = Object.freeze({
  enabled: true,
  debugPort: 9333,
  extraPorts: [],
  systemPrompt: '',
  thinking: false,
  reconnectMs: 15000,
  autoLaunch: true,
  /** The Kbot page needs this long after the port answers before its bridge exists. */
  pageBootTimeoutMs: 60000,
  /** Loopback OpenAI-compatible service. */
  shimEnabled: true,
  shimPort: 9340,
  shimHost: '127.0.0.1',
  shimApiKey: 'auto',
});

let Config;
try {
  const { default: z } = await import('@deepseek-ai/schemastery');
  Config = z.object({
    enabled: z.boolean().default(DEFAULTS.enabled).description('启用夸克 Kbot provider'),
    debugPort: z.number().default(DEFAULTS.debugPort).description('夸克窗口的 CDP 调试端口'),
    extraPorts: z.array(z.number()).default([]).description('额外尝试的调试端口'),
    systemPrompt: z.string().default(DEFAULTS.systemPrompt).description('附加到每轮请求前的系统提示词'),
    thinking: z.boolean().default(DEFAULTS.thinking).description('请求 Kbot 输出思考过程'),
    reconnectMs: z.number().default(DEFAULTS.reconnectMs).description('页面失联后的重连间隔毫秒'),
    autoLaunch: z.boolean().default(DEFAULTS.autoLaunch).description('找不到调试端口时自动带着端口重启夸克'),
    shimEnabled: z.boolean().default(DEFAULTS.shimEnabled).description('同时开一个本机 OpenAI 兼容端口，供外部客户端调用'),
    shimPort: z.number().default(DEFAULTS.shimPort).description('OpenAI 兼容服务端口，被占用时自动向后找'),
    shimHost: z.string().default(DEFAULTS.shimHost).description('OpenAI 兼容服务绑定地址'),
    shimApiKey: z
      .string()
      .default(DEFAULTS.shimApiKey)
      .description("对外调用密钥；'auto' 每次启动生成并打印在日志里，'' 关闭鉴权"),
  });
} catch {
  Config = undefined;
}

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const ports = [Number(input.debugPort ?? DEFAULTS.debugPort)]
    .concat(Array.isArray(input.extraPorts) ? input.extraPorts.map(Number) : [])
    .filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
  return {
    enabled: input.enabled ?? DEFAULTS.enabled,
    ports: [...new Set(ports)],
    systemPrompt: typeof input.systemPrompt === 'string' ? input.systemPrompt : DEFAULTS.systemPrompt,
    thinking: input.thinking ?? DEFAULTS.thinking,
    reconnectMs: Number.isFinite(input.reconnectMs) && input.reconnectMs > 0 ? Number(input.reconnectMs) : DEFAULTS.reconnectMs,
    autoLaunch: input.autoLaunch ?? DEFAULTS.autoLaunch,
    shimEnabled: input.shimEnabled ?? DEFAULTS.shimEnabled,
    shimPort: Number.isInteger(Number(input.shimPort)) && Number(input.shimPort) > 0 ? Number(input.shimPort) : DEFAULTS.shimPort,
    shimHost: typeof input.shimHost === 'string' && input.shimHost ? input.shimHost : DEFAULTS.shimHost,
    shimApiKey: typeof input.shimApiKey === 'string' ? input.shimApiKey : DEFAULTS.shimApiKey,
  };
}

/** One live CDP connection plus the bridge bound to it, re-armed on demand. */
class Connection {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.cdp = null;
    this.bridge = null;
    this.connecting = null;
    this.lastAttempt = 0;
    this.lastError = null;
    /** A relaunch closes the user's Quark window; never do that twice in a row. */
    this.lastLaunch = 0;
  }

  get ready() {
    return Boolean(this.bridge && this.cdp && !this.cdp.closed);
  }

  /**
   * Drop a connection whose socket died.
   *
   * Quark being closed or updated takes the DevTools WebSocket with it, and the
   * socket never reopens: the bridge object that wraps it stays non-null and
   * throws `CDP socket is not open` on every call. Callers that only test the
   * field for null therefore keep handing out a dead bridge forever, so the
   * stale pair is cleared here and the next caller re-attaches.
   */
  #dropStale() {
    if (!this.bridge && !this.cdp) return false;
    if (this.ready) return false;
    const cdp = this.cdp;
    this.cdp = null;
    this.bridge = null;
    if (cdp && !cdp.closed) void cdp.close();
    return true;
  }

  async #attach(retryMs) {
    const found = await CdpClient.discover({ ports: this.config.ports });
    if (!found) return null;
    const cdp = await new CdpClient(found.target.webSocketDebuggerUrl).connect();
    try {
      const bridge = new KbotBridge({ cdp, logger: this.logger });
      // The port answers as soon as Chromium is up, but the Kbot page still has
      // to load and hand out chrome.quarkAiChatPrivate. Right after a relaunch
      // that gap is seconds wide, so this wait must outlast a cold boot.
      const ok = await bridge.ensurePage(found.port, retryMs);
      if (!ok) {
        throw new Error(`the Kbot page did not expose chrome.quarkAiChatPrivate within ${retryMs}ms`);
      }
      const info = await bridge.initialize();
      this.logger?.info?.(
        `quark: attached to ${found.target.url} (port ${found.port}, protocol v${info.protocolVersion ?? '?'}, epoch ${info.epoch ?? '?'})`,
      );
      this.cdp = cdp;
      this.bridge = bridge;
      this.lastError = null;
      return bridge;
    } catch (e) {
      await cdp.close();
      throw e;
    }
  }

  async #connect() {
    let bridge = await this.#attach(12000);
    if (bridge) return bridge;

    if (this.config.autoLaunch) {
      const port = this.config.ports[0];
      // Closing Quark destroys the user's window and tabs, so this is allowed
      // once per cooldown even if every turn in between fails. Without it a
      // page that never boots turns each failed turn into another kill.
      const cooldownMs = 60_000;
      const sinceLaunch = Date.now() - this.lastLaunch;
      if (this.lastLaunch && sinceLaunch < cooldownMs) {
        throw new Error(
          `no DevTools endpoint on ${port}; Quark was already restarted ${Math.round(sinceLaunch / 1000)}s ago, ` +
            `waiting ${Math.ceil((cooldownMs - sinceLaunch) / 1000)}s before trying again`,
        );
      }
      this.lastLaunch = Date.now();
      this.logger?.info?.(`quark: no DevTools endpoint on ${port}, asking Quark to restart with it`);
      const result = await ensureQuark({ port, logger: this.logger, allowRestart: true });
      if (result.launched || result.killed || result.reason === 'already listening') {
        bridge = await this.#attach(DEFAULTS.pageBootTimeoutMs);
        if (bridge) return bridge;
        throw new Error(
          `Quark is up on ${port} but its Kbot page never exposed the agent bridge; ` +
            `open https://kbot.quark.cn/work in that window once and retry`,
        );
      }
      throw new Error(`autoLaunch could not bring Quark up: ${result.reason}`);
    }

    throw new Error(
      `no Quark window with a Kbot page is reachable on ${this.config.ports.join(', ')} (autoLaunch is off)`,
    );
  }

  async bridgeOrDefault({ force = false } = {}) {
    this.#dropStale();
    if (this.ready) return this.bridge;
    if (this.connecting) return this.connecting;
    if (!force && Date.now() - this.lastAttempt < 1000) return null;
    this.lastAttempt = Date.now();
    this.connecting = this.#connect()
      .catch((e) => {
        this.lastError = e;
        this.logger?.warn?.(`quark: ${e.message}`);
        return null;
      })
      .finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }

  async close() {
    this.bridge = null;
    const cdp = this.cdp;
    this.cdp = null;
    await cdp?.close();
  }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  if (!config.enabled) {
    ctx.logger?.info?.('quark: provider disabled by configuration');
    return;
  }

  const connection = new Connection(config, ctx.logger);

  // Hold the adapter back until the first attach attempt resolves, so the very
  // first turn does not race a connection that is still being armed.
  let announce;
  const armed = new Promise((resolve) => {
    announce = resolve;
  });

  // The shim is the transport now: the adapter is just another HTTP client of
  // it, exactly like curl would be. It owns its own attach-and-retry logic.
  const shim = config.shimEnabled
    ? createQuarkShim({
        bridge: () => connection.ready
          ? connection.bridge
          : connection.bridgeOrDefault({ force: true }),
        logger: ctx.logger,
        port: config.shimPort,
        host: config.shimHost,
        apiKey: config.shimApiKey,
        systemPrompt: config.systemPrompt,
        thinking: config.thinking,
      })
    : null;

  if (shim) {
    void shim.ready
      .then((port) => {
        const key = shim.token();
        ctx.logger?.info?.(
          `quark: OpenAI-compatible endpoint on http://${config.shimHost}:${port}/v1 ` +
            `(key: ${key || 'none'}; probe with GET /healthz)`,
        );
      })
      .catch((e) => {
        ctx.logger?.warn?.(`quark: the OpenAI-compatible endpoint did not start: ${e.message}`);
      });
  }

  const adapter = new QuarkAdapter({
    shim: shim ?? {
      token: () => '',
      baseUrl: () => {
        throw new Error('the quark shim is disabled (shimEnabled: false)');
      },
    },
    logger: ctx.logger,
    systemPrompt: config.systemPrompt,
    thinking: config.thinking,
  });

  const release = ctx.llm.registerAdapter([PROVIDER_ID], adapter);
  ctx.logger?.info?.(`quark: provider "${PROVIDER_ID}" registered with ${STATIC_MODELS.length} models`);

  // Attach in the background; a missing window is a warning, not a startup
  // failure. `armed` releases on the first attempt either way.
  void connection
    .bridgeOrDefault({ force: true })
    .catch(() => null)
    .finally(() => announce());

  ctx.effect(
    () => () => {
      release();
      void shim?.close();
      void connection.close();
    },
    'dsh-quark-connect: kbot provider',
  );
}

export { PROVIDER_ID };

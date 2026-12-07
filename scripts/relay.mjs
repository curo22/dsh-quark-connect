#!/usr/bin/env node
/**
 * Standalone launcher for the Quark Kbot relay.
 *
 * Runs the same loopback OpenAI-compatible service the plugin runs, without a
 * harness around it — so `curl`, an IDE, or any OpenAI SDK can talk to Kbot:
 *
 *   node scripts/relay.mjs --port 9340
 *   curl http://127.0.0.1:9340/v1/models -H "Authorization: Bearer <key>"
 *
 * Inside DSH the plugin starts this same server itself; this entry point is for
 * everything that is not the plugin.
 */

import { CdpClient } from '../lib/cdp.js';
import { KbotBridge } from '../lib/kbot.js';
import { createQuarkShim } from '../lib/shim.js';
import { ensureQuark } from '../lib/quark-launch.js';

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const next = process.argv[at + 1];
  return next && !next.startsWith('--') ? next : true;
}

const shimPort = Number(arg('port', process.env.SHIM_PORT ?? 9340));
const cdpPort = Number(arg('cdp-port', process.env.CDP_PORT ?? 9333));
const host = String(arg('host', process.env.SHIM_HOST ?? '127.0.0.1'));
const apiKey = String(arg('key', process.env.SHIM_KEY ?? '') || '');
const systemPrompt = String(arg('system', process.env.QUARK_SYSTEM_PROMPT ?? '') || '');
const thinking = arg('thinking', false) === true;
const noLaunch = arg('no-launch', false) === true;

const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

async function attach() {
  let found = await CdpClient.discover({ ports: [cdpPort] });
  if (!found && !noLaunch) {
    log(`no DevTools endpoint on ${cdpPort}; asking Quark to restart with it`);
    const result = await ensureQuark({ port: cdpPort, logger: console });
    log('launch ->', JSON.stringify(result));
    found = await CdpClient.discover({ ports: [cdpPort] });
  }
  if (!found) throw new Error(`no Quark window with a Kbot page on port ${cdpPort}`);
  const cdp = await new CdpClient(found.target.webSocketDebuggerUrl).connect();
  const bridge = new KbotBridge({ cdp, logger: console });
  const ok = await bridge.ensurePage(found.port, 60000);
  if (!ok) throw new Error('the Kbot page never exposed chrome.quarkAiChatPrivate');
  const info = await bridge.initialize();
  log(`bridge ready: ${found.target.url} (epoch ${info.epoch ?? '?'}, protocol v${info.protocolVersion ?? '?'})`);
  return { cdp, bridge };
}

const { cdp, bridge } = await attach();

const shim = createQuarkShim({
  bridge,
  logger: console,
  port: shimPort,
  host,
  apiKey,
  systemPrompt,
  thinking,
});
const port = await shim.ready;
const key = shim.token();

log(`relay listening: http://${host}:${port}/v1`);
log(`key: ${key || '(auth off)'}`);
log('');
log('  GET  /healthz');
log('  GET  /v1/models');
log('  GET  /v1/quark/status');
log('  POST /v1/chat/completions');
log('');
log(`curl ${shim.baseUrl()}/v1/models -H "Authorization: Bearer ${key || 'x'}"`);

let closing = false;
const shutdown = async (signal) => {
  if (closing) return;
  closing = true;
  log(`${signal}: closing`);
  await shim.close().catch(() => {});
  await cdp.close().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

/**
 * Standalone smoke test: run the shim exactly as the plugin does, then hit it
 * with plain HTTP the way any external client would.
 *
 *   node scripts/shim-smoke.mjs            # start and hold the port
 *   node scripts/shim-smoke.mjs --once     # start, self-test, exit
 */

import { CdpClient } from '../lib/cdp.js';
import { KbotBridge } from '../lib/kbot.js';
import { createQuarkShim } from '../lib/shim.js';
import { ensureQuark } from '../lib/quark-launch.js';

const PORT = Number(process.env.SHIM_PORT ?? 9340);
const CDP_PORT = Number(process.env.CDP_PORT ?? 9333);
const once = process.argv.includes('--once');

const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

async function attach() {
  await ensureQuark({ port: CDP_PORT });
  const found = await CdpClient.discover({ ports: [CDP_PORT] });
  if (!found) throw new Error(`no CDP target on ${CDP_PORT}`);
  const cdp = await new CdpClient(found.target.webSocketDebuggerUrl).connect();
  const bridge = new KbotBridge({ cdp, logger: console });
  const ok = await bridge.ensurePage(found.port, 45000);
  if (!ok) throw new Error('the Kbot page never exposed chrome.quarkAiChatPrivate');
  const info = await bridge.initialize();
  log(`bridge ready: epoch ${info.epoch ?? '?'} protocol v${info.protocolVersion ?? '?'}`);
  return { cdp, bridge };
}

const { cdp, bridge } = await attach();

const shim = createQuarkShim({
  bridge,
  logger: console,
  port: PORT,
  host: '127.0.0.1',
  apiKey: process.env.SHIM_KEY ?? 'smoke-key',
});
const port = await shim.ready;
log(`shim listening on ${shim.baseUrl()} (key: ${shim.token()})`);

if (!once) {
  log('holding. external clients may now call it. ctrl+c to stop.');
  process.on('SIGINT', async () => {
    await shim.close();
    await cdp.close();
    process.exit(0);
  });
} else {
  const headers = { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' };

  const health = await (await fetch(`${shim.baseUrl()}/healthz`)).json();
  log('healthz ->', JSON.stringify(health));

  const models = await (await fetch(`${shim.baseUrl()}/v1/models`, { headers })).json();
  log(`models -> ${models.data.length}: ${models.data.map((m) => m.id).join(', ')}`);

  const status = await (await fetch(`${shim.baseUrl()}/v1/quark/status`, { headers })).json();
  log('status ->', JSON.stringify(status));

  const unauth = await fetch(`${shim.baseUrl()}/v1/models`);
  log(`no-key probe -> ${unauth.status} (401 expected)`);

  await shim.close();
  await cdp.close();
  process.exit(0);
}

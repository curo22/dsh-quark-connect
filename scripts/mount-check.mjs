/**
 * Mount the plugin the way the harness does, against a stub context.
 *
 * Confirms the three things a restart would otherwise be needed to discover:
 * the adapter registers under the right provider id, the loopback shim really
 * listens, and the adapter can list models through it.
 *
 *   node scripts\mount-check.mjs [--port 9345]
 */

const at = process.argv.indexOf('--port');
const port = at === -1 ? 9345 : Number(process.argv[at + 1]);

const logs = [];
const logger = {
  info: (...a) => logs.push(['info', a.join(' ')]),
  warn: (...a) => logs.push(['warn', a.join(' ')]),
  error: (...a) => logs.push(['error', a.join(' ')]),
  debug: () => {},
  child: () => logger,
};

const mod = await import('../lib/index.js');

const registered = [];
const effects = [];
const ctx = {
  logger,
  llm: {
    registerAdapter(ids, adapter) {
      registered.push({ ids, adapter });
      return () => registered.splice(0, registered.length);
    },
  },
  effect(fn) {
    const dispose = fn();
    effects.push(dispose);
    return () => {
      if (typeof dispose === 'function') void dispose();
    };
  },
  inject: () => {},
  on: () => {},
  emit: () => {},
};

console.log('plugin name:', mod.name);
console.log('plugin inject:', JSON.stringify(mod.inject));

mod.apply(ctx, {
  enabled: true,
  debugPort: 9333,
  shimEnabled: true,
  shimPort: port,
  shimHost: '127.0.0.1',
  shimApiKey: 'auto',
  autoLaunch: true,
});

console.log('registered providers:', JSON.stringify(registered.map((r) => r.ids)));

const adapter = registered[0]?.adapter;
if (!adapter) {
  console.error('FAIL: no adapter registered');
  process.exit(1);
}

console.log('providerInfo:', JSON.stringify(adapter.providerInfo?.() ?? null));

// The adapter talks to the shim over HTTP, so give the shim a beat to listen
// and the background attach a beat to settle.
await new Promise((r) => setTimeout(r, 4000));

const models = await adapter.listModels();
console.log('listModels:', models.length);
console.log('first three:', JSON.stringify(models.slice(0, 3).map((m) => m.id)));

const resolved = await adapter.resolveModel(undefined, 'deepseek-v4.1-flash');
console.log('resolveModel:', JSON.stringify(resolved && { id: resolved.id, name: resolved.name }));

console.log('--- plugin log ---');
for (const [level, line] of logs) console.log(`${level}: ${line}`);

// Decide before disposing: the release closure empties `registered`.
const ok = models.length === 8 && registered.length === 1 && resolved?.id === 'deepseek-v4.1-flash';

for (const dispose of effects) if (typeof dispose === 'function') dispose();
await new Promise((r) => setTimeout(r, 600));

console.log(ok ? 'MOUNT OK' : 'MOUNT FAILED');
process.exit(ok ? 0 : 1);

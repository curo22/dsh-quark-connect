#!/usr/bin/env node
/**
 * Start Quark with the CDP port this plugin needs, reusing the signed-in profile.
 *
 * Kept as a standalone entry point because you sometimes want Quark up before
 * DSH is listening. The plugin does the same thing on demand (config.autoLaunch),
 * so in normal use you never have to run this by hand.
 */

const PORT = Number(process.argv[2] ?? 9333);

const { ensureQuark } = await import('../lib/quark-launch.js');

const logger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
};

const result = await ensureQuark({ port: PORT, logger });
console.log(`result: ${JSON.stringify(result)}`);

if (result.launched || result.reason === 'already listening') {
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) {
        const info = await res.json();
        console.log(`CDP ready: ${info.Browser ?? 'unknown browser'}`);
        process.exit(0);
      }
    } catch {
      /* still booting */
    }
    if (Date.now() > deadline) {
      console.error(`CDP did not answer on ${PORT} within 20s.`);
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

console.error(`Quark is not exposing port ${PORT}: ${result.reason}`);
process.exit(1);

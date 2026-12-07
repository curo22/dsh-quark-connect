/**
 * Add the shim keys to the llm-quark row of a cordis profile patch.
 *
 * The target file mixes UTF-8 and non-UTF-8 bytes from earlier hand edits, so
 * it is read and written as raw bytes: no decoding, no re-encoding, no BOM.
 * Idempotent — a row that already carries shimEnabled is left alone.
 */

import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';

const target = process.argv[2];
if (!target) {
  console.error('usage: node patch-profile-shim.mjs <cordis.patch.yml>');
  process.exit(2);
}

const before = readFileSync(target);
copyFileSync(target, `${target}.bak-shim`);
console.log(`backup: ${target}.bak-shim (${before.length} bytes)`);

const text = before.toString('latin1');

const anchor = '- id: llm-quark\n';
const start = text.indexOf(anchor);
if (start === -1) {
  console.error('no llm-quark row found');
  process.exit(1);
}
if (text.slice(start, start + 400).includes('shimEnabled')) {
  console.log('llm-quark already carries shim keys; nothing to do');
  process.exit(0);
}

// The row's config block ends at the next top-level "- " line.
const nextRow = text.indexOf('\n- ', start + anchor.length);
const end = nextRow === -1 ? text.length : nextRow;
const row = text.slice(start, end);

const addition = [
  '    shimEnabled: true',
  '    shimPort: 9340',
  '    shimHost: 127.0.0.1',
  "    shimApiKey: ''",
  '',
].join('\n');

if (!/^\s{4}autoLaunch:/m.test(row)) {
  console.error('llm-quark row has no autoLaunch anchor to append after');
  process.exit(1);
}

const patchedRow = row.replace(/^(\s{4}autoLaunch:[^\n]*\n)/m, `$1${addition}`);
const next = text.slice(0, start) + patchedRow + text.slice(end);

writeFileSync(target, Buffer.from(next, 'latin1'));
const after = readFileSync(target);
console.log(`written: ${before.length} -> ${after.length} bytes`);
console.log(`first bytes: ${[...after.subarray(0, 3)].join(',')}`);
console.log('--- llm-quark row now ---');
const check = after.toString('latin1');
const s2 = check.indexOf(anchor);
const e2 = check.indexOf('\n- ', s2 + anchor.length);
console.log(check.slice(s2, e2 === -1 ? check.length : e2));

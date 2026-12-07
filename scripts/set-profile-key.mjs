/**
 * Set one scalar key inside the llm-quark row of a cordis profile patch.
 *
 * Byte-level again (latin1 in, latin1 out): this file carries historical
 * non-UTF-8 bytes and any decode/re-encode round trip corrupts it.
 *
 *   node scripts\set-profile-key.mjs <cordis.patch.yml> shimApiKey auto
 */

import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';

const [target, key, rawValue] = process.argv.slice(2);
if (!target || !key || rawValue === undefined) {
  console.error('usage: node set-profile-key.mjs <cordis.patch.yml> <key> <value>');
  process.exit(2);
}

const before = readFileSync(target);
const text = before.toString('latin1');

const anchor = '- id: llm-quark\n';
const start = text.indexOf(anchor);
if (start === -1) {
  console.error('no llm-quark row');
  process.exit(1);
}
const nextRow = text.indexOf('\n- ', start + anchor.length);
const end = nextRow === -1 ? text.length : nextRow;
const row = text.slice(start, end);

const line = `    ${key}: ${rawValue}`;
const pattern = new RegExp(`^\\s{4}${key}:.*$`, 'm');

let patched;
if (pattern.test(row)) {
  patched = row.replace(pattern, line);
} else if (/^\s{4}autoLaunch:/m.test(row)) {
  patched = row.replace(/^(\s{4}autoLaunch:[^\n]*\n)/m, `$1${line}\n`);
} else {
  console.error(`row has no ${key} and no autoLaunch anchor`);
  process.exit(1);
}

if (patched === row) {
  console.log(`${key} already ${rawValue}; nothing to do`);
  process.exit(0);
}

copyFileSync(target, `${target}.bak-setkey`);
writeFileSync(target, Buffer.from(text.slice(0, start) + patched + text.slice(end), 'latin1'));

const after = readFileSync(target);
console.log(`written ${before.length} -> ${after.length} bytes (backup ${target}.bak-setkey)`);
const check = after.toString('latin1');
const s2 = check.indexOf(anchor);
const e2 = check.indexOf('\n- ', s2 + anchor.length);
console.log(check.slice(s2, e2 === -1 ? check.length : e2));

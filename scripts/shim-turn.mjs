/**
 * One real turn through the loopback shim, as a plain external HTTP client.
 * Minimal prompt on purpose: every call costs the user's Kbot quota.
 */

import { execFileSync } from 'node:child_process';

const base = process.env.SHIM_BASE ?? 'http://127.0.0.1:9340';
const key = process.env.SHIM_KEY ?? 'smoke-key';
const model = process.env.SHIM_MODEL ?? 'deepseek-v4.1-flash';
const text = process.argv[2] ?? '只回复一个字：好';

const res = await fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    model,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: '你是简洁助手，只回应用户要求的最少内容。' },
      { role: 'user', content: text },
    ],
  }),
});

console.log('status', res.status, res.headers.get('content-type'));
if (!res.ok) {
  console.log(await res.text());
  process.exit(1);
}

const decoder = new TextDecoder();
let buffer = '';
let answer = '';
let usage = null;
let deltas = 0;

for await (const chunk of res.body) {
  buffer += decoder.decode(chunk, { stream: true });
  let cut;
  while ((cut = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, cut).trim();
    buffer = buffer.slice(cut + 1);
    if (!line || !line.startsWith('data:')) continue;
    const body = line.slice(5).trim();
    if (body === '[DONE]') continue;
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      continue;
    }
    if (payload.usage) usage = payload.usage;
    const piece = payload.choices?.[0]?.delta?.content;
    if (typeof piece === 'string' && piece) {
      deltas += 1;
      answer += piece;
    }
  }
}

console.log('deltas', deltas);
console.log('answer', JSON.stringify(answer));
console.log('usage', JSON.stringify(usage));

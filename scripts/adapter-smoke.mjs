/**
 * Exercise QuarkAdapter against a live shim, which is the exact path the
 * harness takes: harness history -> adapter -> shim -> Kbot.
 */

const base = process.env.SHIM_BASE ?? 'http://127.0.0.1:9340';
const key = process.env.SHIM_KEY ?? 'smoke-key';

const { QuarkAdapter } = await import('../lib/provider.js');

const shim = {
  baseUrl: () => base,
  token: () => key,
};

const adapter = new QuarkAdapter({ shim, logger: console, thinking: false });

const models = await adapter.listModels('quark');
console.log('listModels', models.length, models.map((m) => m.id).join(', '));

const resolved = await adapter.resolveModel('quark', 'deepseek-v4.1-flash');
console.log('resolveModel', JSON.stringify(resolved));

const prepared = await adapter.prepareCall('quark', 'deepseek-v4.1-flash');
console.log('prepareCall model', prepared.model.id);

const messages = [
  { role: 'system', content: '你是简洁助手。' },
  { role: 'user', content: [{ type: 'text', text: '只回复一个字：行' }] },
];

let text = '';
let blockStart = 0;
let blockEnd = 0;
let finish = null;
let usage = null;

for await (const event of prepared.stream({ model: 'deepseek-v4.1-flash', messages })) {
  if (event.type === 'text-delta') text += event.text;
  else if (event.type === 'block-start') blockStart += 1;
  else if (event.type === 'block-end') blockEnd += 1;
  else if (event.type === 'finish') finish = event;
  else if (event.type === 'usage') usage = event.usage;
}

console.log('blocks', blockStart, blockEnd);
console.log('text', JSON.stringify(text));
console.log('finish', JSON.stringify(finish));
console.log('usage', JSON.stringify(usage));

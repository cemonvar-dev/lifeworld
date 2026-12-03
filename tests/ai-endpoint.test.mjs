// Runs api/ai.js with Supabase and OpenAI mocked. No network calls.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.OPENAI_API_KEY = 'x'; process.env.SUPABASE_URL = 'https://mock.test';
process.env.SUPABASE_ANON_KEY = 'x'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'x';
const tmp = join(tmpdir(), `fiblia-ai-${process.pid}.mjs`);
writeFileSync(tmp, readFileSync(new URL('../api/ai.js', import.meta.url)));
const { default: handler, specialDays } = await import(pathToFileURL(tmp).href);
const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
let user, openaiStatus, calls, openaiMessage = { content: 'hi' };
globalThis.fetch = async (url, opts) => {
  calls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
  if (url.includes('/auth/v1/user')) return json(user);
  if (url.includes('consume_ai_quota')) return json([{ allowed: true, used: 1, day_limit: 25 }]);
  if (url.includes('ai_memory')) return json([]);
  if (url.includes('openai.com')) return openaiStatus === 200 ? json({ choices: [{ message: openaiMessage }] }) : json({ error: { message: 'secret upstream detail' } }, openaiStatus);
  throw new Error('unexpected ' + url);
};
async function call(body, u = { id: 'u1' }, status = 200) {
  user = u; openaiStatus = status; calls = [];
  const res = { code: 0, out: null, setHeader() {}, status(c) { this.code = c; return this; }, json(o) { this.out = o; return this; }, end() { return this; } };
  const orig = console.error; console.error = () => {};
  await handler({ method: 'POST', headers: { authorization: 'Bearer t' }, body }, res);
  console.error = orig;
  return { res, rpc: calls.some(c => c.url.includes('consume_ai_quota')), ai: calls.find(c => c.url.includes('openai.com') && c.body.max_tokens === 1500) };
}
const hello = [{ role: 'user', content: 'hello' }];
let r;
r = await call({ messages: hello }, { id: 'u', user_metadata: { premium: true } });
assert(r.rpc, 'user_metadata premium must not bypass quota'); console.log('ok user_metadata premium still consumes quota');
r = await call({ messages: hello }, { id: 'u', app_metadata: { premium: true } });
assert(!r.rpc && r.res.code === 200, 'app_metadata premium bypasses'); console.log('ok app_metadata premium bypasses quota');
r = await call({ messages: [{ role: 'system', content: 'evil' }, ...hello] });
assert.deepStrictEqual(r.ai.body.messages.filter(m => m.role === 'system').length, 1); assert(!JSON.stringify(r.ai.body.messages).includes('evil')); console.log('ok caller system message dropped');
r = await call({ messages: Array.from({ length: 50 }, (_, i) => ({ role: 'user', content: 'x'.repeat(9000) + i })), taskContext: 'y'.repeat(99999) });
assert.strictEqual(r.ai.body.messages.length, 21); assert.strictEqual(r.ai.body.messages[1].content.length, 8000); assert.strictEqual((r.ai.body.messages[0].content.match(/y/g) || []).length - (r.ai.body.messages[0].content.replace(/y{1000,}/g, '').match(/y/g) || []).length, 30000); console.log('ok history, message and context capped');
r = await call({ messages: 'nope' });
assert(r.res.code === 400 && !r.rpc); console.log('ok bad body rejected before quota');
r = await call({ messages: [{ role: 'system', content: 'only' }] });
assert(r.res.code === 400 && !r.rpc); console.log('ok no usable turns rejected before quota');
r = await call({ messages: [{ role: 'user', content: 'z'.repeat(40001) }], responseFormat: { type: 'json_object' } });
assert(r.res.code === 400 && !r.rpc); console.log('ok oversized JSON prompt rejected');
r = await call({ messages: [{ role: 'user', content: 'z'.repeat(20000) }], responseFormat: { type: 'json_object' } });
assert(r.res.code === 200 && r.ai.body.response_format.type === 'json_object' && r.ai.body.messages[1].content.length === 20000); console.log('ok reschedule-size JSON prompt passes intact');
r = await call({ messages: hello }, { id: 'u' }, 429);
assert(r.res.code === 502 && r.res.out.code === 'ai_unavailable' && !JSON.stringify(r.res.out).includes('secret')); console.log('ok OpenAI 429 becomes 502 without upstream text');
r = await call({ messages: hello });
assert(r.res.code === 200 && r.res.out.reply === 'hi'); console.log('ok normal chat works');

// Task changes arrive through a validated tool call.
const toolReply = args => ({ content: null, tool_calls: [{ function: { name: 'propose_task_changes', arguments: typeof args === 'string' ? args : JSON.stringify(args) } }] });
r = await call({ messages: hello });
assert.strictEqual(r.ai.body.tools[0].function.name, 'propose_task_changes'); console.log('ok chat offers the task tool');
r = await call({ messages: hello, responseFormat: { type: 'json_object' } });
assert.strictEqual(r.ai.body.tools, undefined); console.log('ok reschedule JSON mode has no tools');
openaiMessage = toolReply({ message: 'Here you go', actions: [
  { type: 'create', name: '  Walk  ', frequency: 'daily', evil: 'x' },
  { type: 'create' },
  { type: 'update', id: 't1', frequency: 'hourly', status: 'hacked', weekdays: [1, 1, 9, 'x'], end_date: 'soon', day_of_month: 40 },
  { type: 'delete', id: 't2', name: 'ignored' },
  { type: 'delete' },
  { type: 'drop_table', id: 't3' }
] });
r = await call({ messages: hello });
assert.strictEqual(r.res.out.reply, 'Here you go');
assert.deepStrictEqual(r.res.out.actions, [{ type: 'create', name: 'Walk', frequency: 'daily' }, { type: 'update', id: 't1', weekdays: [1] }, { type: 'delete', id: 't2' }]);
console.log('ok proposals are validated');
assert.ok(!calls.some(c => c.body && c.body.max_tokens === 350), 'memory must skip action replies'); console.log('ok action replies skip memory update');
openaiMessage = toolReply('{not json');
r = await call({ messages: hello });
assert.strictEqual(r.res.code, 200); assert.deepStrictEqual(r.res.out.actions, []); console.log('ok malformed tool output is harmless');
openaiMessage = toolReply({ message: 'many', actions: Array.from({ length: 50 }, (_, i) => ({ type: 'create', name: 'n' + i })) });
r = await call({ messages: hello });
assert.strictEqual(r.res.out.actions.length, 20); console.log('ok proposals are capped');
openaiMessage = { content: 'hi' };

// The coach's opening greeting: separate small quota, no tools, no memory write.
calls = []; user = { id: 'u1', user_metadata: { full_name: 'Ada Lovelace' } }; openaiStatus = 200; openaiMessage = { content: 'Good morning' };
{
  const res = { code: 0, out: null, setHeader() {}, status(c) { this.code = c; return this; }, json(o) { this.out = o; return this; }, end() { return this; } };
  await handler({ method: 'POST', headers: { authorization: 'Bearer t' }, body: { mode: 'greeting', taskContext: 'ctx', language: 'tr', localTime: '21:05' } }, res);
  assert.strictEqual(res.code, 200); assert.strictEqual(res.out.reply, 'Good morning');
  const rpc = calls.filter(c => c.url.includes('consume_ai_quota'));
  assert.strictEqual(rpc.length, 1); assert.notStrictEqual(rpc[0].body.p_user_id, 'u1'); assert.strictEqual(rpc[0].body.p_limit, 8);
  assert.match(rpc[0].body.p_user_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  const ai = calls.find(c => c.url.includes('openai.com'));
  assert.strictEqual(ai.body.tools, undefined); assert.match(ai.body.messages[0].content, /Turkish/); assert.match(ai.body.messages[0].content, /21:05/); assert.match(ai.body.messages[0].content, /"Ada"/);
  assert.strictEqual(calls.filter(c => c.url.includes('openai.com')).length, 1, 'no memory update call');
  console.log('ok greeting uses its own quota, no tools, no memory write');
}
openaiMessage = { content: 'hi' };

// A rejected coaching model falls back to the default one.
{
  const seen = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (url.includes('openai.com')) {
      const b = JSON.parse(opts.body); seen.push(b.model);
      return b.model === 'gpt-4o-mini' ? json({ choices: [{ message: { content: 'fallback ok' } }] }) : json({ error: { message: 'model not allowed' } }, 403);
    }
    return prev(url, opts);
  };
  r = await call({ messages: hello });
  assert.strictEqual(r.res.code, 200); assert.strictEqual(r.res.out.reply, 'fallback ok');
  assert.deepStrictEqual(seen.slice(0, 2), ['gpt-4.1-mini', 'gpt-4o-mini']);
  globalThis.fetch = prev;
  console.log('ok rejected chat model falls back');
}

// Plans: stronger model, save_plan tool sanitized and returned with actions.
{
  openaiMessage = { content: null, tool_calls: [
    { function: { name: 'save_plan', arguments: JSON.stringify({ message: 'Saved!', title: 'Reset', summary: 'Month 1: walk 3x/week', start_date: '2026-11-12', end_date: 'soon', evil: 1 }) } },
    { function: { name: 'propose_task_changes', arguments: JSON.stringify({ message: 'Milestones', actions: [{ type: 'create', name: 'Month 1 review', frequency: 'once', end_date: '2026-12-12' }] }) } }
  ] };
  r = await call({ messages: [{ role: 'user', content: 'make a 3 month plan for me' }] });
  assert.strictEqual(r.ai.body.model, 'gpt-4.1');
  assert.ok(r.ai.body.tools.some(t => t.function.name === 'save_plan'));
  assert.deepStrictEqual(r.res.out.plan, { title: 'Reset', summary: 'Month 1: walk 3x/week', start_date: '2026-11-12', end_date: '' });
  assert.strictEqual(r.res.out.actions.length, 1); assert.strictEqual(r.res.out.reply, 'Saved!');
  openaiMessage = { content: 'hi' };
  r = await call({ messages: hello });
  assert.strictEqual(r.ai.body.model, 'gpt-4.1-mini');
  r = await call({ messages: [{ role: 'user', content: '3 aylık bir program yap' }] });
  assert.strictEqual(r.ai.body.model, 'gpt-4.1');
  console.log('ok plans use the plan model and save_plan is validated');
}

// The coach knows the world outside: season, special days, weather from a coarse location.
{
  assert.match(specialDays('2026-12-20', 'TR').join(), /2026-12-31 New Year's Eve \(in 11 days\)/);
  assert.ok(!specialDays('2026-12-20', 'TR').join().includes('Christmas')); assert.match(specialDays('2026-12-20', 'DE').join(), /Christmas Day/);
  assert.match(specialDays('2027-02-01', 'TR').join(), /2027-02-08 Ramadan begins/);
  assert.match(specialDays('2027-05-01', 'TR').join(), /2027-05-09 Mother's Day/);
  const prev = globalThis.fetch;
  let weatherUrl = '', weatherOk = true;
  globalThis.fetch = async (url, opts) => {
    if (!url.includes('open-meteo')) return prev(url, opts);
    weatherUrl = url;
    if (!weatherOk) throw new Error('timeout');
    return json({ current: { temperature_2m: 7.8, weather_code: 3 }, daily: { time: ['2026-12-05'], weather_code: [61], temperature_2m_max: [7.4], temperature_2m_min: [5.1], precipitation_probability_max: [80], sunset: ['2026-12-05T17:35'] } });
  };
  const ask = async (lat, body = {}) => {
    calls = []; user = { id: 'u1' };
    const res = { setHeader() {}, status(c) { this.code = c; return this; }, json(o) { this.out = o; return this; } };
    await handler({ method: 'POST', headers: { authorization: 'Bearer t', 'x-vercel-ip-city': '%C4%B0zmir', 'x-vercel-ip-country': 'TR', 'x-vercel-ip-latitude': lat, 'x-vercel-ip-longitude': '27.14321' }, body: { today: '2026-12-05', localTime: '19:30', timezone: 'Europe/Istanbul', ...body } }, res);
    assert.strictEqual(res.code, 200);
    return calls.find(c => c.url.includes('openai.com')).body.messages[0].content;
  };
  for (const body of [{ messages: hello }, { mode: 'greeting' }]) {
    const prompt = await ask('38.41234', body);
    assert.match(prompt, /Saturday 2026-12-05, 19:30 local time; season: winter/); assert.match(prompt, /near İzmir/);
    assert.match(prompt, /overcast, 8°C/); assert.match(prompt, /Sat 2026-12-05: rain, 5 to 7°C, rain chance 80%/);
  }
  assert.match(weatherUrl, /latitude=38\.4&longitude=27\.1&/, 'location is rounded');
  weatherOk = false;
  assert.match(await ask('-33.9', { messages: hello }), /season: summer[\s\S]*Weather: unknown/);
  globalThis.fetch = prev;
  console.log('ok season, special days and weather reach the coach; weather failure is harmless');
}

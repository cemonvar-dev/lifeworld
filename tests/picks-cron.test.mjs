// Runs api/picks-cron.js (and the picks generator in api/ai.js) with Supabase and OpenAI mocked.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.OPENAI_API_KEY = 'x'; process.env.SUPABASE_URL = 'https://mock.test';
process.env.SUPABASE_ANON_KEY = 'x'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'x'; process.env.CRON_SECRET = 'cs';
const dir = mkdtempSync(join(tmpdir(), 'fiblia-cron-'));
writeFileSync(join(dir, 'ai.mjs'), readFileSync(new URL('../api/ai.js', import.meta.url)));
writeFileSync(join(dir, 'cron.mjs'), readFileSync(new URL('../api/picks-cron.js', import.meta.url), 'utf8').replace("'./ai.js'", "'./ai.mjs'"));
const { default: handler, picksDue, localToday } = await import(pathToFileURL(join(dir, 'cron.mjs')).href);

const DAY = 86400000;
const iso = ms => new Date(ms).toISOString();
// picksDue: never fetched / over a week old / since Thursday, Thu-Sun only
const thu = Date.parse('2026-12-03T12:00:00Z'), mon = Date.parse('2026-11-30T12:00:00Z');
assert(picksDue(null, '2026-12-01')); assert(picksDue({ at: iso(mon - 8 * DAY) }, '2026-11-30', mon));
assert(!picksDue({ at: iso(mon - DAY) }, '2026-11-30', mon));
assert(picksDue({ at: iso(thu - 2 * DAY) }, '2026-12-03', thu), 'Tuesday batch is stale on Thursday');
assert(!picksDue({ at: iso(thu - 3600000) }, '2026-12-03', thu), 'Thursday batch is fresh');
assert.strictEqual(localToday('Bad/Zone', new Date('2026-12-01T22:30:00Z')), '2026-12-01');
assert.strictEqual(localToday('Europe/Istanbul', new Date('2026-12-01T22:30:00Z')), '2026-12-02');
console.log('ok picksDue / localToday');

let rows, calls, quotaAllowed;
const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b, text: async () => '' });
globalThis.fetch = async (url, opts = {}) => {
	calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
	if (url.includes('/rest/v1/user_interests') && (opts.method || 'GET') === 'GET') return json(rows);
	if (url.includes('/rest/v1/user_interests')) return json(null, 204);
	if (url.includes('/auth/v1/admin/users/')) return json({ id: url.split('/').pop(), user_metadata: { language: 'tr' }, app_metadata: {} });
	if (url.includes('consume_ai_quota')) return json([{ allowed: quotaAllowed }]);
	if (url.includes('ai_memory')) return json([]);
	if (url.includes('api.openai.com/v1/responses')) return json({ output_text: JSON.stringify({ picks: [{ interest: 'cinema', title: 'Dune 3', detail: 'd', when: 'Sat', date: '2099-01-01', url: 'https://x.test/a', task: 'Get tickets' }] }) });
	throw new Error('unexpected ' + url);
};
async function run(auth = 'Bearer cs') {
	calls = [];
	const res = { code: 0, out: null, status(c) { this.code = c; return this; }, json(o) { this.out = o; return this; } };
	const log = console.log; console.log = () => {};
	await handler({ method: 'GET', headers: { authorization: auth } }, res);
	console.log = log;
	return res;
}

rows = [{ user_id: 'u1', interests: [{ label: 'Cinema' }], dislikes: [], picks: null, updated_at: '2026-11-01T00:00:00+00:00' }];
quotaAllowed = true;
let r = await run('Bearer nope');
assert.strictEqual(r.code, 401); assert.strictEqual(calls.length, 0); console.log('ok wrong secret rejected');

r = await run();
assert.strictEqual(r.out.ok, 1);
const patch = calls.find(c => c.method === 'PATCH');
assert(patch.url.includes('user_id=eq.u1') && patch.url.includes('updated_at=eq.'), 'patch guarded by updated_at');
assert.strictEqual(patch.body.picks.by, 'cron'); assert.strictEqual(patch.body.picks.seen, false);
assert.strictEqual(patch.body.picks.items[0].interest, 'Cinema'); assert.strictEqual(patch.body.picks.items[0].status, 'new');
assert(calls.find(c => c.url.includes('/responses')).body.input.includes('Write in Turkish'), 'account language used');
console.log('ok due user gets picks stored');

rows = [{ user_id: 'u2', interests: [{ label: 'Cinema' }], picks: { at: new Date().toISOString(), ctx: { timezone: 'Europe/Istanbul' } }, updated_at: 'x' }];
r = await run();
assert.strictEqual(r.out.due, 0); assert(!calls.some(c => c.url.includes('openai'))); console.log('ok fresh user skipped');

rows = [{ user_id: 'u3', interests: [{ label: 'Cinema' }], picks: null, updated_at: 'x' }];
quotaAllowed = false;
r = await run();
assert.strictEqual(r.out.limited, 1); assert(!calls.some(c => c.url.includes('openai'))); console.log('ok quota respected');

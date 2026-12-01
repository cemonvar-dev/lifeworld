// Weekly picks in the background. Run daily by the Vercel cron in vercel.json:
// finds users whose picks are due (same rule as picks.js: over a week old, or
// not refreshed since this Thursday from Thursday to Sunday, in the user's own
// timezone), searches the web for them and stores the result in user_interests.
// The app then shows them unseen as soon as it opens, without a request of its own.
//
// Required env vars (Vercel): OPENAI_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// CRON_SECRET (required here: every run spends OpenAI credits, so no anonymous calls).
// Optional: AI_PICKS_CRON_BATCH - most users handled per run (default 10).

import { generatePicks, consumePicksQuota } from './ai.js';

export const config = { maxDuration: 60 };

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://baswgycuhblyppvvdpay.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const CRON_SECRET = process.env.CRON_SECRET;
const BATCH = Math.max(1, parseInt(process.env.AI_PICKS_CRON_BATCH || '10', 10));
const CONCURRENCY = 3;
const TIME_BUDGET_MS = 40000; // start no new search after this; each takes ~10-20s
const DAY = 86400000;

const headers = extra => ({ apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, ...extra });

// YYYY-MM-DD in the user's timezone (UTC if unknown or invalid).
export function localToday(timezone, now = new Date()) {
	try { return new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC' }).format(now); }
	catch { return now.toISOString().slice(0, 10); }
}

// Mirrors needsRefresh() in picks.js, using the user's local date.
export function picksDue(picks, today, now = Date.now()) {
	const at = picks && picks.at ? Date.parse(picks.at) : 0;
	if (!at || now - at > 7 * DAY) return true;
	const day = Date.parse(today + 'T00:00:00Z');
	const dow = new Date(day).getUTCDay();
	if (![4, 5, 6, 0].includes(dow)) return false;
	return at < day - ((dow + 3) % 7) * DAY; // since this Thursday (approx., UTC midnight)
}

async function dueUsers() {
	const resp = await fetch(`${SUPABASE_URL}/rest/v1/user_interests?select=user_id,interests,dislikes,picks,updated_at&interests=neq.%5B%5D&order=updated_at.asc&limit=1000`, { headers: headers() });
	if (!resp.ok) throw new Error(`user_interests ${resp.status}`);
	const rows = await resp.json();
	return rows.filter(r => Array.isArray(r.interests) && r.interests.length && picksDue(r.picks, localToday(r.picks?.ctx?.timezone)));
}

async function authUser(userId) {
	const resp = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, { headers: headers() });
	return resp.ok ? resp.json() : null;
}

// 'ok' | 'empty' | 'limited' | 'skipped' | 'error'
async function refreshUser(apiKey, row) {
	try {
		const user = await authUser(row.user_id);
		if (!user || !user.id) return 'skipped';
		const ctx = (row.picks && row.picks.ctx) || {};
		const timezone = typeof ctx.timezone === 'string' && /^[A-Za-z_\/+-]{1,64}$/.test(ctx.timezone) ? ctx.timezone : '';
		const country = typeof ctx.country === 'string' && /^[A-Z]{2}$/.test(ctx.country) ? ctx.country : '';
		const quota = await consumePicksQuota(user.id, !!user.app_metadata?.premium);
		if (!quota || !quota.allowed) return 'limited';
		const picks = await generatePicks(apiKey, {
			userId: user.id, interests: row.interests, dislikes: row.dislikes,
			timezone, country, today: localToday(timezone), language: user.user_metadata?.language
		});
		if (!picks.length) return 'empty';
		const stamp = Date.now().toString(36);
		const now = new Date().toISOString();
		// Only if the row is unchanged since we read it, so an edit made in the app meanwhile wins.
		const resp = await fetch(`${SUPABASE_URL}/rest/v1/user_interests?user_id=eq.${encodeURIComponent(row.user_id)}&updated_at=eq.${encodeURIComponent(row.updated_at)}`, {
			method: 'PATCH',
			headers: headers({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
			body: JSON.stringify({
				picks: { items: picks.map((p, i) => ({ ...p, id: stamp + i, status: 'new' })), at: now, seen: false, by: 'cron', ctx },
				updated_at: now
			})
		});
		return resp.ok ? 'ok' : 'error';
	} catch (err) {
		console.error('picks-cron: user failed', err);
		return 'error';
	}
}

export default async function handler(req, res) {
	if (req.method !== 'GET') return res.status(405).json({ ok: false });
	if (!CRON_SECRET || req.headers.authorization !== `Bearer ${CRON_SECRET}`) return res.status(401).json({ ok: false });
	const apiKey = process.env.OPENAI_API_KEY;
	if (!apiKey || !SERVICE_KEY) {
		console.error('picks-cron: OPENAI_API_KEY or SUPABASE_SERVICE_ROLE_KEY is not set');
		return res.status(500).json({ ok: false });
	}
	const started = Date.now();
	let queue;
	try { queue = (await dueUsers()).slice(0, BATCH); }
	catch (err) {
		console.error('picks-cron: listing users failed', err);
		return res.status(502).json({ ok: false });
	}
	const counts = { due: queue.length, ok: 0, empty: 0, limited: 0, skipped: 0, error: 0 };
	const worker = async () => {
		while (queue.length && Date.now() - started < TIME_BUDGET_MS) counts[await refreshUser(apiKey, queue.shift())]++;
	};
	await Promise.all(Array.from({ length: CONCURRENCY }, worker));
	console.log('picks-cron:', JSON.stringify(counts));
	return res.status(200).json({ ok: true, ...counts });
}

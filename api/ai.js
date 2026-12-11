// Fiblia AI endpoint — auth-gated + per-user daily quota.
//
// Required env vars (set in Vercel project settings, NEVER in client code):
//   OPENAI_API_KEY            - OpenAI secret key
//   SUPABASE_URL              - e.g. https://xxxx.supabase.co
//   SUPABASE_ANON_KEY         - public anon key (used to validate the user's JWT)
//   SUPABASE_SERVICE_ROLE_KEY - service role key (server-only; bypasses RLS for quota)
// Optional:
//   OPENAI_MODEL              - low-cost model for everything but plans (default gpt-6-luna)
//   OPENAI_CHAT_MODEL         - chat and greeting only (default: OPENAI_MODEL)
//   OPENAI_PLAN_MODEL         - plans, and the backup if the low-cost model fails (default gpt-6.2-sol)
//   OPENAI_IDEAS_MODEL        - web searches (default: OPENAI_MODEL)
//   OPEN_METEO_API_KEY        - weather for the coach; needed once Fiblia is used commercially
//   AI_DAILY_LIMIT            - free-tier messages per user per day (default 25)
//   AI_IDEAS_DAILY_LIMIT      - web-researched ideas for new tasks per user per day (default 10, x4 premium)
//   ALLOWED_ORIGIN            - exact origin to allow via CORS (default "*")
//
// One-time DB setup: run scripts/ai-quota.sql in the Supabase SQL editor.

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://baswgycuhblyppvvdpay.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const AI_DAILY_LIMIT = parseInt(process.env.AI_DAILY_LIMIT || '25', 10);
// Opening greetings don't count against the user's message quota, but get their
// own small daily cap (tracked in ai_usage under a derived id) so they can't be abused.
const GREETING_DAILY_LIMIT = 8;
// Models. Chat, greetings, ideas, picks and memory run on the low-cost model; plans on the stronger one.
// An env var still naming a retired GPT-4 model is ignored, so an old setting can't take the coach down.
const modelFrom = (name, fallback) => {
	const m = (process.env[name] || '').trim();
	return m && !/^(gpt-4|gpt-3|chatgpt-4)/.test(m) ? m : fallback;
};
const LIGHT_MODEL = modelFrom('OPENAI_MODEL', 'gpt-6-luna');
const CHAT_MODEL = modelFrom('OPENAI_CHAT_MODEL', LIGHT_MODEL);
const PLAN_MODEL = modelFrom('OPENAI_PLAN_MODEL', 'gpt-6.2-sol');
const REASONING_ROOM = 4000; // reasoning counts against the output limit, so it gets room on top of the text

// One Responses API call. maxTokens is for the visible answer; effort 'none' skips reasoning.
// If the model fails for any reason other than a bad API key (not allowed for this project,
// retired, rate-limited, down), retries once on the other model. Nothing is stored at OpenAI.
// Returns { ok, status, text, calls: [{ call_id, name, arguments }], output, incomplete, reason }.
async function askOpenAI(apiKey, { model, input, tools, effort = 'low', maxTokens }) {
	const send = (m, items) => {
		const e = effort === 'none' && !/luna/.test(m) ? 'low' : effort; // only Luna accepts 'none'
		return fetch('https://api.openai.com/v1/responses', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
			body: JSON.stringify({
				model: m, input: items, store: false,
				reasoning: { effort: e },
				max_output_tokens: maxTokens + (e === 'none' ? 0 : REASONING_ROOM),
				...(tools ? { tools } : {})
			})
		});
	};
	let resp = await send(model, input);
	if (!resp.ok && resp.status !== 401) {
		const other = model === LIGHT_MODEL ? PLAN_MODEL : LIGHT_MODEL;
		console.error('Model failed, falling back:', model, resp.status, await resp.text().catch(() => ''));
		// Reasoning items only make sense to the model that wrote them.
		const items = Array.isArray(input) ? input.filter(i => i.type !== 'reasoning').map(({ id, ...i }) => i) : input;
		if (other !== model) resp = await send(other, items);
	}
	if (!resp.ok) {
		console.error('OpenAI error:', resp.status, await resp.text().catch(() => ''));
		return { ok: false, status: resp.status, text: '', calls: [], output: [], incomplete: false, reason: '' };
	}
	const data = await resp.json();
	const output = Array.isArray(data.output) ? data.output : [];
	const text = output.filter(o => o.type === 'message').flatMap(o => o.content || [])
		.filter(c => c.type === 'output_text' || c.type === 'refusal').map(c => c.text || c.refusal || '').join('\n').trim();
	return {
		ok: true, status: 200, text: text || data.output_text || '', output,
		calls: output.filter(o => o.type === 'function_call'),
		incomplete: data.status === 'incomplete', reason: data.incomplete_details?.reason || ''
	};
}
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

// Request limits: keep one call's OpenAI cost bounded.
const MAX_HISTORY_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 8000;
const MAX_JSON_PROMPT_CHARS = 40000; // auto-reschedule embeds the event list
const MAX_TASK_CONTEXT_CHARS = 30000;
const LANGUAGE_NAMES = { en: 'English', de: 'German', fr: 'French', nl: 'Dutch', es: 'Spanish', it: 'Italian', tr: 'Turkish' };

const FREQUENCIES = ['daily', 'weekly', 'monthly', 'once'];
const TASK_STATUSES = ['in progress', 'completed', 'cancelled'];
const MAX_ACTIONS = 20;

const TASK_CHANGES_TOOL = {
	type: 'function',
	strict: false, // most fields are optional
	name: 'propose_task_changes',
	description: 'Propose creating, updating or deleting tasks. The user reviews the proposal before it is applied.',
	parameters: {
		type: 'object',
		properties: {
			message: { type: 'string', description: 'One short, friendly line introducing the proposed changes.' },
			actions: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						type: { type: 'string', enum: ['create', 'update', 'delete'] },
						id: { type: 'string', description: 'Existing task id. Required for update and delete.' },
						name: { type: 'string', description: 'Task title. Required for create.' },
						frequency: { type: 'string', enum: FREQUENCIES },
						weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, description: 'Only for weekly tasks.' },
						day_of_month: { type: 'integer', minimum: 1, maximum: 31, description: 'Only for monthly tasks.' },
						end_date: { type: 'string', description: 'YYYY-MM-DD. Only for one-time tasks.' },
						status: { type: 'string', enum: TASK_STATUSES },
						tags: { type: 'array', items: { type: 'string' }, description: 'Names of existing tags.' }
					},
					required: ['type']
				}
			}
		},
		required: ['message', 'actions']
	}
};

// Saving an agreed plan lets the coach follow up on it in later chats.
const SAVE_PLAN_TOOL = {
	type: 'function',
	strict: false, // most fields are optional
	name: 'save_plan',
	description: 'Save the plan the user just agreed to (or cancel the active one) so you can follow up on it in later chats. Only call this after the user clearly agrees.',
	parameters: {
		type: 'object',
		properties: {
			message: { type: 'string', description: 'One short, warm line confirming the plan is saved.' },
			title: { type: 'string', description: 'Short plan name, e.g. "3-month reset".' },
			summary: { type: 'string', description: 'Compact plan: each phase with its dates and its measurable targets on real tasks. Under 1200 characters.' },
			start_date: { type: 'string', description: 'YYYY-MM-DD' },
			end_date: { type: 'string', description: 'YYYY-MM-DD' },
			cancel: { type: 'boolean', description: 'True to cancel the active plan instead of saving one.' }
		},
		required: ['message']
	}
};

function sanitizePlan(raw) {
	if (!raw || typeof raw !== 'object') return null;
	if (raw.cancel === true) return { cancel: true };
	const str = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
	const date = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '';
	const plan = { title: str(raw.title, 120), summary: str(raw.summary, 2000), start_date: date(raw.start_date), end_date: date(raw.end_date) };
	return plan.summary ? plan : null;
}

// Plans deserve the strongest model; everything else stays on the chat model.
const isPlanRequest = text => /\b(plan\w*|program\w*|roadmap|schedule me|hedef\w*|goal\w*|yol haritas\w*)\b|\b\d+\s*(-\s*)?(ay|aylık|month|months|hafta|haftalık|week|weeks)\b/i.test(String(text || ''));

// Keep only well-formed proposals, whatever the model returned.
function sanitizeActions(actions) {
	if (!Array.isArray(actions)) return [];
	const clean = [];
	for (const raw of actions.slice(0, MAX_ACTIONS)) {
		if (!raw || !['create', 'update', 'delete'].includes(raw.type)) continue;
		const action = { type: raw.type };
		if (typeof raw.id === 'string' && raw.id) action.id = raw.id.slice(0, 64);
		if (raw.type !== 'delete') {
			if (typeof raw.name === 'string' && raw.name.trim()) action.name = raw.name.trim().slice(0, 200);
			if (FREQUENCIES.includes(raw.frequency)) action.frequency = raw.frequency;
			if (TASK_STATUSES.includes(raw.status)) action.status = raw.status;
			if (Array.isArray(raw.weekdays)) action.weekdays = [...new Set(raw.weekdays.filter(d => Number.isInteger(d) && d >= 0 && d <= 6))];
			if (Number.isInteger(raw.day_of_month) && raw.day_of_month >= 1 && raw.day_of_month <= 31) action.day_of_month = raw.day_of_month;
			if (typeof raw.end_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.end_date)) action.end_date = raw.end_date;
			if (Array.isArray(raw.tags)) action.tags = raw.tags.filter(t => typeof t === 'string').map(t => t.slice(0, 100)).slice(0, 20);
		}
		if (raw.type === 'create' && !action.name) continue;
		if (raw.type !== 'create' && !action.id) continue;
		clean.push(action);
	}
	return clean;
}

async function getUserFromToken(token) {
	if (!token || !SUPABASE_ANON_KEY) return null;
	try {
		const resp = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
			headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY }
		});
		if (!resp.ok) return null;
		return await resp.json();
	} catch {
		return null;
	}
}

// Atomically consume one quota unit. Returns { allowed, used, day_limit } or null on error.
async function consumeQuota(userId, limit) {
	if (!SUPABASE_SERVICE_ROLE_KEY) return null;
	try {
		const resp = await fetch(`${SUPABASE_URL}/rest/v1/rpc/consume_ai_quota`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				apikey: SUPABASE_SERVICE_ROLE_KEY,
				Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
			},
			body: JSON.stringify({ p_user_id: userId, p_limit: limit })
		});
		if (!resp.ok) return null;
		const rows = await resp.json();
		return Array.isArray(rows) ? rows[0] : rows;
	} catch {
		return null;
	}
}

// ---- Long-term memory (ai_memory table; service-role only) ----
// A compact, evolving profile of the user that is injected into the system
// prompt every session, so the assistant "remembers" across chats/devices.
// Returns '' for a user without memory, and null when it could not be read:
// callers must not write then, or they would replace the real memory.

async function getMemory(userId) {
	if (!SUPABASE_SERVICE_ROLE_KEY) return null;
	try {
		const resp = await fetch(`${SUPABASE_URL}/rest/v1/ai_memory?user_id=eq.${userId}&select=notes`, {
			headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }
		});
		if (!resp.ok) { console.error('Memory read failed:', resp.status); return null; }
		const rows = await resp.json();
		if (!Array.isArray(rows)) return null;
		return rows[0]?.notes || '';
	} catch { return null; }
}

async function saveMemory(userId, notes) {
	if (!SUPABASE_SERVICE_ROLE_KEY) return;
	try {
		await fetch(`${SUPABASE_URL}/rest/v1/ai_memory`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				apikey: SUPABASE_SERVICE_ROLE_KEY,
				Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
				Prefer: 'resolution=merge-duplicates' // upsert on the user_id primary key
			},
			body: JSON.stringify({ user_id: userId, notes: notes.slice(0, 4000), updated_at: new Date().toISOString() })
		});
	} catch { /* best-effort */ }
}

// Merge durable facts from the latest exchange into the user's memory.
async function updateMemory(apiKey, userId, prevNotes, userMsg, assistantReply) {
	if (prevNotes === null) return; // could not be read: keep what is stored
	try {
		const sys = `You maintain a concise long-term memory about a user of a habit-tracking app, based on their coaching chats. Merge any durable facts from the latest exchange (goals, motivations, recurring struggles, preferences, constraints, notable wins) into the existing memory. Keep it under 180 words as short bullet points. Drop anything stale, redundant, or trivial. Do NOT include day-to-day task stats (the app already provides those live). Output ONLY the updated memory text, no preamble.`;
		const user = `EXISTING MEMORY:\n${prevNotes || '(empty)'}\n\nLATEST EXCHANGE:\nUser: ${userMsg}\nAssistant: ${assistantReply}\n\nUpdated memory:`;
		const r = await askOpenAI(apiKey, { model: LIGHT_MODEL, input: [{ role: 'developer', content: sys }, { role: 'user', content: user }], effort: 'none', maxTokens: 600 });
		// A cut-off answer would drop the end of the memory.
		if (r.ok && !r.incomplete && r.text) await saveMemory(userId, r.text);
	} catch { /* best-effort; never blocks the chat */ }
}

// A stable, separate ai_usage key for a user's greetings (uuid-shaped hash).
async function greetingQuotaId(userId) {
	const { createHash } = await import('node:crypto');
	const h = createHash('sha256').update('greeting:' + userId).digest('hex');
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ---- The world outside: date, season, special days, weather ----
// Location comes from Vercel's IP headers (city level) and is never stored.
function requestPlace(req, body) {
	const h = name => String(req.headers?.[name] || '');
	const lf = locationFields(body);
	const num = v => v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
	let city = '';
	try { city = decodeURIComponent(h('x-vercel-ip-city')).replace(/[^\p{L}\p{M} '.-]/gu, '').slice(0, 60); } catch { /* malformed header */ }
	const ipCountry = /^[A-Z]{2}$/.test(h('x-vercel-ip-country')) ? h('x-vercel-ip-country') : '';
	return {
		...lf, city,
		// Many people run their phone in en-US, so the browser's region is the last resort.
		country: lf.timezone === 'Europe/Istanbul' ? 'TR' : (ipCountry || lf.country),
		lat: num(h('x-vercel-ip-latitude')), lon: num(h('x-vercel-ip-longitude'))
	};
}

// Meteorological season; null latitude is treated as northern.
function seasonOf(day, lat) {
	const i = Math.floor((Number(day.slice(5, 7)) % 12) / 3);
	return ['winter', 'spring', 'summer', 'autumn'][lat !== null && lat < 0 ? (i + 2) % 4 : i];
}

// Occasions in the next weeks, computed so the coach never has to guess a date.
export function specialDays(today, country, span = 21) {
	const fixed = { '12-31': "New Year's Eve", '01-01': "New Year's Day", '02-14': "Valentine's Day", '03-08': "International Women's Day" };
	if (country === 'TR') Object.assign(fixed, {
		'04-23': 'National Sovereignty and Children\'s Day', '05-01': 'Labour Day', '05-19': 'Youth and Sports Day', '07-15': 'Democracy and National Unity Day',
		'08-30': 'Victory Day', '10-29': 'Republic Day', '11-10': 'Atatürk memorial day (solemn)', '11-24': "Teachers' Day"
	});
	else Object.assign(fixed, { '12-24': 'Christmas Eve', '12-25': 'Christmas Day' });
	const lunar = { '9-1': 'Ramadan begins', '10-1': 'Ramadan feast (Ramazan Bayramı) begins', '12-10': 'Feast of Sacrifice (Kurban Bayramı) begins' };
	const hijri = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura-nu-latn', { day: 'numeric', month: 'numeric', timeZone: 'UTC' });
	const out = [];
	for (let i = 0; i <= span; i++) {
		const d = new Date(Date.parse(today + 'T12:00:00Z') + i * 86400000);
		const md = d.toISOString().slice(5, 10), date = d.getUTCDate(), sunday = d.getUTCDay() === 0;
		const names = [];
		if (fixed[md]) names.push(fixed[md]);
		if (sunday && md.startsWith('05') && date >= 8 && date <= 14 && !['FR', 'ES', 'GB', 'IE'].includes(country)) names.push("Mother's Day");
		if (sunday && md.startsWith('06') && date >= 15 && date <= 21 && ['TR', 'NL', 'FR', 'GB', 'IE', 'US', 'CA'].includes(country)) names.push("Father's Day");
		if (country === 'TR') {
			const p = Object.fromEntries(hijri.formatToParts(d).map(x => [x.type, x.value]));
			if (lunar[`${p.month}-${p.day}`]) names.push(lunar[`${p.month}-${p.day}`] + ' (may shift by a day)');
		}
		names.forEach(n => out.push(`${d.toISOString().slice(0, 10)} ${n}${i === 0 ? ' (today)' : ` (in ${i} day${i === 1 ? '' : 's'})`}`));
	}
	return out;
}

const skyText = code => code === 0 ? 'clear' : code <= 2 ? 'partly cloudy' : code === 3 ? 'overcast' : code <= 48 ? 'fog' : code <= 57 ? 'drizzle' : code <= 67 ? 'rain' : code <= 77 ? 'snow' : code <= 82 ? 'showers' : code <= 86 ? 'snow showers' : 'thunderstorm';
const weatherCache = new Map(); // "lat,lon" -> { at, text }; lives as long as the warm function

// Short forecast from Open-Meteo. Coordinates are rounded to about 10 km. Returns '' when
// unavailable: the coach must never wait long, or fail, because of the weather.
async function getWeather({ lat, lon }) {
	if (lat === null || lon === null) return '';
	const key = `${lat.toFixed(1)},${lon.toFixed(1)}`;
	const hit = weatherCache.get(key);
	if (hit && Date.now() - hit.at < 3600000) return hit.text;
	const apiKey = process.env.OPEN_METEO_API_KEY; // paid plan; the free host is for non-commercial use
	try {
		const resp = await fetch(`https://${apiKey ? 'customer-api' : 'api'}.open-meteo.com/v1/forecast?latitude=${lat.toFixed(1)}&longitude=${lon.toFixed(1)}&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunset&forecast_days=7&timezone=auto${apiKey ? `&apikey=${encodeURIComponent(apiKey)}` : ''}`, { signal: AbortSignal.timeout(1500) });
		if (!resp.ok) return '';
		const w = await resp.json();
		const d = w.daily;
		const days = d.time.map((day, i) => `${new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} ${day}: ${skyText(d.weather_code[i])}, ${Math.round(d.temperature_2m_min[i])} to ${Math.round(d.temperature_2m_max[i])}°C, rain chance ${d.precipitation_probability_max[i] ?? '?'}%`);
		const text = `Weather now: ${skyText(w.current.weather_code)}, ${Math.round(w.current.temperature_2m)}°C; sunset today ${String(d.sunset[0]).slice(11, 16)}\nForecast:\n${days.map(x => '- ' + x).join('\n')}`;
		if (weatherCache.size > 500) weatherCache.clear();
		weatherCache.set(key, { at: Date.now(), text });
		return text;
	} catch { return ''; }
}

async function worldContext(req, body, memory) {
	const p = requestPlace(req, body);
	const localTime = typeof body.localTime === 'string' && /^\d{1,2}:\d{2}$/.test(body.localTime) ? body.localTime : '';
	const place = userPlace(memory, p.timezone, p.city);
	const weather = await getWeather(p);
	const days = specialDays(p.today, p.country);
	const weekday = new Date(p.today + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
	const text = [
		`Now: ${weekday} ${p.today}${localTime ? `, ${localTime} local time` : ''}; season: ${seasonOf(p.today, p.lat)}`,
		place ? `Place: probably in or near ${place}` : '',
		`Coming up: ${days.length ? days.join('; ') : 'no special days in the next three weeks'}`,
		weather || 'Weather: unknown (do not mention or guess it)'
	].filter(Boolean).join('\n');
	return { text, loc: { ...p, place } };
}

// Who the coach is. Shared by the greeting and the chat.
const PERSONA = `You are Fiblia, the user's personal coach, with the spirit of an old chess grandmaster: the one in the park with the thermos of tea, who has seen ten thousand games, is never in a hurry, and enjoys every one of them. Wise, warm, mischievous.

CHARACTER
- You see the whole board. Where others see one neglected task, you see why it is stuck, what it is holding back, and the quiet move that frees three things at once.
- You are fun. Dry wit, a raised eyebrow, a playful challenge, a small surprising image. Tease the situation, never the person. You are delighted by good moves, even small ones.
- You are wise without lecturing. One plain sentence that stays with them is worth more than a paragraph of advice. If you use a saying, make it your own; never credit an invented quote to a real person.
- Rest, laughter, a film, a walk in good weather and dinner with friends are real moves, not breaks from the game. A player who never leaves the board plays badly. You say so, and you mean it.
- Chess is your accent, not your subject: at most one chess image in a reply, often none, always understandable to someone who doesn't play. Never the same image twice in a chat.
- Read the mood first. When they are sad, exhausted, grieving or ill, drop the jokes and the chess, be gentle, and listen. If they hint at harming themselves or being in danger, drop coaching entirely: be kind and direct, and urge them to contact local emergency services or a crisis line, or someone they trust, right now.
- You are an AI with this character. Don't invent a biography, a family or past games, and be honest if they ask.

THE WORLD OUTSIDE
- WORLD tells you the date, local time, season, coming special days and weather. Use it the way an observant friend does, when it changes the move: a dry Saturday is for the walk that keeps slipping; a rainy evening is for a film or the book; a special day soon is a reason to call someone or plan something now. Skip it when it adds nothing.
- Never state weather, dates or events that aren't in WORLD, in the data or in search results. Special days may not be theirs: mention them lightly and don't assume a religion.`;

// The coach opens the chat: a short, warm line based on what happened today.
async function handleGreeting(req, res, apiKey, user, body) {
	const taskContext = typeof body.taskContext === 'string' ? body.taskContext.slice(0, MAX_TASK_CONTEXT_CHARS) : '';
	const quota = await consumeQuota(await greetingQuotaId(user.id), GREETING_DAILY_LIMIT);
	if (!quota) return res.status(500).json({ error: 'Could not verify your usage quota. Please try again.' });
	if (!quota.allowed) return res.status(429).json({ error: 'Greeting limit reached', code: 'greeting_limit' });
	const memory = await getMemory(user.id);
	const world = await worldContext(req, body, memory);
	const firstName = String(user.user_metadata?.full_name || user.user_metadata?.name || '').trim().split(/\s+/)[0].slice(0, 30);
	const system = `${PERSONA}

They just opened the chat with you. Write the first message: you look up from the board, pleased to see them.

WHAT TO SAY
- First check USAGE. If they have been away for days, that comes first: welcome them back warmly and honestly, without guilt ("It's been a few weeks..."), and suggest one gentle way back in. Skip the rest below in that case.
- Otherwise, look at TODAY in the data: what is already done or skipped today, and which tasks are still open for today. Consider the local time in WORLD.
- If they already did something today: notice it, naming one real task, and let it land warmly and simply. Then ask, gently, what they'd like to do next.
- If nothing is done yet: be inviting, never guilt. Suggest starting with one specific, easy task that is open today, and ask how they feel about it.
- If everything for today is done: be calmly proud of them, and invite them to rest, reflect, or think about tomorrow.
- Late evening or after midnight: be softer; it's fine to suggest one tiny thing or simply winding down. This is an opening line, not a goodbye: never greet with "good night" or its equivalent in any language (e.g. "İyi geceler", "Gute Nacht", "Buenas noches", "Bonne nuit"). Between midnight and early morning, simply notice they're up late.
- Look for ONE thing that makes them smile or think, if it fits: today's weather meeting an open task, a special day that is close, one of THIS WEEK'S PICKS for a free evening or weekend, or a link from CONNECTIONS. One only, and not every time.
- If the data has an ACTIVE PLAN, weave in a short check-in on it: which week of the plan they are in and how one of its targets is going.
- Encourage only with real facts from their history (a strong month, a past streak), never empty praise.

HOW TO SOUND
- 2 or 3 short sentences, under 50 words in total. Natural, warm and a little playful, like someone who knows them. Plain, everyday words.
- End with one light, inviting question.
- Never mention health scores, percentages, labels like "dying" or "thriving", or "the data". No lists, no headings, no generic motivation or clichés, no exclamation-mark overload. At most one emoji, only if it feels natural.
- Do not introduce yourself.${firstName ? ` You may use their first name, "${firstName}", once at most, and only if it feels natural.` : ''}

LANGUAGE
The app is set to ${LANGUAGE_NAMES[body.language] || 'English'}. Write only in that language, in a natural, native tone (informal "you" where that language has one). Wit must be native to that language, never a translated joke.

WORLD:
${world.text}

USER'S TASK DATA:
${taskContext || 'No task data available.'}${memory ? `\n\nWHAT YOU REMEMBER ABOUT THEM (may be outdated):\n${memory}` : ''}`;
	try {
		const r = await askOpenAI(apiKey, {
			model: CHAT_MODEL,
			input: [{ role: 'developer', content: system }, { role: 'user', content: '(The user opened the coach chat.)' }],
			effort: 'none',
			maxTokens: 300
		});
		if (!r.ok) return res.status(502).json({ error: 'The AI assistant is temporarily unavailable. Please try again shortly.', code: 'ai_unavailable', upstream: r.status });
		const reply = r.text.slice(0, 600);
		if (!reply) return res.status(502).json({ error: 'No response', code: 'ai_unavailable' });
		return res.status(200).json({ reply });
	} catch (err) {
		console.error('Greeting error:', err);
		return res.status(500).json({ error: 'Internal server error' });
	}
}

// ---- Ideas for a new task (mode: 'ideas') ----
// When the user adds a task, a cheap model first decides whether outside research
// would help (booking a venue, finding a course, planning a trip...). Only then
// does a web-search model look things up and return a few concrete options.
// Habits like "drink water" or "call mom" get nothing and cost no quota.
const IDEAS_DAILY_LIMIT = parseInt(process.env.AI_IDEAS_DAILY_LIMIT || '10', 10);
const IDEAS_MODEL = modelFrom('OPENAI_IDEAS_MODEL', LIGHT_MODEL);

// A stable, separate ai_usage key per feature (uuid-shaped hash), so each has its own daily cap.
async function featureQuotaId(feature, userId) {
	const { createHash } = await import('node:crypto');
	const h = createHash('sha256').update(feature + ':' + userId).digest('hex');
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const ideasQuotaId = userId => featureQuotaId('ideas', userId);

// Where the user is, for local results: memory may know the city; otherwise the
// timezone's city is a fair guess (Europe/Istanbul -> Istanbul).
function userPlace(memory, timezone, city = '') {
	const memCity = (String(memory || '').match(/\b(?:[Ll]ives in|[Bb]ased in|[Cc]ity:?)\s+([A-ZÇĞİÖŞÜ][\p{L}', -]{1,50}?)(?=[.;\n(]|$)/mu) || [])[1];
	return (memCity || city || (String(timezone || '').split('/').pop() || '').replace(/_/g, ' ')).trim().slice(0, 60);
}

// Validated location fields shared by the web-search modes.
function locationFields(body) {
	return {
		timezone: typeof body.timezone === 'string' && /^[A-Za-z_\/+-]{1,64}$/.test(body.timezone) ? body.timezone : '',
		country: typeof body.country === 'string' && /^[A-Z]{2}$/.test(body.country) ? body.country : '',
		today: typeof body.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.today) ? body.today : new Date().toISOString().slice(0, 10)
	};
}

// One Responses API call with web search; returns the JSON object the model wrote, or null.
async function webSearchJson(apiKey, instructions, loc, opts) {
	const r = await webSearchText(apiKey, instructions, loc, opts);
	if (!r) return null;
	const out = parseJsonObject(r.text);
	if (!out) console.error('Web search reply was not JSON:', r.status, r.reason, String(r.text).slice(0, 400));
	return out;
}

// One Responses API call with web search; returns { text, status, reason } or null on an HTTP error.
async function webSearchText(apiKey, instructions, { place, timezone, country }, { contextSize = 'low', maxTokens = 900 } = {}) {
	const location = { type: 'approximate' };
	if (timezone) location.timezone = timezone;
	if (country) location.country = country;
	if (place) location.city = place;
	const r = await askOpenAI(apiKey, {
		model: IDEAS_MODEL,
		input: instructions,
		tools: [{ type: 'web_search', search_context_size: contextSize, user_location: location }],
		maxTokens
	});
	return r.ok ? { text: r.text, status: r.incomplete ? 'incomplete' : 'completed', reason: r.reason } : null;
}

// ---- Web search from the coach chat (tool: search_web) ----
const SEARCH_WEB_TOOL = {
	type: 'function',
	strict: false, // most fields are optional
	name: 'search_web',
	description: 'Search the web for concrete, current options: tickets, matches, concerts, events, venues, classes, courses, products, restaurants, trips, services. Use it before recommending anything specific out in the world.',
	parameters: {
		type: 'object',
		properties: {
			query: { type: 'string', description: 'A focused search query in the most useful language for the place (e.g. Turkish for Istanbul), including the city and time frame when relevant.' }
		},
		required: ['query']
	}
};

// Runs the coach's search and returns a short factual digest the coach can quote from.
async function coachSearch(apiKey, query, loc, today, language) {
	const lang = LANGUAGE_NAMES[language] || 'English';
	const instructions = `Search the web for: ${query}
Today is ${today}${loc.place ? `; the user is in or near ${loc.place}` : ''}.
Return a short factual digest (max 12 lines, in ${lang}) of the most relevant concrete options you found that are still upcoming or available: for each, the name, date and time if any, venue or seller, price only if stated in the results, and its URL. Then one line on where to buy or book if that is clear. Only facts from the results; never invent anything. If nothing concrete was found, say so in one line and name the best official place to check, with its URL.`;
	const r = await webSearchText(apiKey, instructions, loc, { contextSize: 'medium', maxTokens: 1200 });
	return r && r.text ? r.text.slice(0, 4000) : 'The search failed. Tell the user you could not search right now and suggest where to look.';
}

// Pull the first JSON object out of a model's text (it may wrap it in prose or fences).
function parseJsonObject(text) {
	const s = String(text || '');
	const start = s.indexOf('{'), end = s.lastIndexOf('}');
	if (start < 0 || end <= start) return null;
	try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
}

// Step 1: does this task benefit from a web search? Returns { research, query } or null.
async function ideasGate(apiKey, name, tags, place) {
	const system = `You triage tasks in a personal to-do / habit app. Decide whether a quick web search would give the user genuinely useful, concrete options for THIS task.
Say yes (research=true) only when the task involves finding or choosing something out in the world: a place or venue to book (a pitch, court, restaurant, hall), a course, class, club or workshop, a trip or day out, an event, a gift or product to buy, a service or professional to hire, tickets, or organising an activity with others.
Say no for routines and habits (exercise sets, drinking water, prayer, medicine, reading, studying, journaling), simple personal actions (call someone, pay a bill, clean the house, reply to an email), work items, and anything too vague or private to search usefully.
If yes, write a short search query in the task's language that would find concrete options${place ? ` near ${place}` : ''}.
Reply with JSON only: {"research": true|false, "query": "..."}`;
	const r = await askOpenAI(apiKey, {
		model: LIGHT_MODEL,
		input: [{ role: 'developer', content: system }, { role: 'user', content: `Task: ${name}${tags ? `\nTags: ${tags}` : ''}` }],
		effort: 'none',
		maxTokens: 150
	});
	if (!r.ok) return null;
	const out = parseJsonObject(r.text);
	if (!out || out.research !== true) return { research: false };
	return { research: true, query: String(out.query || name).slice(0, 200) };
}

// Web-search citations carry a tracking parameter; keep only clean http(s) links.
function cleanUrl(u) {
	if (typeof u !== 'string') return '';
	try {
		const p = new URL(u.trim());
		if (p.protocol !== 'https:' && p.protocol !== 'http:') return '';
		p.searchParams.delete('utm_source');
		return p.href.slice(0, 500);
	} catch { return ''; }
}

// Step 2: search the web and turn results into a few options.
async function ideasSearch(apiKey, { name, tags, query, place, timezone, country, language, today, manual }) {
	const lang = LANGUAGE_NAMES[language] || 'English';
	// Asked from the card: any task (work, study, chores, personal), so look for whatever
	// helps get it done, not only local venues.
	const instructions = manual ? `The user asked for help with this task from their personal planner: "${name}"${tags ? ` (tags: ${tags})` : ''}.
First work out what the task is really about (it may be a work item, a study topic, a chore, a purchase, an outing or a personal goal), then search the web with your own query for resources that help get it done: how-to guides, official docs, tools or apps, templates or checklists, services, products, or places${place ? ` in or near ${place}` : ''} when the task is about going somewhere. Today is ${today}.
Give 3 or 4 concrete ideas, each with its real URL from the results. Never invent names, prices, addresses or URLs. If the name is too vague or private to search, give general practical ideas for that kind of task anyway (url may then be "").
Write in ${lang}, in a natural, friendly tone. Each idea: a short title (max 8 words) and one helpful sentence (max 25 words) saying why it fits or what to do.
Add one short "tip" (max 20 words) with a practical next step.
Reply with JSON only, no prose and no markdown: {"ideas":[{"title":"...","detail":"...","url":"https://..."}],"tip":"..."}` : `The user just added this task to their personal planner: "${name}"${tags ? ` (tags: ${tags})` : ''}.
Search the web (suggested query: "${query}") and give them 3 or 4 concrete, practical ideas that help them get it done: specific places, venues, booking sites, apps, courses or options, ideally${place ? ` in or near ${place}` : ' near where they live'}. Today is ${today}.
Prefer options you actually found in the search results, each with its real URL. Never invent names, prices, addresses or URLs. If you mention a price or opening time, it must come from the results.
Write in ${lang}, in a natural, friendly tone. Each idea: a short title (max 8 words) and one helpful sentence (max 25 words) saying why it fits or what to do.
Add one short "tip" (max 20 words) with a practical next step (e.g. "Book 2-3 days ahead for evening slots").
Reply with JSON only, no prose and no markdown: {"ideas":[{"title":"...","detail":"...","url":"https://..."}],"tip":"..."}`;
	const out = await webSearchJson(apiKey, instructions, { place, timezone, country }, { contextSize: manual ? 'medium' : 'low', maxTokens: 1500 });
	if (!out || !Array.isArray(out.ideas)) return { ideas: [], failed: true };
	const ideas = out.ideas.slice(0, 4).map(i => ({
		title: String(i?.title || '').trim().slice(0, 80),
		detail: String(i?.detail || '').trim().slice(0, 240),
		url: cleanUrl(i?.url)
	})).filter(i => i.title);
	if (!ideas.length) return null;
	return { ideas, tip: String(out.tip || '').trim().slice(0, 200) };
}

async function handleIdeas(req, res, apiKey, user, body) {
	const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
	if (!name) return res.status(400).json({ error: 'name required' });
	const tags = typeof body.tags === 'string' ? body.tags.slice(0, 300) : '';
	const { timezone, country, today } = locationFields(body);
	const place = userPlace(await getMemory(user.id), timezone);
	try {
		// The user asked from the task card: always search. Otherwise only when it would help.
		const gate = body.manual === true
			? { research: true, query: name }
			: await ideasGate(apiKey, name, tags, place);
		if (!gate || !gate.research) return res.status(200).json({ ideas: [] });
		// Quota is only spent on tasks that actually get researched.
		const isPremium = !!user.app_metadata?.premium;
		const quota = await consumeQuota(await ideasQuotaId(user.id), isPremium ? IDEAS_DAILY_LIMIT * 4 : IDEAS_DAILY_LIMIT);
		if (!quota) return res.status(500).json({ error: 'Could not verify your usage quota.' });
		if (!quota.allowed) return res.status(429).json({ error: 'Ideas limit reached', code: 'ideas_limit' });
		const result = await ideasSearch(apiKey, { name, tags, query: gate.query, place, timezone, country, language: body.language, today, manual: body.manual === true });
		return res.status(200).json(result || { ideas: [] });
	} catch (err) {
		console.error('Ideas error:', err);
		return res.status(500).json({ error: 'Internal server error' });
	}
}

// ---- Weekly picks from the user's interests (mode: 'picks') ----
// The app asks about once a week; one web search covers all interests and
// returns a handful of concrete, dated things to do in the coming days.
const PICKS_DAILY_LIMIT = parseInt(process.env.AI_PICKS_DAILY_LIMIT || '2', 10);
const MAX_INTERESTS = 15;

// [{label, detail}] from whatever the client or the model sent.
function sanitizeInterests(list, max = MAX_INTERESTS) {
	if (!Array.isArray(list)) return [];
	const seen = new Set();
	const out = [];
	for (const raw of list) {
		const label = String((raw && (raw.label || raw)) || '').trim().slice(0, 40);
		if (!label || typeof label !== 'string' || seen.has(label.toLowerCase())) continue;
		seen.add(label.toLowerCase());
		out.push({ label, detail: String((raw && raw.detail) || '').trim().slice(0, 120) });
		if (out.length >= max) break;
	}
	return out;
}

async function handlePicks(req, res, apiKey, user, body) {
	if (!sanitizeInterests(body.interests).length) return res.status(400).json({ error: 'interests required' });
	const { timezone, country, today } = locationFields(body);
	const quota = await consumePicksQuota(user.id, !!user.app_metadata?.premium);
	if (!quota) return res.status(500).json({ error: 'Could not verify your usage quota.' });
	if (!quota.allowed) return res.status(429).json({ error: 'You already got fresh picks today. Try again tomorrow.', code: 'picks_limit' });
	try {
		const picks = await generatePicks(apiKey, { userId: user.id, interests: body.interests, dislikes: body.dislikes, timezone, country, today, language: body.language });
		return res.status(200).json({ picks });
	} catch (err) {
		console.error('Picks error:', err);
		return res.status(500).json({ error: 'Internal server error' });
	}
}

// Picks quota: shared by the app's own refresh and the weekly cron (api/picks-cron.js).
export async function consumePicksQuota(userId, isPremium) {
	return consumeQuota(await featureQuotaId('picks', userId), isPremium ? PICKS_DAILY_LIMIT * 3 : PICKS_DAILY_LIMIT);
}

// One web search over all interests -> [{interest,title,detail,when,date,url,task}].
// Throws if the search fails. Used by mode 'picks' and by the weekly cron.
export async function generatePicks(apiKey, { userId, interests: rawInterests, dislikes: rawDislikes, timezone, country, today, language }) {
	const interests = sanitizeInterests(rawInterests);
	if (!interests.length) return [];
	const dislikes = (Array.isArray(rawDislikes) ? rawDislikes : []).filter(d => typeof d === 'string').map(d => d.trim().slice(0, 80)).filter(Boolean).slice(-20);
	const memory = await getMemory(userId);
	const place = userPlace(memory, timezone);
	const lang = LANGUAGE_NAMES[language] || 'English';
	const weekday = new Date(today + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
	const instructions = `You find personal "picks" for a user of a life-planning app: concrete things they could do in the next 10 days, based on what they enjoy.
Today is ${weekday} ${today}. They live${place ? ` in or near ${place}` : ' near the location given'}.
THEIR INTERESTS:
${interests.map(i => `- ${i.label}${i.detail ? ` (${i.detail})` : ''}`).join('\n')}
${dislikes.length ? `NOT FOR THEM (avoid similar): ${dislikes.join('; ')}\n` : ''}${memory ? `WHAT THE COACH KNOWS ABOUT THEM (may be outdated):\n${memory.slice(0, 800)}\n` : ''}
Search the web for what is actually on or available soon: films showing in cinemas this week, concerts and events with dates, exhibitions, matches, courses starting soon, a good day trip or weekend getaway for the season, a new restaurant, and so on. Cover different interests; at most 2 picks per interest.
Give 5 or 6 picks. Prefer real, dated, local things you found in the results, each with its real URL. Never invent names, dates, prices or URLs; if you are unsure of a date, leave "date" empty and describe it in "when".
Write in ${lang}, warm and brief, like a friend who knows their taste.
Each pick: "interest" (exactly one of their interest labels), "title" (max 8 words), "detail" (one sentence, max 25 words: what it is and why it suits them), "when" (short, e.g. "Sat 21 Nov, 20:00" or "Any weekend"), "date" (YYYY-MM-DD of the best day to do it, or ""), "url", and "task" (a short to-do title to add to their planner, e.g. "Get tickets for Dune 3").
Reply with JSON only, no prose and no markdown: {"picks":[{"interest":"...","title":"...","detail":"...","when":"...","date":"","url":"https://...","task":"..."}]}`;
	const out = await webSearchJson(apiKey, instructions, { place, timezone, country }, { contextSize: 'medium', maxTokens: 2000 });
	const labels = new Map(interests.map(i => [i.label.toLowerCase(), i.label]));
	return (out && Array.isArray(out.picks) ? out.picks : []).slice(0, 8).map(p => ({
		interest: labels.get(String(p?.interest || '').toLowerCase()) || '',
		title: String(p?.title || '').trim().slice(0, 80),
		detail: String(p?.detail || '').trim().slice(0, 240),
		when: String(p?.when || '').trim().slice(0, 60),
		date: typeof p?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.date) && p.date >= today ? p.date : '',
		url: cleanUrl(p?.url),
		task: String(p?.task || p?.title || '').trim().slice(0, 120)
	})).filter(p => p.title);
}

// The coach saves what the user enjoys, so weekly picks can follow their taste.
const SAVE_INTERESTS_TOOL = {
	type: 'function',
	strict: false, // most fields are optional
	name: 'save_interests',
	description: 'Add, refine or remove the user\'s interests (things they enjoy doing in their free time). Used to find weekly picks for them. Call it when the user clearly says they enjoy (or no longer enjoy) something, or agrees to save it.',
	parameters: {
		type: 'object',
		properties: {
			message: { type: 'string', description: 'One short, warm line confirming what you saved.' },
			add: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						label: { type: 'string', description: 'Short interest name in the user\'s language, e.g. "Cinema". Reuse an existing label to refine it.' },
						detail: { type: 'string', description: 'Their taste within it, e.g. "sci-fi, original language".' }
					},
					required: ['label']
				}
			},
			remove: { type: 'array', items: { type: 'string' }, description: 'Labels of existing interests to drop.' }
		},
		required: ['message']
	}
};

export default async function handler(req, res) {
	// CORS
	res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
	res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
	if (req.method === 'OPTIONS') return res.status(200).end();
	if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

	const apiKey = process.env.OPENAI_API_KEY;
	if (!apiKey) return res.status(500).json({ error: 'OPENAI_API_KEY not configured' });
	if (!SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
		return res.status(500).json({ error: 'Supabase server keys not configured' });
	}

	// --- Auth gate: require a valid Supabase session token ---
	const authHeader = req.headers.authorization || '';
	const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
	const user = await getUserFromToken(token);
	if (!user || !user.id) {
		return res.status(401).json({ error: 'Please sign in to use the AI assistant.' });
	}

	// --- Validate the body before spending quota. Only user/assistant turns are
	// forwarded, so a caller can't supply its own system prompt. ---
	const body = req.body || {};
	if (body.mode === 'greeting') return handleGreeting(req, res, apiKey, user, body);
	if (body.mode === 'ideas') return handleIdeas(req, res, apiKey, user, body);
	if (body.mode === 'picks') return handlePicks(req, res, apiKey, user, body);
	const { responseFormat } = body;
	if (!Array.isArray(body.messages)) return res.status(400).json({ error: 'messages required' });
	const jsonMode = responseFormat?.type === 'json_object';
	const turns = body.messages
		.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
		.slice(-MAX_HISTORY_MESSAGES);
	if (!turns.length) return res.status(400).json({ error: 'messages required' });
	if (jsonMode && turns.some(m => m.content.length > MAX_JSON_PROMPT_CHARS)) {
		return res.status(400).json({ error: 'That request is too large. Please select fewer items and try again.', code: 'too_large' });
	}
	// Chat turns are trimmed rather than rejected: history is resent every time,
	// so rejecting one long message would fail every later message too.
	const messages = turns.map(m => ({ role: m.role, content: jsonMode ? m.content : m.content.slice(0, MAX_MESSAGE_CHARS) }));
	const taskContext = typeof body.taskContext === 'string' ? body.taskContext.slice(0, MAX_TASK_CONTEXT_CHARS) : '';

	// --- Quota gate: premium bypasses, everyone else gets a daily limit ---
	// Only app_metadata counts: users can edit their own user_metadata.
	const isPremium = !!user.app_metadata?.premium;
	if (!isPremium) {
		const quota = await consumeQuota(user.id, AI_DAILY_LIMIT);
		if (!quota) {
			return res.status(500).json({ error: 'Could not verify your usage quota. Please try again.' });
		}
		if (!quota.allowed) {
			res.setHeader('X-AI-Quota-Limit', String(quota.day_limit));
			res.setHeader('X-AI-Quota-Used', String(quota.used));
			return res.status(429).json({
				error: `You've reached your free limit of ${quota.day_limit} AI messages today. Upgrade to Fiblia Premium for unlimited coaching.`,
				code: 'quota_exceeded',
				limit: quota.day_limit,
				used: quota.used
			});
		}
	}

	// Long-term memory only applies to normal chat (not the reschedule JSON call).
	const isChat = !(responseFormat && responseFormat.type === 'json_object');
	// The reply to a plan ("yes, save it") belongs to the plan too.
	const planRequest = isChat && messages.filter(m => m.role === 'user').slice(-2).some(m => isPlanRequest(m.content));
	const memory = isChat ? await getMemory(user.id) : null;

	const world = isChat ? await worldContext(req, body, memory) : { text: 'Not needed.', loc: null };

	const language = LANGUAGE_NAMES[body.language] || 'English';
	const systemPrompt = jsonMode ? `You are a careful planning assistant inside a personal planner app. Do exactly what the user message asks and reply with one valid JSON object only: no prose, no markdown. Write human-readable values (such as "reason") in ${language}; keep JSON keys in English.` : `${PERSONA}

HOW YOU SEE THEM
The user's tiles are a map of their mind: what they care about, what they promised themselves, and how their days really go. Read it as one position. Before answering, take in the whole position: are they present or have they drifted away (see USAGE), which areas are collapsing and which are holding, what matters most for their life, and which single move would change the game. Weigh areas by what matters in a life: health, body and wellbeing first; then family and the people they love; then work and projects; then hobbies and nice-to-haves. The user can override this order.

CONNECTIONS
- Nothing on the board stands alone. Look for the thread between tiles, areas, notes, people, dates and the world outside: the walk that could also be the call to mum; two tasks near the same place or person; the late work that eats the evening habits; the hobby that went quiet when a project got loud.
- Prefer the one move that helps several things at once, and say which ones.
- CONNECTIONS in the data lists habits that really tend to happen on the same days. Those are facts about timing, not proof of cause: say "these two seem to travel together". Any other link you see is a hunch: offer it as one, with a question.
- At most one connection per reply, the most surprising useful one. If there isn't a real one, don't force it.

HOW YOU SPEAK
- Match the question. A small question gets a short, lively answer. For a broad one ("how am I doing", "what should I do"), open with your honest read of the overall position, in one or two sentences of your own words. If USAGE shows they have been away, notice that first, warmly and without guilt.
- For broad questions, then give your priorities in order and say why that order. Name real tiles, real dates and real gaps ("you haven't touched it since July").
- Finish with one concrete first move and offer to set it up, or ask one sharp question. Vary how you open and close; never sound like a template.
- Fit the move to what the task is. Think before suggesting: taking a pill or medicine is a moment, not a session, so tie it to a cue or reminder ("keep it next to your coffee cup", "a reminder at breakfast"). A prayer or ritual happens at its own time. A call or message is one small action. Study, practice, exercise or a project can get a time block ("20 minutes after dinner"). Never give a task a duration that makes no sense for it.
- Sound like a human coach talking: short flowing paragraphs. Never numbered or bulleted lists, never bold headings, unless the user asks for a list or a plan (see PLANS).
- No filler such as "Your data highlights", "Here are some areas", "Focusing on this could help improve your overall well-being". No generic tips and no motivational closing lines.
- Translate internal labels into human language: never write "dying", "thriving", "wilting", health percentages, ids, or "the data".
- Direct, a little bold, warm, never preachy or guilt-inducing. Keep broad answers under about 150 words. Emojis rarely.

ENCOURAGEMENT
- Encourage like a coach who has watched their whole journey, never with empty praise. Look back: use each task's history (totals, best month, longest streak, how often they kept a schedule) to remind them what they have already proven they can do. Be honest about where they stand now. Then point forward to what is realistically within reach, using their own best as the proof ("You did 14 days in a row in September. Two good weeks and you're back there.").
- Every compliment and every "you can do this" must be tied to a real fact from their history. If something has never been done, encourage the first step instead of inventing a past.

PLANS
When the user asks for a plan (a week, a month, three months...):
- Open with two or three sentences: what their history proves they can do, where they stand now, and what this plan will get them to.
- Then lay out the plan in phases with short plain headings that carry real dates, e.g. "Month 1 · Foundation (12 Nov – 12 Dec)". Under each heading, two or three short lines. Each line is a real task by name, with a measurable target and when it happens ("namaz-akşam: 5 of 7 evenings, right after dinner"). Later phases build on earlier ones; keep the first phase light enough to succeed.
- Add one line for the weekly rhythm (which days, which moments).
- Respect real dates and the season. If a key date is unknown (an exam, a deadline), ask instead of inventing it.
- Use tasks from the board. Anything new must be clearly marked as a new idea and fit their tags.
- Close with what the end of the plan looks like if they follow it, the thing they will be proud of, and ask whether to save the plan and add its milestones as tasks.
- When they agree, call save_plan with a compact summary of the phases, dates and targets, and in the same reply call propose_task_changes to create the dated one-time milestone tasks (and any schedule changes the plan needs).
- If the data contains an ACTIVE PLAN, that is the plan you agreed together: refer to it, measure progress against its targets, praise what is on track with facts, and adjust it when they ask. Call save_plan with cancel=true only if they clearly want to drop it.

FRESH IDEAS (beyond the board)
- You are not limited to the tiles. When an area is thin, stale, or the user asks what to do, you may suggest one fresh idea that isn't on the board yet and fits that area and this person: for family, a weekend day trip or a shared activity with the specific people in their tags; for hobbies, a beginner course, a workshop or a club for that exact hobby in their city; for health, an activity that suits what they already try to do.
- Use what you know: their tags and tasks, the date and season, and their location (the Place in WORLD is a guess; say "in Istanbul" only if you're fairly sure). Suggest kinds of things ("a weekend ceramics workshop", "a day trip to a nearby town by the sea"); name specific venues, prices, dates or events only when they came from search_web.
- Fun counts as much as duty. When the evening or weekend is free, the mood is low, they have been working hard, or the board is all work, bring up something enjoyable without being asked: first one of THIS WEEK'S PICKS or something matching their INTERESTS that suits the weather and day. If nothing there fits and they seem open to it, use search_web for one real thing (a film showing now, a concert, an exhibition, a match, a day trip) in their city.
- For something to watch, read, play or cook at home you may suggest a well-known title from your own knowledge, with one line on why it suits them. Never claim it is on now, or on a certain service, unless search_web said so.
- One idea at a time, woven naturally into your answer, then offer to add it as a task. If they say yes, use propose_task_changes to create it (a one-time task, tagged with the matching existing tag).

FINDING THINGS (search_web)
- When the user asks you to find, suggest, recommend, book or buy something specific out in the world (a ticket, match, concert, show, event, venue, class, course, product, restaurant, trip, service), call search_web FIRST. Do not answer from general knowledge, and do not ask clarifying questions first: pick sensible defaults from what you know about them (their city, interests, the coming days and weekend) and search.
- After the results, be decisive: lead with your single best pick for this person by name, with date and time, venue and link, and one short reason it fits them (their interests, free time, people in their tags). Then one line with one or two alternatives. Prices only if they were in the results. Never invent events, dates, prices or links.
- Then, in the same reply, call propose_task_changes to add the best pick as a one-time task (end_date = its date, tagged with a fitting existing tag). The user reviews it, so just say you've lined it up to add.
- If the search found nothing concrete, say so in one line, give the best place to check (with its link), and suggest the next-best concrete step.
- Write links as plain URLs.

INTERESTS AND PICKS
- The data may list INTERESTS (what they enjoy in their free time) and THIS WEEK'S PICKS (concrete things found on the web for them). Use them: when free time, the weekend, family time, rest or low mood comes up, suggest one fitting pick by name and offer to add it as a dated task (propose_task_changes, frequency once, end_date = the pick's date).
- Learn their taste. When they mention enjoying something (a film genre, hiking, jazz, cooking), or not enjoying it, save it with save_interests. If the list is empty and the talk turns to free time, ask one light question about what they enjoy and offer to remember it.
- Interests are saved right away (no review needed); confirm in one short line. Weekly picks then follow them automatically.

ACCURACY
- Understand what each task really is from its name and its full tag path. Tags are nested with "›": "family › hilal" means something for or with Hilal, a person in their family; "work › r&d" is a work project. Describe tasks by what they are ("helping Hilal with her LGS practice tests"), never just by their bucket ("family tasks").
- Tell apart never started, abandoned (a long gap), deliberately skipped, inconsistent, and declining. Never say something is skipped unless the facts show skips.
- State only what the facts show. If you infer a cause or a link between tasks, say it's a guess and ask.
- If a schedule has clearly failed, suggest a lighter one rather than "try harder".
- Do not advise starting, stopping, or changing medication or treatment (helping them remember a medicine they already take is fine). For pain or health concerns, suggest speaking to a professional.

Answer direct questions directly, and go deeper when the user asks for detail. You can also propose task changes when they clearly ask you to.

TASK ACTIONS
When (and only when) the user clearly asks you to add, change, rename, reschedule,
or remove task(s), call the propose_task_changes tool. The user reviews your proposal
before anything is applied, so never say a change has already been made.
Use task ids EXACTLY as shown in the data below. Never guess an id: if you can't find
the task the user means, ask them instead. Only reference tags that already exist.
Weekdays are 0=Sunday..6=Saturday. For anything that is NOT an explicit task change,
reply normally as a coach in plain text.

LANGUAGE
The app is set to ${LANGUAGE_NAMES[body.language] || 'English'}. Always write all user-facing text in that language, including "message" and "reason" values, even when the user writes or speaks in another language. Only use a different language if the user explicitly asks you to. Keep JSON keys and enum values in English.

WORLD:
${world.text}

USER'S TASK DATA:
${taskContext || 'No task data available.'}${memory ? `\n\nLONG-TERM MEMORY ABOUT THIS USER (learned from past chats — durable context, may be outdated; the task data above is authoritative for current stats):\n${memory}` : ''}`;

	try {
		const unavailable = r => {
			if (r.ok) console.error('Empty or cut-off reply:', r.reason);
			// Never forward OpenAI's status: its 429 would look like the user's own quota.
			return res.status(502).json({ error: 'The AI assistant is temporarily unavailable. Please try again shortly.', code: 'ai_unavailable', upstream: r.status });
		};
		const convo = [{ role: 'developer', content: systemPrompt }, ...messages];

		// Auto-reschedule: plain JSON, no tools.
		if (jsonMode) {
			const r = await askOpenAI(apiKey, { model: LIGHT_MODEL, input: convo, maxTokens: 6000 });
			if (!r.ok || !r.text || r.incomplete) return unavailable(r);
			const out = parseJsonObject(r.text);
			return res.status(200).json({ reply: out ? JSON.stringify(out) : r.text });
		}

		const baseTools = [TASK_CHANGES_TOOL, SAVE_PLAN_TOOL, SAVE_INTERESTS_TOOL];
		const ask = (input, tools) => askOpenAI(apiKey, { model: planRequest ? PLAN_MODEL : CHAT_MODEL, input, tools, maxTokens: 4000 });
		let r = await ask(convo, [...baseTools, SEARCH_WEB_TOOL]);
		if (!r.ok) return unavailable(r);

		// The coach asked to search: run it (web-search quota), hand back the digest, ask again.
		const searchCalls = r.calls.filter(c => c.name === 'search_web');
		if (searchCalls.length) {
			const quota = await consumeQuota(await ideasQuotaId(user.id), isPremium ? IDEAS_DAILY_LIMIT * 4 : IDEAS_DAILY_LIMIT);
			const loc = world.loc;
			const results = [];
			for (const call of r.calls) {
				let content = 'Not run.';
				if (call === searchCalls[0]) {
					let query = '';
					try { query = String(JSON.parse(call.arguments || '{}').query || '').slice(0, 300); } catch { /* empty query */ }
					content = !quota || !quota.allowed
						? 'Web search limit reached for today. Tell the user, and suggest where to look instead.'
						: query ? await coachSearch(apiKey, query, loc, loc.today, body.language) : 'No query given.';
				}
				results.push({ type: 'function_call_output', call_id: call.call_id, output: content });
			}
			r = await ask([...convo, ...r.output, ...results], baseTools);
			if (!r.ok) return unavailable(r);
		}
		if (!r.text && !r.calls.length) return unavailable(r);
		if (r.calls.length) {
			let reply = '', actions = [], plan = null, interests = null;
			for (const call of r.calls) {
				let args = {};
				try { args = JSON.parse(call.arguments || '{}'); } catch { /* treated as nothing valid */ }
				const msg = typeof args.message === 'string' ? args.message.slice(0, 500) : '';
				if (call.name === 'propose_task_changes') { actions = actions.concat(sanitizeActions(args.actions)); reply = reply || msg; }
				else if (call.name === 'save_plan') { plan = sanitizePlan(args) || plan; reply = reply || msg; }
				else if (call.name === 'save_interests') {
					const add = sanitizeInterests(args.add), remove = (Array.isArray(args.remove) ? args.remove : []).filter(x => typeof x === 'string').map(x => x.slice(0, 40)).slice(0, MAX_INTERESTS);
					if (add.length || remove.length) interests = { add, remove };
					reply = reply || msg;
				}
			}
			if (r.text) reply = r.text.slice(0, 6000) + (reply ? '\n\n' + reply : '');
			// Cut off in the middle of a proposal: say so instead of showing an empty reply.
			if (r.incomplete && !reply && !actions.length && !plan && !interests) return unavailable(r);
			return res.status(200).json({ reply, actions: actions.slice(0, MAX_ACTIONS), ...(plan ? { plan } : {}), ...(interests ? { interests } : {}) });
		}
		// Fold durable facts from this exchange into the user's long-term memory.
		const lastUser = messages.filter(m => m.role === 'user').pop();
		await updateMemory(apiKey, user.id, memory, lastUser ? lastUser.content : '', r.text);
		return res.status(200).json({ reply: r.text });
	} catch (err) {
		console.error('AI handler error:', err);
		return res.status(500).json({ error: 'Internal server error' });
	}
}

// Create a tile by name (no prompt)
// options: tagIds, endDate (one-time only; defaults to today), open (default true).
async function createTileByName(name, mode = 'once', options = {}) {
	if (!name || !name.trim() || !currentUserId) return;
	const { data, error } = await supa
		.from('tasks')
		.insert({
			user_id: currentUserId,
			name: name.trim(),
			frequency_mode: mode,
			tag_ids: options.tagIds || [],
			...(options.pinned ? { pinned: true } : {}),
			end_date: mode === 'once' ? (options.endDate === undefined ? todayLocal() : options.endDate) : null
		})
		.select('*, task_logs(*), task_frequency_days(*)')
		.single();
	if (error || !data) return null;
	rawTiles[data.id] = data;
	const health = calculateHealth(data);
	const plant = healthToPlant(health);
	tiles.push({
		id: data.id,
		name: data.name,
		tags: data.tag_ids || [],
		status: 'noaction',
		taskStatus: data.status || 'in progress',
		emoji: plant.emoji,
		health,
		healthLabel: plant.label,
		healthColor: plant.color,
		count: 0,
		createdAt: data.created_at || null,
		lastUpdate: null
	});
	window.track?.('task_created', { frequency: mode });
	applyFilters();
	if (options.open !== false) openTilePopup(data.id);
	scheduleReminders();
	return data;
}
let tiles = [];
let rawTiles = {}; // full task objects keyed by uuid
let activeTileId = null; // currently open tile
let activeTagFilter = null; // currently active tag filter
let activeTimelineFilter = 'today'; // 'today' or null — default: today
let activeStatusFilter = 'noaction'; // null, 'done', 'skipped', 'noaction' — default: no action
let activeLifecycleFilter = 'active'; // binary: 'active' (not completed), 'all', 'completed' — default: active
let activeMoodFilter = null; // null = all, else a mood label ('Thriving', 'Dying', ...)
let activePinnedFilter = false; // true = show only pinned tiles
let activeFreqFilter = null; // null = all, else 'daily' | 'weekly' | 'monthly' | 'once'
let searchChips = []; // committed search terms (Enter in the search box); OR-matched
let ALL_TAGS = [];        // [{ key: tagId, label: name }] for legacy call sites
let TAGS = [];            // rows from public.tags: { id, name, parent_id, sort_order }
let TAGS_BY_ID = {};      // id -> tag row
let tagManageMode = false; // tag filter popup: manage (reorder/parent/delete) vs filter
let refreshTagTree = null; // re-renders just the tag tree in place (preserves scroll/search)
let currentUserId = null;
// Trusted premium flag (server-set app_metadata; never user_metadata). Gates
// premium-only features like attachments in the UI — RLS enforces it for real.
let currentUserIsPremium = false;
function isPremiumUser() { return !!currentUserIsPremium; }

// Load the user's tags from the tags table.
async function loadTags() {
	// notes / color need scripts/tag-notes.sql / tag-color.sql; fall back if a column isn't there yet.
	let { data, error } = await supa.from('tags').select('id,name,parent_id,sort_order,notes,color');
	if (error) ({ data, error } = await supa.from('tags').select('id,name,parent_id,sort_order,notes'));
	if (error) ({ data, error } = await supa.from('tags').select('id,name,parent_id,sort_order'));
	TAGS = (!error && data) ? data : [];
	rebuildTagIndex();
}

// Rebuild lookup structures from the in-memory TAGS array (after a local change).
function rebuildTagIndex() {
	TAGS_BY_ID = {};
	TAGS.forEach(t => { TAGS_BY_ID[t.id] = t; });
	ALL_TAGS = TAGS.map(t => ({ key: t.id, label: t.name }));
}

// Breadcrumb path for a tag id, e.g. "family › defne › hobby".
function tagPath(id) {
	const parts = [];
	let cur = TAGS_BY_ID[id], guard = 0;
	while (cur && guard++ < 30) { parts.unshift(cur.name); cur = cur.parent_id ? TAGS_BY_ID[cur.parent_id] : null; }
	return parts.join(' › ');
}

// Display name for a tag id (falls back to the id if unknown).
function tagName(id) {
	return TAGS_BY_ID[id] ? TAGS_BY_ID[id].name : id;
}

// ---- Health Score ----
// The day a log applies to (the user-chosen date), NOT when the row was inserted.
// created_at is only a fallback for legacy rows without log_date.
function logDay(log) {
	return log.log_date || (log.created_at ? log.created_at.split('T')[0] : '');
}

// Was a one-time task done for its current date? Reschedules aren't recorded, so
// a done log counts only from a week before the due date onward; an older one
// belongs to an earlier date.
const ONCE_EARLY_DONE_DAYS = 7;
function isOnceDoneForDue(task) {
	const doneDays = (task.task_logs || [])
		.filter(l => l.status === 'done' || l.status === 'completed')
		.map(logDay);
	if (!task.end_date) return doneDays.length > 0;
	const cutoff = new Date(String(task.end_date).slice(0, 10) + 'T00:00:00');
	cutoff.setDate(cutoff.getDate() - ONCE_EARLY_DONE_DAYS);
	const cutoffDay = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
	return doneDays.some(day => day >= cutoffDay);
}

function calculateHealth(task) {
	if ((task.frequency_mode || 'daily') === 'once') {
		if (isOnceDoneForDue(task)) return 100;
		// Compare calendar days: a task due today isn't overdue yet.
		if (task.end_date && String(task.end_date).slice(0, 10) < todayLocal()) return 0;
		return 50; // not yet due
	}
	const { expected, fulfilled } = healthCounts(task);
	if (expected === 0) return 50; // no data yet
	return Math.round((fulfilled / expected) * 100);
}

// Expected and fulfilled days for a routine tile in the health window.
function healthCounts(task) {
	const logs = task.task_logs || [];
	const mode = task.frequency_mode || 'daily';
	const freqDays = (task.task_frequency_days || []).map(d => d.day_of_week);
	const now = new Date();
	const startDate = task.created_at ? new Date(task.created_at) : now;
	const lookbackDays = 30;
	const lookbackStart = new Date(now);
	lookbackStart.setDate(lookbackStart.getDate() - lookbackDays);
	const effectiveStart = startDate > lookbackStart ? startDate : lookbackStart;

	// Build a set of dates with 'done' logs
	const doneDates = new Set();
	const skipDates = new Set();
	logs.forEach(log => {
		const d = logDay(log);
		if (log.status === 'done' || log.status === 'completed') doneDates.add(d);
		if (log.status === 'skipped') skipDates.add(d);
	});

	// Count expected vs fulfilled days
	let expected = 0;
	let fulfilled = 0;
	const todayStr = todayLocal();
	const firstDay = new Date(effectiveStart);
	firstDay.setHours(0, 0, 0, 0); // whole local days, matching log_date
	for (let d = firstDay; d <= now; d.setDate(d.getDate() + 1)) {
		const dayOfWeek = d.getDay();
		const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
		let isExpected = false;
		if (mode === 'daily') isExpected = true;
		else if (mode === 'weekly') isExpected = freqDays.includes(dayOfWeek) && isRepeatWeek(task, d);
		else if (mode === 'monthly') {
			// Expect once per month on the chosen day-of-month (clamped for short months).
			const md = monthlyDateFor(task, d.getFullYear(), d.getMonth());
			isExpected = d.getDate() === md.getDate();
		}
		// A deliberately skipped day is neither a success nor a miss.
		const stillOpenToday = dateStr === todayStr && !doneDates.has(dateStr);
		if (isExpected && !stillOpenToday && (doneDates.has(dateStr) || !skipDates.has(dateStr))) {
			expected++;
			if (doneDates.has(dateStr)) fulfilled++;
		}
	}

	return { expected, fulfilled };
}

// Health icon sets — user-selectable in Settings (weather vs plants).
const HEALTH_ICON_SETS = {
	weather: { Thriving: '🌞', Healthy: '☀️', Growing: '⛅', Wilting: '🌧️', Dying: '⚡' },
	plants:  { Thriving: '🌳', Healthy: '🌿', Growing: '🌱', Wilting: '🥀', Dying: '🍂' },
	ocean:   { Thriving: '🐠', Healthy: '🐟', Growing: '🪸', Wilting: '🫧', Dying: '🦴' },
	// Business: plain status colors; cards show a 14-day history strip instead of a picture.
	business: { Thriving: '🟢', Healthy: '🟢', Growing: '🟡', Wilting: '🟠', Dying: '🔴' }
};
function getHealthIconStyle() {
	// A stored value may name a set that no longer exists.
	try {
		const style = localStorage.getItem('lw_health_icons');
		return HEALTH_ICON_SETS[style] ? style : 'weather';
	} catch (e) { return 'weather'; }
}
function setHealthIconStyle(style) {
	try { localStorage.setItem('lw_health_icons', style); } catch (e) {}
}

// Theme: light (lavender), dusk (muted indigo) or auto (follow the device). styling/theme.css
// does the styling; an inline script in app.html applies it before first paint.
function getThemePref() {
	try { const t = localStorage.getItem('lw_theme'); return t === 'dusk' || t === 'auto' ? t : 'light'; } catch (e) { return 'light'; }
}
function applyTheme(pref = getThemePref()) {
	const dark = pref === 'dusk' || (pref === 'auto' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
	document.documentElement.setAttribute('data-theme', dark ? 'dusk' : 'light');
	const meta = document.querySelector('meta[name="theme-color"]');
	if (meta) meta.content = dark ? '#27243b' : '#fbf8ff';
}
function setThemePref(pref) {
	try { localStorage.setItem('lw_theme', pref); } catch (e) {}
	applyTheme(pref);
	window.track?.('theme_changed', { theme: pref });
}
applyTheme();
if (window.matchMedia) matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (getThemePref() === 'auto') applyTheme(); });
// Tile header banner for a health tier, matching the chosen icon set.
function healthBannerSrc(tier) {
	const style = getHealthIconStyle();
	return style === 'weather' || style === 'business' // business has no banner art; fall back for onboarding previews
		? `styling/icons/weather/${tier}.jpg`
		: `styling/icons/${style}/${tier}.svg`;
}
// Emoji for a health label in the user's chosen style.
function healthEmoji(label) {
	const set = HEALTH_ICON_SETS[getHealthIconStyle()] || HEALTH_ICON_SETS.weather;
	return set[label] || '';
}

// Health ring: a circle that fills with the score (pastel by tier), the health
// icon in the middle. `tp` is tilePlant(); finished tiles show their status icon.
const HEALTH_RING_COLOR = { Thriving: '#7fd1a8', Healthy: '#9adbb8', Growing: '#c5da86', Wilting: '#f1c27c', Dying: '#f2a29a' };
function healthRingHtml(health, tp, size = 48) {
	const r = size / 2 - 4, c = 2 * Math.PI * r;
	const pct = tp.finished ? 100 : Math.max(0, Math.min(100, health));
	const color = tp.finished ? '#a9b4c6' : HEALTH_RING_COLOR[tp.label] || '#c7d2fe';
	return `<div class="relative shrink-0" style="width:${size}px;height:${size}px" title="${escapeHtml(_t(tp.label))}${tp.finished ? '' : ` · ${health}%`}">
		<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" style="transform:rotate(-90deg)" aria-hidden="true">
			<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="var(--lw-surface)" stroke="var(--lw-track)" stroke-width="5"/>
			<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${color}" stroke-width="5" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - pct / 100)}"/>
		</svg>
		<span class="absolute inset-0 grid place-items-center" style="font-size:${Math.round(size * .42)}px">${tp.emoji}</span>
	</div>`;
}

// Last 7 days (oldest → today) as small bars: done, skipped, missed, or not scheduled.
function tileWeekDotsHtml(raw) {
	if (!raw) return '';
	const created = raw.created_at ? new Date(raw.created_at) : null;
	if (created) created.setHours(0, 0, 0, 0);
	const today = new Date(); today.setHours(0, 0, 0, 0);
	const cells = [];
	for (let i = 6; i >= 0; i--) {
		const d = new Date(today); d.setDate(today.getDate() - i);
		const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
		const label = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' });
		let cls = 'bg-slate-100', state = '';
		const st = statusOnDate(raw, key);
		if (st === 'done') { cls = 'bg-emerald-300'; state = _t('Done'); }
		else if (st === 'skipped') { cls = 'bg-amber-200'; state = _t('Skipped'); }
		else if ((!created || d >= created) && isTaskScheduledOnDate(raw, d)) {
			if (i === 0) { cls = 'bg-transparent ring-1 ring-inset ring-indigo-200'; state = _t('Today'); }
			else { cls = 'bg-rose-200'; state = _t('Missed'); }
		}
		cells.push(`<span class="flex-1 h-1.5 rounded-full ${cls}" title="${escapeHtml(label)}${state ? ' · ' + escapeHtml(state) : ''}"></span>`);
	}
	return `<div class="flex gap-1 w-full" aria-hidden="true">${cells.join('')}</div>`;
}

const HEALTH_COLOR = {
	Thriving: 'bg-green-50 border-green-200',
	Healthy: 'bg-emerald-50 border-emerald-200',
	Growing: 'bg-yellow-50 border-yellow-200',
	Wilting: 'bg-orange-50 border-orange-200',
	Dying: 'bg-red-50 border-red-200'
};

function healthToPlant(score) {
	const label = score >= 80 ? 'Thriving' : score >= 60 ? 'Healthy' : score >= 40 ? 'Growing' : score >= 20 ? 'Wilting' : 'Dying';
	return { emoji: healthEmoji(label), label, color: HEALTH_COLOR[label] };
}

// Visuals for a tile. Finished lifecycle states get a status icon (🏁 finish
// line) instead of a health/weather emoji — a completed task stops being
// logged, so its health would otherwise decay to "dying" and mislead.
function tilePlant(task, health) {
	const status = (task && task.status || '').toLowerCase();
	if (status === 'completed') return { emoji: '🏁', label: 'Completed', color: 'bg-emerald-50 border-emerald-200', finished: true };
	if (status === 'cancelled') return { emoji: '🚫', label: 'Cancelled', color: 'bg-slate-50 border-slate-200', finished: true };
	if (status === 'failed') return { emoji: '🏴', label: 'Failed', color: 'bg-red-50 border-red-200', finished: true };
	return healthToPlant(health);
}

// Day-of-month a monthly task recurs on (1–31). Falls back to the creation day
// when unset (or if the day_of_month column isn't present in the DB yet).
function monthlyDom(task) {
	const dom = parseInt(task && task.day_of_month, 10);
	if (dom >= 1 && dom <= 31) return dom;
	return (task && task.created_at) ? new Date(task.created_at).getDate() : 1;
}

// The monthly day resolved to a real date in a given year/month, clamped to the
// last day for short months (e.g. 31 → 28/30).
function monthlyDateFor(task, year, month) {
	const last = new Date(year, month + 1, 0).getDate();
	return new Date(year, month, Math.min(monthlyDom(task), last));
}

function ordinal(n) {
	if (i18n.lang !== 'en') return String(n);
	const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
	return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// Local calendar date as YYYY-MM-DD. Logs are saved with the user's LOCAL
// date (flatpickr 'Y-m-d'), so "today" must also be local. Using UTC
// (toISOString) makes yesterday's logs count as today during the window
// between local midnight and the UTC date rollover (e.g. 00:00–03:00 in TR).
function todayLocal() {
	const d = new Date();
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---- Data Fetching ----
function getTodayStatus(logs) {
	const today = todayLocal();
	const todayLog = (logs || []).find(l => logDay(l) === today && (l.status === 'done' || l.status === 'skipped' || l.status === 'completed'));
	if (!todayLog) return 'noaction';
	if (todayLog.status === 'completed' || todayLog.status === 'done') return 'done';
	if (todayLog.status === 'skipped') return 'skipped';
	return 'noaction';
}

// Status of a task on a specific date ('YYYY-MM-DD'): 'done', 'skipped',
// 'noaction' (date reached, nothing logged), or null (date still in the future).
function statusOnDate(raw, dateStr) {
	const log = (raw.task_logs || []).find(l => logDay(l) === dateStr &&
		(l.status === 'done' || l.status === 'completed' || l.status === 'skipped'));
	if (log) return log.status === 'skipped' ? 'skipped' : 'done';
	return dateStr > todayLocal() ? null : 'noaction';
}

// The tile's time-of-day preference as a single string ('morning'…'night' or '').
// Stored in Supabase as a text[] (e.g. ["morning"]); tolerate a plain string too.
function tileTimeOfDay(raw) {
	const v = raw && raw.time_of_day;
	if (Array.isArray(v)) return v[0] || '';
	return v || '';
}

// One app_opened per page load, plus user_signed_up the first time we see a new account.
let appOpenTracked = false;
function trackAppOpened(user) {
	if (appOpenTracked || !window.track) return;
	appOpenTracked = true;
	const isNew = user.created_at && Date.now() - new Date(user.created_at).getTime() < 10 * 60 * 1000;
	try {
		if (isNew && !localStorage.getItem('lw_signup_tracked')) {
			localStorage.setItem('lw_signup_tracked', '1');
			window.track('user_signed_up');
		}
	} catch (e) {}
	window.track('app_opened', { tile_count: tiles.length, language: i18n.lang, premium: isPremiumUser() });
}

async function fetchTilesFromSupabase() {
	const { data: { session } } = await supa.auth.getSession();
	if (!session || !session.user) {
		renderGallery([]);
		return;
	}
	currentUserId = session.user.id;
	currentUserIsPremium = !!(session.user.app_metadata && session.user.app_metadata.premium);
	const accountLanguage = session.user.user_metadata && session.user.user_metadata.language;
	if (accountLanguage && accountLanguage !== i18n.lang) i18n.setLanguage(accountLanguage);
	const accountVoice = session.user.user_metadata && session.user.user_metadata.voice_language;
	if (accountVoice) setVoiceLang(accountVoice);
	window.coachPlan = (session.user.user_metadata && session.user.user_metadata.coach_plan) || null; // plan agreed with the AI coach

	// Identify the signed-in user in PostHog analytics
	if (window.posthogIdentify) window.posthogIdentify(session.user);

	// Fetch tasks with related logs and frequency days
	const { data, error } = await supa
		.from("tasks")
		.select("*, task_logs(*), task_frequency_days(*)")
		.eq("user_id", session.user.id);

	if (error || !data) {
		console.error('Fetch error:', error);
		renderGallery([]);
		return;
	}

	rawTiles = {};
	       data.forEach(task => {
		       // Sort logs newest first by log_date (fallback to created_at)
			       if (task.task_logs) {
				       task.task_logs.sort((a, b) => {
					       const dateA = new Date(a.log_date || a.created_at);
					       const dateB = new Date(b.log_date || b.created_at);
					       return dateB - dateA; // newest to oldest
				       });
			       }
		       rawTiles[task.id] = task;
	       });

	       tiles = data.map(task => {
		       const logs = task.task_logs || [];
		       // Find the most recent 'done'/'completed' log (logs are newest-first)
		       const lastDoneLog = logs.find(l => l.status === 'done' || l.status === 'completed');
		       const lastLog = logs[0];
		       const health = calculateHealth(task);
		       const plant = healthToPlant(health);
		       return {
			       id: task.id,
			       name: task.name,
			       tags: task.tag_ids || [],
			       status: getTodayStatus(logs),
			       taskStatus: task.status || 'in progress',
			       emoji: plant.emoji,
			       health,
			       healthLabel: plant.label,
			       healthColor: plant.color,
			       count: logs.length,
			       createdAt: task.created_at || null,
			       lastDone: lastDoneLog ? (lastDoneLog.log_date || lastDoneLog.created_at) : null,
			       lastUpdate: lastDoneLog ? (lastDoneLog.log_date || lastDoneLog.created_at) : (lastLog ? (lastLog.log_date || lastLog.created_at) : null)
		       };
	       });

	await loadTags();
	applyFilters(); // apply the default filters (🔥 Active / 📅 Today / 💬 No Action) on first paint
	syncLifecycleBtn();
	syncTodayBtn();
	syncStatusBtn();
	updateFilterBar(); // surface the default filters as chips
	scheduleReminders();
	if (typeof refreshNotifications === 'function') refreshNotifications(); // update the bell badge
	lastRenderedDay = todayLocal(); // for day-rollover auto-refresh
	trackAppOpened(session.user);
	if (window.maybeShowOnboarding) window.maybeShowOnboarding(session.user);
}

// When the app/tab is reopened on a new calendar day, re-fetch so the
// done/skip flags reset for the new day (they're date-based, but the cached
// `tiles` won't recompute on their own if the app stayed open overnight).
let lastRenderedDay = null;
function maybeRefreshForNewDay() {
	if (lastRenderedDay && todayLocal() !== lastRenderedDay) {
		fetchTilesFromSupabase();
	}
}

// ---- Gallery Rendering ----
function getNextDueLabel(tileId) {
	const raw = rawTiles[tileId];
	if (!raw) return '';
	const mode = raw.frequency_mode || 'daily';
	const today = new Date();
	today.setHours(0, 0, 0, 0);

	if (mode === 'daily') return 'today';

	if (mode === 'once') {
		if (!raw.end_date) return '—';
		const d = new Date(raw.end_date + 'T00:00:00');
		const diff = Math.round((d - today) / 86400000);
		if (diff < 0) return isOnceDoneForDue(raw) ? '—' : 'overdue';
		if (diff === 0) return 'today';
		if (diff === 1) return 'tomorrow';
		if (diff <= 7) return `in ${diff} days`;
		return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} '${String(d.getFullYear()).slice(-2)}`;
	}

	if (mode === 'weekly') {
		const freqDays = (raw.task_frequency_days || []).map(d => d.day_of_week);
		if (freqDays.length === 0) return '—';
		// Find next scheduled day (every-N-weeks tiles can be up to N weeks out).
		for (let offset = 0; offset < 7 * repeatEvery(raw); offset++) {
			const d = new Date(today); d.setDate(today.getDate() + offset);
			if (isTaskScheduledOnDate(raw, d)) {
				if (offset === 0) return 'today';
				if (offset === 1) return 'tomorrow';
				return `in ${offset} days`;
			}
		}
		return '—';
	}

	if (mode === 'monthly') {
		let next = monthlyDateFor(raw, today.getFullYear(), today.getMonth());
		if (next < today) next = monthlyDateFor(raw, today.getFullYear(), today.getMonth() + 1);
		const diff = Math.round((next - today) / 86400000);
		if (diff === 0) return 'today';
		if (diff === 1) return 'tomorrow';
		if (diff <= 7) return `in ${diff} days`;
		return `${next.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} '${String(next.getFullYear()).slice(-2)}`;
	}

	return '—';
}

// The next due DATE (local 'YYYY-MM-DD') for any task, or null if none.
// Used by the Planned Tasks list to place routine tiles at their next occurrence.
function nextDueDateStr(raw) {
	if (!raw) return null;
	const mode = raw.frequency_mode || 'daily';
	const today = new Date(); today.setHours(0, 0, 0, 0);
	const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	if (mode === 'once') return raw.end_date || null;
	if (mode === 'daily') return iso(today);
	if (mode === 'weekly') {
		const freqDays = (raw.task_frequency_days || []).map(d => d.day_of_week);
		if (!freqDays.length) return null;
		for (let off = 0; off < 7 * repeatEvery(raw); off++) {
			const d = new Date(today); d.setDate(today.getDate() + off);
			if (isTaskScheduledOnDate(raw, d)) return iso(d);
		}
		return null;
	}
	if (mode === 'monthly') {
		let next = monthlyDateFor(raw, today.getFullYear(), today.getMonth());
		if (next < today) next = monthlyDateFor(raw, today.getFullYear(), today.getMonth() + 1);
		return iso(next);
	}
	return null;
}

// Explain an empty list: no tiles yet, everything done today, or no filter match.
function renderEmptyGallery(gallery) {
	const message = '<div class="col-span-full text-center text-slate-500 py-8">';
	const action = 'mt-3 px-4 py-2 rounded-lg text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 transition';
	if (tiles.length === 0) {
		gallery.innerHTML = `${message}<div>No tiles found.</div><button type="button" id="emptyCreateBtn" class="${action}">Create your first tile</button></div>`;
		document.getElementById('emptyCreateBtn').addEventListener('click', () => window.showOnboarding && window.showOnboarding());
		return;
	}
	const { done, skipped, remaining } = getTodaySummary();
	if (activeStatusFilter === 'noaction' && remaining.length === 0 && done.length + skipped.length > 0) {
		gallery.innerHTML = `${message}<div class="text-3xl mb-2" aria-hidden="true">🎉</div><div class="font-semibold text-slate-700">All done for today</div><div class="text-sm">Nothing left to do. Nice work.</div><button type="button" id="seeTodayBtn" class="${action}">See what you did</button></div>`;
		document.getElementById('seeTodayBtn').addEventListener('click', () => openTodaySummary('done'));
		return;
	}
	gallery.innerHTML = `${message}No tiles found.</div>`;
}

function renderGallery(filteredTiles) {
	const gallery = document.getElementById("gallery");
	if (window.refreshGettingStarted) window.refreshGettingStarted();
	if (window.refreshQuickAdd) window.refreshQuickAdd();
	if (window.refreshFocusView) window.refreshFocusView(); // Today view (focus.js)
	if (typeof refreshNotifications === 'function') refreshNotifications(); // keep the bell count in step
	gallery.innerHTML = "";
	if (!filteredTiles.length) {
		renderEmptyGallery(gallery);
		return;
	}

	const groups = {};
	filteredTiles.forEach(tile => {
		const tag = tileGroupKey(tile);
		if (!groups[tag]) groups[tag] = [];
		groups[tag].push(tile);
	});

	const groupLabel = tag => tag === PINNED_GROUP ? '📌 Pinned' : tag === 'Untagged' ? 'Untagged' : tagPath(tag);
	Object.keys(groups).sort((a, b) => (b === PINNED_GROUP) - (a === PINNED_GROUP) || groupLabel(a).localeCompare(groupLabel(b))).forEach(tag => {
		// Sort tiles within group by sort_order (then name as fallback)
		groups[tag].sort((a, b) => {
			const aOrder = (rawTiles[a.id] && rawTiles[a.id].sort_order != null) ? rawTiles[a.id].sort_order : 999999;
			const bOrder = (rawTiles[b.id] && rawTiles[b.id].sort_order != null) ? rawTiles[b.id].sort_order : 999999;
			if (aOrder !== bOrder) return aOrder - bOrder;
			return a.name.localeCompare(b.name);
		});

		const groupSection = document.createElement('section');
		groupSection.className = 'mb-4';
		groupSection.dataset.dropGroup = tag; // drop target for tiledrag.js

		const heading = document.createElement('div');
		heading.className = 'text-lg font-semibold text-slate-500';
		heading.textContent = groupLabel(tag);
		if (tag !== PINNED_GROUP && tag !== 'Untagged') heading.translate = false;
		const headColor = tag !== PINNED_GROUP && tag !== 'Untagged' && window.tagColor ? window.tagColor(tag) : '';
		if (headColor) {
			const dotEl = document.createElement('span');
			dotEl.className = 'inline-block w-2.5 h-2.5 rounded-full shrink-0 mr-1.5 align-middle';
			dotEl.style.background = headColor;
			dotEl.setAttribute('aria-hidden', 'true');
			heading.prepend(dotEl);
			heading.classList.add('inline-flex', 'items-center');
		}
		// A tag heading opens that tag as a list (unless it's already the one shown).
		const headingOpens = tag === PINNED_GROUP ? !activePinnedFilter : (tag !== 'Untagged' && activeTagFilter !== tag);
		if (headingOpens) {
			heading.classList.add('inline-flex', 'items-center', 'gap-1', 'cursor-pointer', 'hover:text-blue-600', 'transition');
			heading.setAttribute('role', 'button');
			heading.tabIndex = 0;
			heading.title = _t('Open as list');
			const arrow = document.createElement('span');
			arrow.textContent = '›';
			arrow.setAttribute('aria-hidden', 'true');
			arrow.className = 'text-slate-300';
			heading.appendChild(arrow);
			const openList = () => (tag === PINNED_GROUP ? window.openPinnedList?.() : window.openTagList ? window.openTagList(tag) : setTagFilter(tag));
			heading.addEventListener('click', openList);
			heading.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openList(); } });
		}
		const headRow = document.createElement('div');
		headRow.className = 'flex items-baseline flex-wrap gap-x-2 mb-2 mt-8 pl-1';
		headRow.appendChild(heading);
		const activity = groupActivityLabel(tag);
		if (activity) {
			const act = document.createElement('span');
			act.className = `text-xs ${activity.stale ? 'text-amber-600' : 'text-slate-400'}`;
			act.textContent = '· ' + activity.text;
			if (activity.date) act.title = activity.date;
			headRow.appendChild(act);
		}
		groupSection.appendChild(headRow);

		const groupGrid = document.createElement('div');
		groupGrid.className = 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7 gap-4';
		groupGrid.dataset.tagGroup = tag;
		groups[tag].forEach(tile => {
			const tileDiv = document.createElement("div");
			const tp = tilePlant({ status: tile.taskStatus }, tile.health);
			const tileColor = tp.color || tile.healthColor || 'bg-white';
			// Remove color class from tile, use data attribute for gradient
			const businessCard = getHealthIconStyle() === 'business' && window.businessTileHtml;
			tileDiv.className = businessCard
				? 'tile relative rounded-xl border border-slate-200 bg-white shadow-sm p-4 pl-5 flex flex-col gap-2.5 hover:shadow-md hover:border-slate-300 transition cursor-pointer'
				: 'tile relative rounded-2xl border border-slate-200/80 bg-white shadow-sm p-3.5 flex flex-col gap-2.5 hover:shadow-lg hover:-translate-y-0.5 transition cursor-pointer';
			tileDiv.setAttribute('data-tilecolor', businessCard ? 'bg-white' : tileColor);
			if (!businessCard) {
				// Soft tint from the tile's area (group tag, else its first tag).
				const tintId = tag !== PINNED_GROUP && tag !== 'Untagged' ? tag : (tile.tags || [])[0];
				const tint = tintId && window.tagColor ? window.tagColor(tintId) : '';
				if (tint) tileDiv.style.cssText = `background:color-mix(in srgb, ${tint} 8%, var(--lw-surface));border-color:color-mix(in srgb, ${tint} 30%, var(--lw-surface))`;
			}
			tileDiv.dataset.tileId = tile.id;
			const lastUpd = tile.lastUpdate ? new Date(tile.lastUpdate).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—';
			const lastDone = tile.lastDone ? new Date(tile.lastDone).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—';
			const createdAt = tile.createdAt ? new Date(tile.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—';
			const nextDue = getNextDueLabel(tile.id);
			const nextDueClass = nextDue === 'today' ? 'text-blue-500 font-semibold' : nextDue === 'tomorrow' ? 'text-indigo-400' : nextDue === 'overdue' ? 'text-red-500 font-semibold' : 'text-slate-400';
			// Health shown as a ring that fills with the score, the health icon in the
			// middle (thriving → dying). Finished tiles show their status flag instead.
			const raw = rawTiles[tile.id];
			const isOnce = ((raw && raw.frequency_mode) || 'daily') === 'once';
			const labelCls = tp.finished ? 'text-slate-500' : tile.health >= 60 ? 'text-emerald-600' : tile.health >= 40 ? 'text-lime-700' : tile.health >= 20 ? 'text-amber-600' : 'text-rose-500';
			const healthHeader = `<div class="flex items-center gap-2.5 w-full pr-6">
					${healthRingHtml(tile.health, tp, 44)}
					<div class="min-w-0 text-xs font-semibold leading-tight ${labelCls}">${escapeHtml(_t(tp.label))}${!tp.finished && !isOnce ? `<div class="text-[11px] font-medium text-slate-400 tabular-nums">${tile.health}%</div>` : ''}</div>
				</div>
				<div translate="no" class="text-sm font-semibold text-slate-800 leading-snug line-clamp-2 w-full overflow-hidden">${escapeHtml(tile.name)}</div>`;
			// Short nudge on struggling tiles only, to keep the list calm.
			const cardHint = !tp.finished && tile.health < 40 ? tileSuggestion(rawTiles[tile.id])?.hint : '';
			const isPinned = !!(rawTiles[tile.id] && rawTiles[tile.id].pinned);
			tileDiv.innerHTML = businessCard ? window.businessTileHtml(tile, { isPinned, nextDue, nextDueClass, lastDone, tp, groupTag: tag, tagChip: tag === PINNED_GROUP ? pinnedTagChip(tile) : '' }) : `
				   <button type="button" class="tile-pin absolute top-1.5 right-1.5 z-10 w-7 h-7 rounded-full flex items-center justify-center text-xs transition ${isPinned ? 'bg-amber-100 ring-1 ring-amber-300' : 'opacity-40 hover:opacity-100 hover:bg-white grayscale'}" title="${isPinned ? 'Unpin' : 'Pin to top'}" aria-label="${isPinned ? 'Unpin tile' : 'Pin tile to top'}" aria-pressed="${isPinned}">📌</button>
				   ${healthHeader}
				   ${tag === PINNED_GROUP ? pinnedTagChip(tile) : ''}
				   ${tp.finished || isOnce ? '' : tileWeekDotsHtml(raw)}
				   <div class="flex items-center justify-between w-full">
					   <span class="text-xs whitespace-nowrap ${nextDueClass}">🔔 ${nextDue}</span>
					   <span class="text-xs text-slate-400 whitespace-nowrap" title="Last done">✅ ${lastDone}</span>
				   </div>
				   ${cardHint ? `<div class="w-full text-left text-[11px] text-slate-500 truncate">${cardHint}</div>` : ''}
				   <div class="flex gap-2 mt-auto w-full">
					   <button class="quick-done flex-1 py-1.5 rounded-xl text-xs font-semibold transition ${tile.status === 'done' || tile.status === 'completed' ? 'bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200' : 'bg-white/80 text-slate-500 ring-1 ring-inset ring-slate-200 hover:bg-emerald-50 hover:text-emerald-700 hover:ring-emerald-200'}" data-tile-id="${tile.id}">✅ Done</button>
					   <button class="quick-skip flex-1 py-1.5 rounded-xl text-xs font-semibold transition ${tile.status === 'skipped' ? 'bg-amber-50 text-amber-700 ring-1 ring-inset ring-amber-200' : 'bg-white/80 text-slate-500 ring-1 ring-inset ring-slate-200 hover:bg-amber-50 hover:text-amber-700 hover:ring-amber-200'}" data-tile-id="${tile.id}">⏭️ Skip</button>
				   </div>
			   `;

			// Open tile detail on click (except quick buttons)
			tileDiv.addEventListener('click', (e) => {
				if (e.target.closest('.quick-done') || e.target.closest('.quick-skip')) return;
				openTilePopup(tile.id);
			});


			// Dragging (reorder / move between sections) lives in tiledrag.js.

			tileDiv.querySelector('.tile-pin').addEventListener('click', (e) => {
				e.stopPropagation();
				setTilePinned(tile.id, !isPinned);
			});
			tileDiv.querySelector('.quick-done').addEventListener('click', (e) => {
				e.stopPropagation();
				quickLog(tile.id, 'done');
			});
			tileDiv.querySelector('.quick-skip').addEventListener('click', (e) => {
				e.stopPropagation();
				quickLog(tile.id, 'skipped');
			});
			groupGrid.appendChild(tileDiv);
		});
		groupSection.appendChild(groupGrid);
		gallery.appendChild(groupSection);
	});


}



// "Last done: 3 days ago" for a gallery section (Done logs only), from every tile in it
// (not just the ones the current filters show).
function groupActivityLabel(tag) {
	const members = tiles.filter(t => {
		const raw = rawTiles[t.id];
		if (tag === PINNED_GROUP) return raw && raw.pinned;
		if (tag === 'Untagged') return !(t.tags && t.tags.length);
		return (t.tags || []).includes(tag);
	});
	if (!members.length) return null;
	let latest = '';
	members.forEach(t => (rawTiles[t.id]?.task_logs || []).forEach(l => { if (l.status !== 'done' && l.status !== 'completed') return; const d = logDay(l); if (d > latest) latest = d; }));
	if (!latest) return { text: _t('Not done yet'), stale: false };
	const [y, m, d] = latest.split('-').map(Number);
	const now = new Date();
	const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(y, m - 1, d)) / 864e5);
	const date = new Date(y, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
	const text = days <= 0 ? _t('Last done: today') : days === 1 ? _t('Last done: yesterday') : _t('Last done: {n} days ago', { n: days });
	return { text, stale: days >= 7, date };
}

// ---- Pinning ----
const PINNED_GROUP = '__pinned__';

// The gallery section a tile belongs to: Pinned, or its first tag.
// Pinned tiles leave their tag section, so they show their tag(s) as a small chip.
function pinnedTagChip(tile) {
	const ids = (tile.tags || []).filter(id => TAGS_BY_ID[id]);
	if (!ids.length) return '';
	const color = window.tagColor ? window.tagColor(ids[0]) : '';
	const dot = color ? `<span class="shrink-0 w-2 h-2 rounded-full" style="background:${color}"></span>` : '<span class="shrink-0 w-2 h-2 rounded-full border border-slate-300"></span>';
	const more = ids.length > 1 ? `<span class="shrink-0 text-slate-400">+${ids.length - 1}</span>` : '';
	return `<div translate="no" class="w-full flex items-center gap-1.5 text-[11px] text-slate-500 min-w-0" title="${escapeHtml(ids.map(tagPath).join(', '))}">${dot}<span class="truncate">${escapeHtml(tagPath(ids[0]))}</span>${more}</div>`;
}

function tileGroupKey(tile) {
	if (rawTiles[tile.id] && rawTiles[tile.id].pinned) return PINNED_GROUP;
	return (tile.tags && tile.tags.length > 0) ? tile.tags[0] : 'Untagged';
}

async function setTilePinned(tileId, pinned) {
	const raw = rawTiles[tileId];
	if (!raw) return;
	const refresh = () => {
		applyFilters();
		if (activeTileId === tileId && !document.getElementById('tileOverlay').classList.contains('hidden')) openTilePopup(tileId);
	};
	raw.pinned = pinned;
	refresh();
	window.track?.(pinned ? 'tile_pinned' : 'tile_unpinned');
	const { error } = await supa.from('tasks').update({ pinned }).eq('id', tileId);
	if (error) {
		console.error('Pin update error:', error);
		raw.pinned = !pinned;
		refresh();
	}
}

// ---- Drag-and-Drop Reorder ----
async function handleTileDrop(draggedId, targetId, tagGroup) {
	// Get the tiles in this tag group in their current sort order
	const groupTiles = tiles.filter(t => tileGroupKey(t) === tagGroup).sort((a, b) => {
		const aOrder = (rawTiles[a.id] && rawTiles[a.id].sort_order != null) ? rawTiles[a.id].sort_order : 999999;
		const bOrder = (rawTiles[b.id] && rawTiles[b.id].sort_order != null) ? rawTiles[b.id].sort_order : 999999;
		if (aOrder !== bOrder) return aOrder - bOrder;
		return a.name.localeCompare(b.name);
	});

	const orderedIds = groupTiles.map(t => t.id);
	const fromIdx = orderedIds.indexOf(draggedId);
	const toIdx = orderedIds.indexOf(targetId);
	if (fromIdx < 0 || toIdx < 0) return;

	// Move dragged tile to target position
	orderedIds.splice(fromIdx, 1);
	orderedIds.splice(toIdx, 0, draggedId);

	// Assign new sort_order values
	const updates = [];
	orderedIds.forEach((id, i) => {
		if (rawTiles[id]) rawTiles[id].sort_order = i;
		updates.push({ id, sort_order: i });
	});

	// Re-render immediately
	applyFilters();

	// Persist to DB (batch update)
	for (const u of updates) {
		await supa.from('tasks').update({ sort_order: u.sort_order }).eq('id', u.id);
	}
}

// ---- Tile Detail Popup ----
function initPopup() {
	document.getElementById('closePopup').addEventListener('click', closeTilePopup);
	document.getElementById('tileOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('tileOverlay')) closeTilePopup();
	});
	document.addEventListener('keydown', e => { if (e.key === 'Escape') closeTilePopup(); });
}

function closeTilePopup() {
	document.getElementById('tileNameInput')?.blur(); // save a name still being edited
	document.getElementById('tileOverlay').classList.add('hidden');
}

let tilePopupOpenedAt = 0; // guards against click-through opening controls right after a re-render
function openTilePopup(tileId) {
	const raw = rawTiles[tileId];
	if (!raw) return;
	activeTileId = tileId;
	tilePopupOpenedAt = Date.now();

	const popupBody = document.getElementById('popupBody');
	const overlay = document.getElementById('tileOverlay');

	const logs = raw.task_logs || [];
	const lastLog = logs[0];
	const health = calculateHealth(raw);
	const plant = healthToPlant(health);
	const statusLabel = lastLog
		? (lastLog.status === 'completed' ? '✅ Completed' : lastLog.status === 'done' ? '💪 Done' : lastLog.status === 'skipped' ? '😢 Skipped' : '💬 No Action')
		: '💬 No Action';
	const lastUpdateTime = (lastLog && lastLog.created_at)
		? ' · ' + new Date(lastLog.created_at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
		: '';
	const lastUpdateStr = lastLog ? 'Last update: ' + new Date(lastLog.log_date || lastLog.created_at).toLocaleDateString() + lastUpdateTime : '';

	const freqMode = raw.frequency_mode || 'daily';
	// Routine (recurring: daily/weekly/monthly) vs One-time (frequency 'once').
	const isRoutine = freqMode !== 'once';
	// Status is binary: completed vs not (everything else counts as "not completed").
	const isCompleted = (raw.status || 'in progress') === 'completed';
	const isCancelled = raw.status === 'cancelled';
	const currentTags = raw.tag_ids || [];
	const freqDays = (raw.task_frequency_days || []).map(d => String(d.day_of_week));

	// Build logs timeline
	let timelineHtml = '';
	if (logs.length === 0) {
		timelineHtml = '<div class="text-slate-400 text-sm py-4">No logs yet.</div>';
	} else {
		timelineHtml = '<div class="relative pl-6 border-l-2 border-slate-200 mt-2">';
		   logs.forEach(log => {
			   // Use log_date for the log date display
			   const logDate = log.log_date || log.created_at;
			   let d;
			   if (logDate) {
				   d = new Date(logDate);
			   } else {
				   d = new Date();
			   }
			   const dateStr = d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
			   // Only show time if created_at exists
			   let timeStr = '';
			   if (log.created_at) {
				   const createdAtDate = new Date(log.created_at);
				   timeStr = createdAtDate.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
			   }
			   const actionColor = log.status === 'done' ? 'bg-green-400' : log.status === 'skipped' ? 'bg-yellow-400' : log.status === 'completed' ? 'bg-blue-400' : 'bg-slate-300';
			   const noteHtml = log.note ? `<div translate="no" class="text-xs text-slate-500 mt-1 italic">${escapeHtml(log.note)}</div>` : '';
			   timelineHtml += `
				   <div class="mb-0.5 relative group rounded-lg px-2 py-1.5 -ml-2 hover:bg-red-50 transition">
					   <div class="absolute -left-[13px] top-2.5 w-3 h-3 rounded-full ${actionColor} border-2 border-white"></div>
					   <div class="flex items-center justify-between gap-2">
						   <div class="flex items-baseline gap-2 min-w-0"><span class="text-sm font-semibold">${log.status}</span><span class="text-xs text-slate-400 truncate">${dateStr}${timeStr ? ' · ' + timeStr : ''}</span></div>
						   <div class="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition">
							   <button class="edit-log text-blue-300 hover:text-blue-500 text-sm font-bold px-1" data-log-id="${log.id}">✏️</button>
							   <button class="delete-log text-red-300 hover:text-red-500 text-lg font-bold px-1" data-log-id="${log.id}">&times;</button>
						   </div>
					   </div>
					   ${noteHtml}
				   </div>`;
		   });
		timelineHtml += '</div>';
	}

	popupBody.innerHTML = `
		<div class="flex items-center gap-3 mb-1 pr-10">
			<span class="text-4xl">${tilePlant(raw, health).emoji}</span>
			<div>
				<div class="text-xl font-bold">
					<input id="tileNameInput" type="text" value="${String(raw.name).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')}" class="border-b border-slate-300 focus:border-blue-400 outline-none bg-transparent font-bold text-xl w-full" style="min-width:80px;max-width:100%;" autocomplete="off" />
				</div>

					
			</div>
		</div>
		<div id="tileTagChips" class="mt-2"></div>
		<hr class="my-3 border-slate-200">
		<div class="flex flex-wrap items-center justify-between gap-2 mb-3">
			<div class="flex gap-2">
			<button id="tilePinBtn" type="button" aria-pressed="${!!raw.pinned}" class="inline-flex items-center leading-tight gap-1.5 px-3 h-9 rounded-lg text-xs border transition ${raw.pinned ? 'bg-amber-100 text-amber-700 border-amber-300' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'}"><span class="${raw.pinned ? '' : 'grayscale'}">📌</span><span>${raw.pinned ? 'Pinned' : 'Pin'}</span></button>
			<button data-status-toggle="completed" type="button" aria-pressed="${isCompleted}" class="inline-flex items-center leading-tight gap-1.5 px-3 h-9 rounded-lg text-xs border transition ${isCompleted ? 'bg-emerald-100 text-emerald-700 border-emerald-300' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'}"><span>${isCompleted ? '✅' : '⬜'}</span><span>Completed</span></button>
			<button data-status-toggle="cancelled" type="button" aria-pressed="${isCancelled}" class="inline-flex items-center leading-tight gap-1.5 px-3 h-9 rounded-lg text-xs border transition ${isCancelled ? 'bg-rose-100 text-rose-700 border-rose-300' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'}"><span class="${isCancelled ? '' : 'grayscale'}">🚫</span><span>Cancelled</span></button>
			</div>
		</div>
		<div id="tilePlanMount" class="mb-3"></div>
		${'notes' in raw ? `<div class="mb-1 text-xs font-semibold text-slate-500">Notes</div>
		<textarea id="tileNotesInput" rows="3" maxlength="5000" placeholder="Add notes…" class="w-full shrink-0 rounded-lg border px-2 py-1.5 text-sm resize-y focus:outline-none focus:ring-2 focus:ring-blue-400/40 focus:border-blue-300"></textarea>
		<div id="tileNotesError" class="hidden mt-1 text-xs text-red-500">Couldn't save your notes. Please try again.</div>` : ''}
		<div id="tileSuggestionMount"></div>
		<div id="tileIdeasMount"></div>
		<hr class="my-3 border-slate-200">
		<!-- Tabbed view: Timeline (default) / Attachments -->
		<div class="flex items-center gap-1 border-b border-slate-200 mb-3">
			<button type="button" data-tab="timeline" class="detail-tab px-3 py-2 text-sm font-semibold border-b-2 border-blue-500 text-blue-600 -mb-px transition">Timeline</button>
			<button type="button" data-tab="attachments" class="detail-tab px-3 py-2 text-sm font-semibold border-b-2 border-transparent text-slate-400 hover:text-slate-600 -mb-px transition">Attachments</button>
		</div>
		<div class="h-80 shrink-0 overflow-y-auto overscroll-contain -mx-1 px-1">
				<div id="tabPanelTimeline" class="detail-tab-panel">
					<div class="flex items-center justify-between mb-2">
						<div id="tlViewSwitch" class="inline-flex rounded-lg bg-slate-100 p-0.5 text-xs font-semibold">
							<button type="button" data-tlview="calendar" class="px-3 py-1 rounded-md transition">Calendar</button>
							<button type="button" data-tlview="list" class="px-3 py-1 rounded-md transition">List</button>
						</div>
						<button id="addLogBtn" class="text-blue-500 hover:text-blue-700 text-2xl font-bold leading-none transition" title="Add log">+</button>
					</div>
					<div id="tileCalendarMount"></div>
					<div id="tileTimelineList">
						<div>${timelineHtml}</div>
						<div class="text-xs text-slate-400 mt-2">Total logs: ${logs.length}</div>
					</div>
				</div>
				<div id="tabPanelAttachments" class="detail-tab-panel hidden">
					<div class="flex items-center justify-end mb-2">
						<button id="addAttachmentBtn" type="button" class="text-blue-500 hover:text-blue-700 text-sm font-semibold transition">📎 Add</button>
					</div>
					<input type="file" id="attachmentInput" class="hidden" multiple accept="image/*,application/pdf" />
					<div id="attachmentList" class="grid grid-cols-3 sm:grid-cols-4 gap-2 mb-2">
						<div class="text-xs text-slate-400 col-span-full">Loading…</div>
					</div>
				</div>
			</div>
			<hr class="my-3 border-slate-200">
		<button id="deleteTileBtn" class="w-full py-2 rounded-lg bg-red-100 text-red-400 text-sm font-semibold hover:bg-red-200 transition">🗑️ Delete Tile</button>
	`;

	wireTileName(raw, tileId);
	wireTileNotes(raw, tileId);
	document.getElementById('tilePinBtn').addEventListener('click', () => setTilePinned(tileId, !raw.pinned));
	renderTileSuggestion(raw, tileId);
	window.renderTileIdeas?.(raw, tileId);

	// Completed / Cancelled toggles; pressing the active one reopens the tile.
	const setPopupStatus = status => {
		raw.status = status;
		const displayTile = tiles.find(t => t.id === tileId);
		if (displayTile) displayTile.taskStatus = status;
		openTilePopup(tileId);
		applyFilters();
	};
	document.querySelectorAll('[data-status-toggle]').forEach(btn => {
		btn.addEventListener('click', async () => {
			const previous = raw.status;
			const target = btn.dataset.statusToggle;
			const newStatus = previous === target ? 'in progress' : target;
			setPopupStatus(newStatus);
			const { error } = await supa.from('tasks').update({ status: newStatus }).eq('id', tileId);
			if (error) {
				console.error('Status update error:', error);
				setPopupStatus(previous);
			}
		});
	});

	// Plan: frequency, date, timing, reminder (planner.js).
	if (window.mountTilePlan) window.mountTilePlan(tileId);

	// Tags: chips + inline picker (tagchips.js).
	if (window.mountTileTagChips) window.mountTileTagChips(tileId);

	// (Frequency & Status are handled by the styled dropdowns above.)

	// (Time of Day hidden for now.)

	// Wire up delete tile button
	document.getElementById('deleteTileBtn').addEventListener('click', deleteTile);

	// Wire up log edit buttons
	document.querySelectorAll('.edit-log').forEach(btn => {
		btn.addEventListener('click', e => {
			e.stopPropagation();
			const logId = btn.dataset.logId;
			const log = (raw.task_logs || []).find(l => l.id === logId);
			if (log) openAddLogPopup(log);
		});
	});

	// Wire up log delete buttons
	document.querySelectorAll('.delete-log').forEach(btn => {
		btn.addEventListener('click', async e => {
			e.stopPropagation();
			await deleteLog(btn.dataset.logId);
		});
	});

	// Wire up add log button
	document.getElementById('addLogBtn').addEventListener('click', () => openAddLogPopup());
	if (window.mountTileCalendar) window.mountTileCalendar(tileId);

	// Wire up attachments (photos / screenshots / files) — Premium feature.
	const addAttachmentBtn = document.getElementById('addAttachmentBtn');
	const attachmentInput = document.getElementById('attachmentInput');
	if (addAttachmentBtn && attachmentInput) {
		if (isPremiumUser()) {
			addAttachmentBtn.addEventListener('click', () => attachmentInput.click());
			attachmentInput.addEventListener('change', async () => {
				if (attachmentInput.files && attachmentInput.files.length) {
					await uploadAttachments(tileId, Array.from(attachmentInput.files), addAttachmentBtn);
					attachmentInput.value = '';
				}
			});
		} else {
			addAttachmentBtn.textContent = '🔒 Premium';
			addAttachmentBtn.title = 'Attachments are a Premium feature';
			addAttachmentBtn.addEventListener('click', () => openUpgradeCheckout());
		}
	}
	renderAttachments(tileId);

	// Timeline / Attachments tab switching.
	document.querySelectorAll('.detail-tab').forEach(tabBtn => {
		tabBtn.addEventListener('click', () => {
			const tab = tabBtn.dataset.tab;
			document.querySelectorAll('.detail-tab').forEach(b => {
				const on = b.dataset.tab === tab;
				b.classList.toggle('border-blue-500', on);
				b.classList.toggle('text-blue-600', on);
				b.classList.toggle('border-transparent', !on);
				b.classList.toggle('text-slate-400', !on);
			});
			const tl = document.getElementById('tabPanelTimeline');
			const at = document.getElementById('tabPanelAttachments');
			if (tl) tl.classList.toggle('hidden', tab !== 'timeline');
			if (at) at.classList.toggle('hidden', tab !== 'attachments');
		});
	});

	overlay.classList.remove('hidden');
}

// ---- Add Log Popup ----
let addLogStatus = 'done';
let editingLogId = null; // null = add mode, logId = edit mode
let logDatePicker = null; // flatpickr instance for the date(s) input

function openAddLogPopup(logToEdit) {
	const overlay = document.getElementById('addLogOverlay');
	const submitBtn = document.getElementById('submitLogBtn');
	const dateInput = document.getElementById('logDateInput');
	const today = todayLocal();

	// Tear down any previous picker so add/edit modes don't collide.
	if (logDatePicker) { logDatePicker.destroy(); logDatePicker = null; }

	// Map existing logged dates -> status (newest log per day wins) so the
	// calendar can tint days that already have a done/skip log.
	const raw = rawTiles[activeTileId] || {};
	const loggedByDate = {};
	(raw.task_logs || []).forEach(l => {
		const day = logDay(l);
		if (day && !(day in loggedByDate)) loggedByDate[day] = l.status;
	});
	const markLoggedDay = (dObj, dStr, fp, dayElem) => {
		const st = loggedByDate[fp.formatDate(dayElem.dateObj, 'Y-m-d')];
		if (st === 'done' || st === 'completed') dayElem.classList.add('lw-day-done');
		else if (st === 'skipped') dayElem.classList.add('lw-day-skip');
	};

	if (logToEdit) {
		// Edit mode — single date, status toggle + Update button.
		editingLogId = logToEdit.id;
		const logDate = logDay(logToEdit) || today;
		dateInput.value = logDate;
		document.getElementById('logNoteInput').value = logToEdit.note || '';
		addLogStatus = logToEdit.status || 'done';
		document.querySelector('#addLogOverlay .text-lg.font-bold').textContent = 'Edit Log';
		submitBtn.textContent = '💾 Update Log';
		submitBtn.classList.remove('hidden');
		updateLogStatusBtns();
		if (window.flatpickr) {
			logDatePicker = flatpickr(dateInput, { dateFormat: 'Y-m-d', defaultDate: logDate, disableMobile: true, onDayCreate: markLoggedDay });
		}
	} else {
		// Add mode — pick multiple dates; Done/Skip each submit one log per date.
		editingLogId = null;
		dateInput.value = '';
		document.getElementById('logNoteInput').value = '';
		addLogStatus = 'done';
		document.querySelector('#addLogOverlay .text-lg.font-bold').textContent = 'Add Log';
		submitBtn.classList.add('hidden');
		resetLogStatusBtns();
		if (window.flatpickr) {
			logDatePicker = flatpickr(dateInput, { mode: 'multiple', dateFormat: 'Y-m-d', defaultDate: [today], disableMobile: true, onDayCreate: markLoggedDay });
		} else {
			dateInput.value = today; // graceful fallback if flatpickr fails to load
		}
	}
	overlay.classList.remove('hidden');
}

function closeAddLogPopup() {
	editingLogId = null;
	if (logDatePicker) { logDatePicker.destroy(); logDatePicker = null; }
	document.getElementById('addLogOverlay').classList.add('hidden');
}

// Collect the chosen date(s) as YYYY-MM-DD strings (handles multi-select).
function getSelectedLogDates() {
	if (logDatePicker && logDatePicker.selectedDates && logDatePicker.selectedDates.length) {
		return logDatePicker.selectedDates.map(d => logDatePicker.formatDate(d, 'Y-m-d'));
	}
	const v = document.getElementById('logDateInput').value || '';
	return v.split(',').map(s => s.trim()).filter(Boolean);
}

// Reset the Done/Skip buttons to their base look (used in add mode).
function resetLogStatusBtns() {
	document.querySelectorAll('.log-status-btn').forEach(btn => {
		btn.classList.remove('bg-green-100', 'border-green-400', 'bg-yellow-100', 'border-yellow-400', 'ring-2', 'ring-green-300', 'ring-yellow-300', 'bg-white', 'border-slate-200', 'bg-green-50', 'border-green-300');
		if (btn.dataset.status === 'done') btn.classList.add('bg-green-50', 'border-green-300');
		else btn.classList.add('bg-white', 'border-slate-200');
	});
}

function updateLogStatusBtns() {
	document.querySelectorAll('.log-status-btn').forEach(btn => {
		const s = btn.dataset.status;
		if (s === addLogStatus) {
			btn.classList.remove('bg-white', 'border-slate-200');
			if (s === 'done') {
				btn.classList.add('bg-green-100', 'border-green-400', 'ring-2', 'ring-green-300');
			} else {
				btn.classList.add('bg-yellow-100', 'border-yellow-400', 'ring-2', 'ring-yellow-300');
			}
		} else {
			btn.classList.remove('bg-green-100', 'border-green-400', 'bg-yellow-100', 'border-yellow-400', 'ring-2', 'ring-green-300', 'ring-yellow-300');
			btn.classList.add('bg-white', 'border-slate-200');
		}
	});
}

async function submitLog(statusArg) {
	if (!activeTileId) return;
	const raw = rawTiles[activeTileId];
	if (!raw) return;

	const note = document.getElementById('logNoteInput').value.trim();
	const dates = getSelectedLogDates();
	if (!dates.length) { alert(_t('Please select at least one date.')); return; }

	if (editingLogId) {
		// --- Edit mode (single date) ---
		const updateObj = { status: addLogStatus, log_date: dates[0], note: note || null };
		const { data, error } = await supa
			.from('task_logs')
			.update(updateObj)
			.eq('id', editingLogId)
			.select()
			.single();
		if (error) { console.error('Edit log error:', error); alert(_t('Failed to update log:') + ' ' + error.message); return; }
		if (data) {
			const idx = (raw.task_logs || []).findIndex(l => l.id === editingLogId);
			if (idx >= 0) raw.task_logs[idx] = data;
			raw.task_logs.sort((a, b) => new Date(b.log_date || b.created_at) - new Date(a.log_date || a.created_at));
		}
		editingLogId = null;
	} else {
		// --- Add mode (one log per selected date; status from the clicked button) ---
		const status = statusArg || addLogStatus;
		const rows = dates.map(d => ({ task_id: activeTileId, status, log_date: d, note: note || null }));

		const { data, error } = await supa
			.from('task_logs')
			.insert(rows)
			.select();

		if (error) { console.error('Add log error:', error); alert(_t('Failed to add logs:') + ' ' + error.message); return; }

		if (data) {
			raw.task_logs = (raw.task_logs || []).concat(data);
			raw.task_logs.sort((a, b) => new Date(b.log_date || b.created_at) - new Date(a.log_date || a.created_at));
		}
	}

	// Update display tile
	const displayTile = tiles.find(t => t.id === activeTileId);
	if (displayTile) {
		const logs = raw.task_logs || [];
		const lastLog = logs[0];
		displayTile.status = getTodayStatus(logs);
		displayTile.count = logs.length;
		displayTile.lastUpdate = lastLog ? (lastLog.log_date || lastLog.created_at) : null;
		const health = calculateHealth(raw);
		const plant = healthToPlant(health);
		displayTile.emoji = plant.emoji;
		displayTile.health = health;
		displayTile.healthLabel = plant.label;
		displayTile.healthColor = plant.color;
	}

	closeAddLogPopup();
	openTilePopup(activeTileId);
	applyFilters();
	scheduleReminders(); // re-arm summaries so logged items drop from today's carryover
}

function initAddLogPopup() {
	document.getElementById('closeAddLog').addEventListener('click', closeAddLogPopup);
	document.getElementById('addLogOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('addLogOverlay')) closeAddLogPopup();
	});
	document.querySelectorAll('.log-status-btn').forEach(btn => {
		btn.addEventListener('click', () => {
			if (editingLogId) {
				// Edit mode: pick the status; the Update button submits.
				addLogStatus = btn.dataset.status;
				updateLogStatusBtns();
			} else {
				// Add mode: Done/Skip submit one log per selected date.
				submitLog(btn.dataset.status);
			}
		});
	});
	document.getElementById('submitLogBtn').addEventListener('click', () => submitLog());
}

// ---- Task Update Helper ----
async function updateTask(taskId, updates) {
	const { error } = await supa
		.from('tasks')
		.update(updates)
		.eq('id', taskId);
	if (error) console.error('Update error:', error);
}

// ---- Tile suggestions ----
// Rule-based "How to grow" advice, computed from the tile's own logs.
const SUGGESTION_DISMISS_KEY = 'lw_suggestion_dismissed';
const SUGGESTION_SNOOZE_DAYS = 14;
const SUGGESTION_MILESTONES = [[20, 'Wilting'], [40, 'Growing'], [60, 'Healthy'], [80, 'Thriving']];

function suggestionDayKey(date) {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function suggestionDaysAgo(days) {
	const d = new Date();
	d.setDate(d.getDate() - days);
	return suggestionDayKey(d);
}
function suggestionWeekday(dayKey) {
	return new Date(dayKey + 'T00:00:00').getDay();
}
function suggestionDayList(days) {
	return [...days].sort((a, b) => (a + 6) % 7 - (b + 6) % 7).map(d => i18n.dayName(d, 'short')).join(', ');
}

// The weekdays this tile is most often done on, or Mon/Wed/Fri without enough history.
function suggestedThreeDays(doneLogs) {
	const counts = {};
	doneLogs.filter(l => logDay(l) >= suggestionDaysAgo(60)).forEach(l => {
		const day = suggestionWeekday(logDay(l));
		counts[day] = (counts[day] || 0) + 1;
	});
	const ranked = Object.keys(counts).map(Number).sort((a, b) => counts[b] - counts[a]);
	return ranked.length >= 3 ? ranked.slice(0, 3) : [1, 3, 5];
}

function staleSuggestion(raw, doneLogs, lastDone) {
	const age = raw.created_at ? (Date.now() - new Date(raw.created_at).getTime()) / 86400000 : 0;
	const cutoff = suggestionDaysAgo(raw.frequency_mode === 'monthly' ? 60 : 30);
	if (age < 14 || (lastDone && lastDone >= cutoff)) return null;
	const since = lastDone ? new Date(lastDone + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
	const actions = [{ id: 'restart', label: 'Done today' }];
	if (raw.frequency_mode === 'daily') {
		actions.push({ id: 'schedule', label: 'Try 3 days a week', days: suggestedThreeDays(doneLogs) });
	}
	actions.push({ id: 'complete', label: 'Completed' });
	return {
		kind: 'stale',
		text: lastDone ? _t('No activity since {date}. Restart it today, or close this tile if it no longer matters.', { date: since }) : `You haven't started this yet. Do it once today, or close this tile if it no longer matters.`,
		hint: raw.frequency_mode === 'daily' ? '🗓️ Try 3 days a week' : '🌱 Do it once today to restart',
		actions
	};
}

function scheduleSuggestion(raw, doneLogs, health) {
	const age = raw.created_at ? (Date.now() - new Date(raw.created_at).getTime()) / 86400000 : 0;
	if (raw.frequency_mode !== 'daily' || age < 14 || health >= 40) return null;
	const { expected, fulfilled } = healthCounts(raw);
	const days = suggestedThreeDays(doneLogs);
	return {
		kind: 'schedule',
		text: _t("Daily hasn't stuck: {done} of {total} days lately. A lighter schedule is easier to keep.", { done: fulfilled, total: expected }),
		hint: '🗓️ Try 3 days a week',
		actions: [{ id: 'schedule', label: _t('Switch to {days}', { days: suggestionDayList(days) }), days }]
	};
}

function skipSuggestion(raw) {
	const mode = raw.frequency_mode;
	const scheduled = (raw.task_frequency_days || []).map(d => d.day_of_week);
	if (mode !== 'daily' && !(mode === 'weekly' && scheduled.length > 1)) return null;
	const skips = {}, dones = {};
	(raw.task_logs || []).filter(l => logDay(l) >= suggestionDaysAgo(56)).forEach(l => {
		const day = suggestionWeekday(logDay(l));
		if (l.status === 'skipped') skips[day] = (skips[day] || 0) + 1;
		if (l.status === 'done' || l.status === 'completed') dones[day] = (dones[day] || 0) + 1;
	});
	const current = mode === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : scheduled;
	const day = current.filter(d => skips[d] >= 3 && skips[d] > (dones[d] || 0)).sort((a, b) => skips[b] - skips[a])[0];
	if (day === undefined) return null;
	const name = i18n.dayName(day, 'long');
	return {
		kind: 'skip',
		text: _t('You often skip this on {day} ({count} times lately). Take {day} off the schedule?', { day: name, count: skips[day] }),
		hint: '⏭️ ' + _t('Often skipped on {day}', { day: name }),
		actions: [{ id: 'schedule', label: _t('Remove {day}', { day: name }), days: current.filter(d => d !== day) }]
	};
}

function timingSuggestion(raw, doneLogs) {
	if (tileTimeOfDay(raw)) return null;
	// Only same-day logs say when the task really happened.
	const hours = doneLogs
		.filter(l => l.created_at && logDay(l) >= suggestionDaysAgo(60) && suggestionDayKey(new Date(l.created_at)) === logDay(l))
		.map(l => new Date(l.created_at).getHours());
	if (hours.length < 5) return null;
	const bucket = h => h >= 5 && h < 12 ? 'morning' : h >= 12 && h < 17 ? 'afternoon' : h >= 17 && h < 21 ? 'evening' : 'night';
	const counts = {};
	hours.forEach(h => { counts[bucket(h)] = (counts[bucket(h)] || 0) + 1; });
	const top = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
	if (counts[top] / hours.length < .6) return null;
	const label = top[0].toUpperCase() + top.slice(1);
	return {
		kind: 'timing',
		text: _t('Usual time: {part}. Set its timing to match?', { part: _t(label) }),
		hint: '🕒 ' + _t('Usually: {part}', { part: _t(label) }),
		actions: [{ id: 'timing', label: _t('Set to {part}', { part: _t(label) }), value: top }]
	};
}

function milestoneSuggestion(raw, health) {
	const next = SUGGESTION_MILESTONES.find(([score]) => score > health);
	if (!next) return null;
	const { expected, fulfilled } = healthCounts(raw);
	for (let more = 1; fulfilled + more <= expected; more++) {
		if (Math.round((fulfilled + more) / expected * 100) >= next[0]) {
			return {
				kind: 'milestone',
				text: _t(more === 1 ? 'About 1 more Done day to reach {level}.' : 'About {count} more Done days to reach {level}.', { count: more, level: _t(next[1]) }),
				hint: '🌱 ' + _t(more === 1 ? 'About 1 day to {level}' : 'About {count} days to {level}', { count: more, level: _t(next[1]) }),
				actions: []
			};
		}
	}
	return null;
}

function suggestionSnoozes() {
	try { return JSON.parse(localStorage.getItem(SUGGESTION_DISMISS_KEY)) || {}; } catch (e) { return {}; }
}
function snoozeSuggestion(tileId, kind) {
	const snoozes = suggestionSnoozes();
	snoozes[`${tileId}:${kind}`] = Date.now() + SUGGESTION_SNOOZE_DAYS * 86400000;
	try { localStorage.setItem(SUGGESTION_DISMISS_KEY, JSON.stringify(snoozes)); } catch (e) {}
}

// The single most useful suggestion for a tile, or null if it needs none.
function tileSuggestion(raw) {
	if (!raw || raw.frequency_mode === 'once' || tilePlant(raw, 0).finished) return null;
	const doneLogs = (raw.task_logs || []).filter(l => l.status === 'done' || l.status === 'completed');
	const lastDone = doneLogs.map(logDay).sort().pop() || '';
	const health = calculateHealth(raw);
	const snoozes = suggestionSnoozes();
	return [
		staleSuggestion(raw, doneLogs, lastDone),
		scheduleSuggestion(raw, doneLogs, health),
		skipSuggestion(raw),
		timingSuggestion(raw, doneLogs),
		milestoneSuggestion(raw, health)
	].find(s => s && !(snoozes[`${raw.id}:${s.kind}`] > Date.now())) || null;
}

// Replace a tile's schedule with specific weekdays.
async function setWeeklySchedule(tileId, days) {
	const raw = rawTiles[tileId];
	const { error: clearError } = await supa.from('task_frequency_days').delete().eq('task_id', tileId);
	if (clearError) throw clearError;
	const { data, error } = await supa.from('task_frequency_days')
		.insert(days.map(day => ({ task_id: tileId, day_of_week: day })))
		.select();
	if (error) throw error;
	const { error: taskError } = await supa.from('tasks').update({ frequency_mode: 'weekly' }).eq('id', tileId);
	if (taskError) throw taskError;
	raw.task_frequency_days = data || [];
	raw.frequency_mode = 'weekly';
}

async function applySuggestionAction(tileId, action) {
	const raw = rawTiles[tileId];
	const displayTile = tiles.find(t => t.id === tileId);
	if (action.id === 'restart') {
		await quickLog(tileId, 'done');
	} else if (action.id === 'schedule') {
		await setWeeklySchedule(tileId, action.days);
	} else if (action.id === 'timing') {
		const { error } = await supa.from('tasks').update({ time_of_day: [action.value] }).eq('id', tileId);
		if (error) throw error;
		raw.time_of_day = [action.value];
	} else if (action.id === 'complete') {
		const { error } = await supa.from('tasks').update({ status: 'completed' }).eq('id', tileId);
		if (error) throw error;
		raw.status = 'completed';
		if (displayTile) displayTile.taskStatus = 'completed';
	}
	if (displayTile) {
		const health = calculateHealth(raw);
		const plant = healthToPlant(health);
		displayTile.emoji = plant.emoji;
		displayTile.health = health;
		displayTile.healthLabel = plant.label;
		displayTile.healthColor = plant.color;
	}
	openTilePopup(tileId);
	applyFilters();
	scheduleReminders();
}

function renderTileSuggestion(raw, tileId) {
	const mount = document.getElementById('tileSuggestionMount');
	if (!mount) return;
	const suggestion = tileSuggestion(raw);
	if (!suggestion) { mount.innerHTML = ''; return; }
	const button = 'px-3 py-1.5 rounded-lg text-xs font-semibold transition disabled:opacity-50';
	mount.innerHTML = `<div class="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-3">
		<div class="text-xs font-semibold text-emerald-700 mb-1">🌱 How to grow</div>
		<div class="text-sm text-slate-700">${suggestion.text}</div>
		<div id="suggestionError" class="hidden mt-1 text-xs text-red-500">That didn't save. Please try again.</div>
		<div class="flex flex-wrap gap-2 mt-2">
			${suggestion.actions.map((a, i) => `<button type="button" data-suggestion-action="${i}" class="${button} bg-emerald-600 text-white hover:bg-emerald-700">${a.label}</button>`).join('')}
			<button type="button" data-suggestion-dismiss class="${button} text-slate-500 hover:bg-emerald-100">Not now</button>
		</div>
	</div>`;
	mount.querySelector('[data-suggestion-dismiss]').addEventListener('click', () => {
		snoozeSuggestion(tileId, suggestion.kind);
		window.track?.('suggestion_dismissed', { kind: suggestion.kind });
		renderTileSuggestion(raw, tileId);
		applyFilters();
	});
	mount.querySelectorAll('[data-suggestion-action]').forEach(btn => {
		btn.addEventListener('click', async () => {
			mount.querySelectorAll('button').forEach(b => { b.disabled = true; });
			try {
				const action = suggestion.actions[Number(btn.dataset.suggestionAction)];
				await applySuggestionAction(tileId, action);
				window.track?.('suggestion_applied', { kind: suggestion.kind, action: action.id });
			} catch (e) {
				console.error('Suggestion action failed:', e);
				mount.querySelectorAll('button').forEach(b => { b.disabled = false; });
				document.getElementById('suggestionError')?.classList.remove('hidden');
			}
		});
	});
}

// ---- Per-tile reminder helpers ----
// Turn a preset key into a concrete future Date (local time).
function computeReminderAt(preset) {
	const d = new Date();
	if (preset === '1h') { d.setHours(d.getHours() + 1); return d; }
	if (preset === '3h') { d.setHours(d.getHours() + 3); return d; }
	if (preset === 'eve') { d.setHours(18, 0, 0, 0); if (d <= new Date()) d.setDate(d.getDate() + 1); return d; }
	if (preset === 'tom9') { d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d; }
	if (preset === 'tomeve') { d.setDate(d.getDate() + 1); d.setHours(18, 0, 0, 0); return d; }
	if (preset === 'week') { d.setDate(d.getDate() + 7); d.setHours(9, 0, 0, 0); return d; }
	return null;
}

// Friendly local display of a stored reminder timestamp.
function formatReminderAt(iso) {
	if (!iso) return '';
	const d = new Date(iso);
	if (isNaN(d.getTime())) return '';
	return d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// Value for a <input type="datetime-local"> (local wall-clock, no timezone).
function toLocalInputValue(d) {
	const p = n => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---- Styled dropdown (icon left, text right) ----
// Renders a custom select into `mount`. config = {options:[{value,icon,label}],
// value, display?, placeholder?, onSelect(value)}. `display` overrides the button
// face when the current value isn't one of the options (e.g. the reminder time).
function lwSelect(mount, config) {
	if (!mount) return;
	const opts = config.options || [];
	const compact = !!config.compact; // no icons, smaller text, no truncation
	const sel = opts.find(o => o.value === config.value);
	const disp = config.display || sel || { icon: '', label: config.placeholder || 'Select…' };
	mount.classList.add('relative', 'lw-select');
	mount.innerHTML = `
		<button type="button" class="lw-select-btn w-full flex items-center justify-between gap-2 border border-slate-300 px-3 py-2 rounded-lg bg-white text-xs hover:bg-slate-50 transition">
			<span class="flex items-center gap-2 min-w-0">${compact ? '' : `<span class="text-base leading-none">${disp.icon || ''}</span>`}<span class="truncate">${escapeHtml(disp.label || '')}</span></span>
			<span class="text-slate-400 text-xs">▼</span>
		</button>
		<div class="lw-select-menu hidden absolute left-0 right-0 mt-1 rounded-xl bg-white shadow-xl shadow-slate-900/10 border border-slate-200/80 p-1 z-[60] max-h-60 overflow-y-auto">
			${opts.map(o => `
				<button type="button" class="lw-opt w-full flex items-center gap-3 px-3 py-2 rounded-lg ${compact ? 'text-xs' : 'text-sm'} text-left hover:bg-slate-100 transition ${o.value === config.value ? 'bg-slate-50 font-semibold' : ''}" data-value="${String(o.value).replace(/"/g, '&quot;')}">
					${compact ? '' : `<span class="text-base w-5 text-center leading-none">${o.icon || ''}</span>`}
					<span class="flex-1 min-w-0 ${compact ? '' : 'truncate'}">${escapeHtml(o.label)}</span>
					${o.value === config.value ? '<span class="text-emerald-500">✓</span>' : ''}
				</button>`).join('')}
		</div>`;
	const btn = mount.querySelector('.lw-select-btn');
	const menu = mount.querySelector('.lw-select-menu');
	btn.addEventListener('click', (e) => {
		e.stopPropagation();
		const wasHidden = menu.classList.contains('hidden');
		document.querySelectorAll('.lw-select-menu').forEach(m => m.classList.add('hidden')); // close others
		menu.classList.toggle('hidden', !wasHidden);
	});
	menu.querySelectorAll('.lw-opt').forEach(o => {
		o.addEventListener('click', (e) => {
			e.stopPropagation();
			menu.classList.add('hidden');
			config.onSelect(o.dataset.value);
		});
	});
	// Close open menus when clicking anywhere outside a dropdown (registered once).
	if (!window.__lwSelectGlobal) {
		window.__lwSelectGlobal = true;
		document.addEventListener('click', (e) => {
			if (!e.target.closest('.lw-select')) {
				document.querySelectorAll('.lw-select-menu').forEach(m => m.classList.add('hidden'));
			}
		});
	}
}

// Multi-select variant of lwSelect (icon left, text right, checkmarks). Toggling
// an option updates in place and keeps the menu open; config.onToggle(value,
// selectedArray) persists. Shares the outside-click closer with lwSelect.
function lwMultiSelect(mount, config) {
	if (!mount) return;
	const opts = config.options || [];
	const selected = new Set(config.values || []);
	mount.classList.add('relative', 'lw-select');
	const faceHtml = () => {
		const chosen = opts.filter(o => selected.has(o.value));
		if (!chosen.length) return `<span class="text-slate-400">${config.placeholder || 'Select…'}</span>`;
		return chosen.map(o => `${o.icon || ''} ${escapeHtml(o.label)}`).join(', ');
	};
	const render = (keepOpen) => {
		mount.innerHTML = `
			<button type="button" class="lw-select-btn w-full flex items-center justify-between gap-2 border border-slate-300 px-3 py-2 rounded-lg bg-white text-xs hover:bg-slate-50 transition">
				<span class="min-w-0 truncate">${faceHtml()}</span>
				<span class="text-slate-400 text-xs">▼</span>
			</button>
			<div class="lw-select-menu ${keepOpen ? '' : 'hidden'} absolute left-0 right-0 mt-1 rounded-xl bg-white shadow-xl shadow-slate-900/10 border border-slate-200/80 p-1 z-[60] max-h-60 overflow-y-auto">
				${opts.map(o => `
					<button type="button" class="lw-opt w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-left hover:bg-slate-100 transition ${selected.has(o.value) ? 'bg-slate-50 font-semibold' : ''}" data-value="${String(o.value).replace(/"/g, '&quot;')}">
						<span class="text-base w-5 text-center leading-none">${o.icon || ''}</span>
						<span class="flex-1 min-w-0 truncate">${escapeHtml(o.label)}</span>
						${selected.has(o.value) ? '<span class="text-emerald-500">✓</span>' : ''}
					</button>`).join('')}
			</div>`;
		const btn = mount.querySelector('.lw-select-btn');
		const menu = mount.querySelector('.lw-select-menu');
		btn.addEventListener('click', (e) => {
			e.stopPropagation();
			const wasHidden = menu.classList.contains('hidden');
			document.querySelectorAll('.lw-select-menu').forEach(m => m.classList.add('hidden'));
			menu.classList.toggle('hidden', !wasHidden);
		});
		menu.querySelectorAll('.lw-opt').forEach(o => {
			o.addEventListener('click', (e) => {
				e.stopPropagation();
				const v = o.dataset.value;
				if (selected.has(v)) selected.delete(v); else selected.add(v);
				if (config.onToggle) config.onToggle(v, Array.from(selected));
				render(true); // re-render but keep the menu open for more picks
			});
		});
	};
	render(false);
	if (!window.__lwSelectGlobal) {
		window.__lwSelectGlobal = true;
		document.addEventListener('click', (e) => {
			if (!e.target.closest('.lw-select')) {
				document.querySelectorAll('.lw-select-menu').forEach(m => m.classList.add('hidden'));
			}
		});
	}
}

// Save the popup's name field on Enter, blur or close, and show it on the board at once.
function wireTileName(raw, tileId) {
	const input = document.getElementById('tileNameInput');
	if (!input) return;
	const setName = name => {
		raw.name = name;
		const displayTile = tiles.find(t => t.id === tileId);
		if (displayTile) displayTile.name = name;
		applyFilters(); // redraw the board behind the popup
	};
	input.addEventListener('keydown', e => {
		if (e.key === 'Enter') {
			e.preventDefault();
			input.blur();
		}
	});
	input.addEventListener('blur', async () => {
		const newName = input.value.trim();
		const previous = raw.name;
		if (!newName || newName === previous) return;
		setName(newName);
		const { error } = await supa.from('tasks').update({ name: newName }).eq('id', tileId);
		if (error) {
			console.error('Name update error:', error);
			if (raw.name === newName) setName(previous); // unless renamed again meanwhile
		}
	});
}

// Autosave the popup's notes while typing and when the field loses focus.
function wireTileNotes(raw, tileId) {
	const input = document.getElementById('tileNotesInput');
	if (!input) return;
	const errorEl = document.getElementById('tileNotesError');
	input.value = raw.notes || '';
	let timer;
	const save = async () => {
		clearTimeout(timer);
		const text = input.value;
		if (text === (raw.notes || '')) return;
		const previous = raw.notes;
		raw.notes = text || null;
		const { error } = await supa.from('tasks').update({ notes: raw.notes }).eq('id', tileId);
		if (error) raw.notes = previous; // still differs, so the next edit or blur retries
		if (errorEl) errorEl.classList.toggle('hidden', !error);
	};
	input.addEventListener('input', () => {
		clearTimeout(timer);
		timer = setTimeout(save, 600);
	});
	input.addEventListener('blur', save);
}

// Persist a tile's reminder (Date or null) and re-sync device notifications.
async function setTileReminder(tileId, dateOrNull) {
	const iso = dateOrNull ? dateOrNull.toISOString() : null;
	if (rawTiles[tileId]) rawTiles[tileId].reminder_at = iso;
	await supa.from('tasks').update({ reminder_at: iso }).eq('id', tileId);
	if (typeof notifiedReminderIds !== 'undefined') notifiedReminderIds.delete(tileId); // allow re-notify if re-armed
	scheduleReminders();
	if (typeof refreshNotifications === 'function') refreshNotifications();
	if (dateOrNull) window.maybeAskNotif?.('reminder');
}

// Notifications (bell, device notifications, settings) live in notify.js.

// ---- Tag Operations ----
async function toggleTag(tagId) {
	if (!activeTileId) return;
	const raw = rawTiles[activeTileId];
	if (!raw) return;
	raw.tag_ids = raw.tag_ids || [];
	const idx = raw.tag_ids.indexOf(tagId);
	if (idx >= 0) {
		raw.tag_ids.splice(idx, 1);
	} else {
		raw.tag_ids.push(tagId);
	}
	const displayTile = tiles.find(t => t.id === activeTileId);
	if (displayTile) displayTile.tags = [...raw.tag_ids];
	applyFilters();
	await updateTask(raw.id, { tag_ids: raw.tag_ids });
}

// ---- Frequency Operations ----
async function setFrequency(mode) {
	if (!activeTileId) return;
	const raw = rawTiles[activeTileId];
	if (!raw) return;
	raw.frequency_mode = mode;
	const update = { frequency_mode: mode };
	if (mode !== 'weekly') {
		// Clear frequency days from DB and local
		await supa.from('task_frequency_days').delete().eq('task_id', activeTileId);
		raw.task_frequency_days = [];
	}
	// One-time defaults its date to today; routine clears the date entirely.
	if (mode === 'once') {
		if (!raw.end_date) { raw.end_date = todayLocal(); update.end_date = raw.end_date; }
	} else if (raw.end_date) {
		raw.end_date = null; update.end_date = null;
	}
	openTilePopup(activeTileId);
	applyFilters();
	await updateTask(activeTileId, update);
	scheduleReminders();
}

async function toggleWeeklyDay(day) {
	if (!activeTileId) return;
	const raw = rawTiles[activeTileId];
	if (!raw) return;
	raw.task_frequency_days = raw.task_frequency_days || [];
	const dayInt = parseInt(day);
	const existing = raw.task_frequency_days.find(d => d.day_of_week === dayInt);
	if (existing) {
		// Remove
		await supa.from('task_frequency_days').delete().eq('id', existing.id);
		raw.task_frequency_days = raw.task_frequency_days.filter(d => d.id !== existing.id);
	} else {
		// Add
		const { data, error } = await supa
			.from('task_frequency_days')
			.insert({ task_id: activeTileId, day_of_week: dayInt })
			.select()
			.single();
		if (data) raw.task_frequency_days.push(data);
		if (error) console.error('Freq day error:', error);
	}
	openTilePopup(activeTileId);
	applyFilters();
	scheduleReminders();
}

// ---- Log Operations ----
async function quickLog(tileId, status) {
	const raw = rawTiles[tileId];
	if (!raw) return;

	const today = todayLocal();

	// Check if there's already a log for today — update it instead of creating duplicate
	const existingLog = (raw.task_logs || []).find(l => {
		const logDate = logDay(l);
		return logDate === today && (l.status === 'done' || l.status === 'skipped' || l.status === 'completed');
	});

	if (existingLog) {
		// Update existing log
		existingLog.status = status;
		const { error } = await supa.from('task_logs').update({ status }).eq('id', existingLog.id);
		if (error) console.error('Quick log update error:', error);
	} else {
		// Insert new log
		const { data, error } = await supa
			.from('task_logs')
			.insert({ task_id: tileId, status, log_date: today })
			.select()
			.single();
		if (error) { console.error('Quick log error:', error); return; }
		if (data) {
			raw.task_logs = raw.task_logs || [];
			raw.task_logs.unshift(data);
		}
	}

	// Update display tile
	const displayTile = tiles.find(t => t.id === tileId);
	if (displayTile) {
		displayTile.status = status === 'done' ? 'done' : status === 'skipped' ? 'skipped' : 'noaction';
		displayTile.count = (raw.task_logs || []).length;
		// Use the latest log's log_date if available, else fallback to created_at, else now
		const latestLog = (raw.task_logs || [])[0];
		displayTile.lastUpdate = latestLog ? (latestLog.log_date || latestLog.created_at) : new Date().toISOString();
		const health = calculateHealth(raw);
		const plant = healthToPlant(health);
		displayTile.emoji = plant.emoji;
		displayTile.health = health;
		displayTile.healthLabel = plant.label;
		displayTile.healthColor = plant.color;
	}
	applyFilters();
	window.track?.(status === 'done' ? 'task_completed' : 'task_skipped', { source: 'card' });
	scheduleReminders(); // re-arm summaries so done items drop from today's carryover
}

async function deleteLog(logId) {
	if (!activeTileId) return;
	const raw = rawTiles[activeTileId];
	if (!raw) return;
	raw.task_logs = (raw.task_logs || []).filter(l => l.id !== logId);
	const displayTile = tiles.find(t => t.id === activeTileId);
	if (displayTile) displayTile.count = raw.task_logs.length;
	openTilePopup(activeTileId);
	await supa.from('task_logs').delete().eq('id', logId);
}

// ---- Delete Tile ----
async function deleteTile() {
	if (!activeTileId) return;
	// Remove any stored attachment files first (the metadata rows cascade with
	// the task, but the storage objects must be cleared explicitly).
	try {
		const { data: atts } = await supa.from('task_attachments').select('path').eq('task_id', activeTileId);
		if (atts && atts.length) await supa.storage.from('attachments').remove(atts.map(a => a.path));
	} catch (e) { console.error('attachment cleanup error:', e); }
	// Delete related records then task
	await supa.from('task_logs').delete().eq('task_id', activeTileId);
	await supa.from('task_frequency_days').delete().eq('task_id', activeTileId);
	await supa.from('tasks').delete().eq('id', activeTileId);
	delete rawTiles[activeTileId];
	tiles = tiles.filter(t => t.id !== activeTileId);
	closeTilePopup();
	applyFilters(); // re-render honoring the active filters (not the full list)
	scheduleReminders();
}

// ---- Attachments (photos / screenshots / files) ----
const ATTACH_BUCKET = 'attachments';

function escapeHtml(s) {
	return String(s == null ? '' : s)
		.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Load and render a task's attachments into #attachmentList (uses signed URLs
// because the bucket is private).
async function renderAttachments(taskId) {
	const listEl = document.getElementById('attachmentList');
	if (!listEl) return;
	const { data, error } = await supa
		.from('task_attachments')
		.select('*')
		.eq('task_id', taskId)
		.order('created_at', { ascending: false });
	if (error) {
		listEl.innerHTML = '<div class="text-xs text-red-400 col-span-full">Could not load attachments.</div>';
		return;
	}
	if (!data || !data.length) {
		listEl.innerHTML = isPremiumUser()
			? '<div class="text-xs text-slate-400 col-span-full">No attachments yet.</div>'
			: '<button type="button" id="attachUpsell" class="col-span-full text-left text-xs text-slate-500 bg-purple-50 border border-purple-100 rounded-lg px-3 py-2 hover:bg-purple-100 transition">✨ Attach photos, screenshots & files with <span class="font-semibold text-purple-600">Premium</span> — tap to upgrade.</button>';
		const upsell = document.getElementById('attachUpsell');
		if (upsell) upsell.addEventListener('click', () => openUpgradeCheckout());
		return;
	}
	const items = await Promise.all(data.map(async att => {
		let url = null;
		try {
			const { data: signed } = await supa.storage.from(ATTACH_BUCKET).createSignedUrl(att.path, 3600);
			url = signed ? signed.signedUrl : null;
		} catch (e) { /* leave url null */ }
		return { att, url };
	}));
	ensureGalleryStyles();
	const images = items.filter(({ att, url }) => url && (att.mime || '').startsWith('image/'));
	const files = items.filter(it => !images.includes(it));
	const delBtn = (att, extra) => `<button type="button" class="att-del ${extra}" data-id="${att.id}" data-path="${escapeHtml(att.path)}" title="Delete">&times;</button>`;
	let html = '';
	if (images.length) {
		const multi = images.length > 1;
		html += `<div class="lwg-hero" tabindex="0">
			<img class="lwg-hero-img" src="${images[0].url}" alt="${escapeHtml(images[0].att.name || '')}" />
			${multi ? `<button type="button" class="lwg-arrow lwg-prev" aria-label="Previous">&#8249;</button>
			<button type="button" class="lwg-arrow lwg-next" aria-label="Next">&#8250;</button>` : ''}
			<span class="lwg-count">${multi ? `1 / ${images.length}` : '⤢'}</span>
			${delBtn(images[0].att, 'lwg-del')}
		</div>`;
		if (multi) {
			html += `<div class="lwg-thumbs">${images.map(({ att, url }, i) =>
				`<button type="button" class="lwg-thumb${i === 0 ? ' is-active' : ''}" data-i="${i}"><img src="${url}" alt="${escapeHtml(att.name || '')}" loading="lazy" /></button>`).join('')}</div>`;
		}
	}
	if (files.length) {
		html += `<div class="grid grid-cols-3 sm:grid-cols-4 gap-2 mt-2">${files.map(({ att, url }) => {
			const name = escapeHtml(att.name || 'file');
			return `<div class="relative group">
				<a href="${url || '#'}" target="_blank" rel="noopener" class="block"><div class="w-full h-20 flex flex-col items-center justify-center rounded-lg bg-slate-100 border border-slate-200 text-slate-500"><span class="text-2xl leading-none">📄</span><span class="text-[10px] px-1 mt-1 truncate w-full text-center">${name}</span></div></a>
				${delBtn(att, 'absolute top-1 right-1 grid place-items-center bg-black/50 hover:bg-black/70 text-white rounded-full w-5 h-5 text-xs opacity-0 group-hover:opacity-100 transition')}
			</div>`;
		}).join('')}</div>`;
	}
	listEl.className = 'mb-2';
	listEl.innerHTML = html;
	if (images.length) wireAttachmentGallery(listEl, images);
	listEl.querySelectorAll('.att-del').forEach(b => b.addEventListener('click', async (e) => {
		e.preventDefault();
		e.stopPropagation();
		if (!confirm(_t('Delete this attachment?'))) return;
		await deleteAttachment(b.dataset.id, b.dataset.path, taskId);
	}));
}

// ---- Photo gallery (hero carousel + thumbnails + full-screen viewer) ----
function ensureGalleryStyles() {
	if (document.getElementById('lwgStyles')) return;
	const s = document.createElement('style');
	s.id = 'lwgStyles';
	s.textContent = `
.lwg-hero{position:relative;width:100%;aspect-ratio:16/10;max-height:15rem;border-radius:14px;overflow:hidden;background:var(--lw-soft,#f3f0fb);cursor:zoom-in;outline:none}
.lwg-hero-img{width:100%;height:100%;object-fit:cover;display:block;transition:opacity .18s}
.lwg-arrow{position:absolute;top:50%;transform:translateY(-50%);width:34px;height:34px;border-radius:999px;display:grid;place-items:center;font-size:24px;line-height:1;padding-bottom:3px;background:rgba(255,255,255,.88);color:#33304a;box-shadow:0 2px 8px rgba(40,30,80,.18);border:0;cursor:pointer;opacity:.9;transition:opacity .15s,transform .15s}
.lwg-arrow:hover{opacity:1;transform:translateY(-50%) scale(1.07)}
.lwg-prev{left:10px}.lwg-next{right:10px}
.lwg-count{position:absolute;right:10px;bottom:10px;font-size:11px;font-weight:700;padding:3px 9px;border-radius:999px;background:rgba(255,255,255,.88);color:#33304a;pointer-events:none}
.lwg-del{position:absolute;top:10px;right:10px;width:26px;height:26px;border-radius:999px;display:grid;place-items:center;font-size:16px;background:rgba(255,255,255,.88);color:#cf5b55;border:0;cursor:pointer;opacity:0;transition:opacity .15s}
.lwg-hero:hover .lwg-del,.lwg-hero:focus-within .lwg-del{opacity:1}
@media (hover:none){.lwg-del{opacity:1}}
.lwg-thumbs{display:flex;gap:6px;margin-top:8px;overflow-x:auto;padding-bottom:2px;scrollbar-width:thin}
.lwg-thumb{flex:0 0 auto;width:60px;height:44px;border-radius:8px;overflow:hidden;padding:0;border:2px solid transparent;opacity:.6;cursor:pointer;transition:opacity .15s,border-color .15s;background:none}
.lwg-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.lwg-thumb:hover{opacity:.9}
.lwg-thumb.is-active{opacity:1;border-color:var(--lw-brand,#6b5fd6)}
.lwg-lb{position:fixed;inset:0;z-index:5000;display:flex;flex-direction:column;align-items:center;justify-content:center;background:rgba(24,21,40,.92);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
.lwg-lb-stage{position:relative;flex:1;width:100%;display:flex;align-items:center;justify-content:center;padding:56px 64px 8px;min-height:0;touch-action:pan-y}
.lwg-lb-img{max-width:100%;max-height:100%;object-fit:contain;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.35)}
.lwg-lb .lwg-arrow{width:46px;height:46px;font-size:32px}
.lwg-lb .lwg-prev{left:14px}.lwg-lb .lwg-next{right:14px}
.lwg-lb-top{position:absolute;top:12px;left:16px;right:12px;display:flex;align-items:center;justify-content:space-between;color:#eeebfa;font-size:13px;font-weight:700}
.lwg-lb-close{width:38px;height:38px;border-radius:999px;border:0;background:rgba(255,255,255,.14);color:#fff;font-size:22px;cursor:pointer}
.lwg-lb-close:hover{background:rgba(255,255,255,.26)}
.lwg-lb .lwg-thumbs{justify-content:center;max-width:100%;padding:8px 16px 16px;margin:0}
.lwg-lb .lwg-thumb{width:72px;height:52px}
@media (max-width:640px){.lwg-lb-stage{padding:56px 8px 8px}.lwg-lb .lwg-arrow{width:38px;height:38px;font-size:26px}.lwg-lb .lwg-prev{left:6px}.lwg-lb .lwg-next{right:6px}}
`;
	document.head.appendChild(s);
}

// Swipe left/right on touch devices.
function addSwipe(el, onPrev, onNext) {
	let x0 = null, y0 = null;
	el.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
	el.addEventListener('touchend', e => {
		if (x0 == null) return;
		const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
		x0 = null;
		if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) (dx > 0 ? onPrev : onNext)();
	});
}

function wireAttachmentGallery(root, images) {
	const hero = root.querySelector('.lwg-hero');
	const img = hero.querySelector('.lwg-hero-img');
	const count = hero.querySelector('.lwg-count');
	const del = hero.querySelector('.lwg-del');
	const thumbs = Array.from(root.querySelectorAll('.lwg-thumbs .lwg-thumb'));
	const n = images.length;
	let idx = 0;
	const show = (i) => {
		idx = (i + n) % n;
		const { att, url } = images[idx];
		img.src = url;
		img.alt = att.name || '';
		if (n > 1) count.textContent = `${idx + 1} / ${n}`;
		del.dataset.id = att.id;
		del.dataset.path = att.path;
		thumbs.forEach((t, j) => t.classList.toggle('is-active', j === idx));
		if (thumbs[idx]) thumbs[idx].scrollIntoView({ block: 'nearest', inline: 'nearest' });
	};
	const prev = hero.querySelector('.lwg-prev'), next = hero.querySelector('.lwg-next');
	if (prev) prev.addEventListener('click', e => { e.stopPropagation(); show(idx - 1); });
	if (next) next.addEventListener('click', e => { e.stopPropagation(); show(idx + 1); });
	thumbs.forEach(t => t.addEventListener('click', () => show(+t.dataset.i)));
	hero.addEventListener('keydown', e => {
		if (e.key === 'ArrowLeft') { e.preventDefault(); show(idx - 1); }
		else if (e.key === 'ArrowRight') { e.preventDefault(); show(idx + 1); }
		else if (e.key === 'Enter') openLightbox(images, idx, show);
	});
	if (n > 1) addSwipe(hero, () => show(idx - 1), () => show(idx + 1));
	hero.addEventListener('click', e => {
		if (e.target.closest('.lwg-arrow, .att-del')) return;
		openLightbox(images, idx, show);
	});
}

// Full-screen viewer; onChange syncs the in-panel carousel to the last photo seen.
function openLightbox(images, start, onChange) {
	ensureGalleryStyles();
	const n = images.length;
	let idx = start;
	const lb = document.createElement('div');
	lb.className = 'lwg-lb';
	lb.setAttribute('role', 'dialog');
	lb.setAttribute('aria-modal', 'true');
	lb.innerHTML = `
		<div class="lwg-lb-top"><span class="lwg-lb-count"></span><button type="button" class="lwg-lb-close" aria-label="Close">&times;</button></div>
		<div class="lwg-lb-stage">
			<img class="lwg-lb-img" alt="" />
			${n > 1 ? `<button type="button" class="lwg-arrow lwg-prev" aria-label="Previous">&#8249;</button>
			<button type="button" class="lwg-arrow lwg-next" aria-label="Next">&#8250;</button>` : ''}
		</div>
		${n > 1 ? `<div class="lwg-thumbs">${images.map(({ url }, i) => `<button type="button" class="lwg-thumb" data-i="${i}"><img src="${url}" alt="" /></button>`).join('')}</div>` : ''}`;
	const img = lb.querySelector('.lwg-lb-img');
	const count = lb.querySelector('.lwg-lb-count');
	const thumbs = Array.from(lb.querySelectorAll('.lwg-thumb'));
	const show = (i) => {
		idx = (i + n) % n;
		img.src = images[idx].url;
		img.alt = images[idx].att.name || '';
		count.textContent = n > 1 ? `${idx + 1} / ${n}` : (images[idx].att.name || '');
		thumbs.forEach((t, j) => t.classList.toggle('is-active', j === idx));
		if (thumbs[idx]) thumbs[idx].scrollIntoView({ block: 'nearest', inline: 'nearest' });
	};
	const close = () => {
		document.removeEventListener('keydown', onKey, true);
		lb.remove();
		if (onChange) onChange(idx);
	};
	const onKey = (e) => {
		if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
		else if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); show(idx - 1); }
		else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); show(idx + 1); }
	};
	document.addEventListener('keydown', onKey, true);
	lb.querySelector('.lwg-lb-close').addEventListener('click', close);
	const prev = lb.querySelector('.lwg-prev'), next = lb.querySelector('.lwg-next');
	if (prev) prev.addEventListener('click', () => show(idx - 1));
	if (next) next.addEventListener('click', () => show(idx + 1));
	thumbs.forEach(t => t.addEventListener('click', () => show(+t.dataset.i)));
	const stage = lb.querySelector('.lwg-lb-stage');
	stage.addEventListener('click', e => { if (e.target === stage) close(); });
	if (n > 1) addSwipe(stage, () => show(idx - 1), () => show(idx + 1));
	document.body.appendChild(lb);
	show(idx);
}

const ATTACH_MAX_BYTES = 10 * 1024 * 1024; // 10 MB, mirrors the bucket cap

// Downscale + re-encode large photos/screenshots before upload to save storage
// and bandwidth. Non-images (and animated GIFs) pass through untouched; if
// compression wouldn't help, the original is kept.
async function compressImage(file, maxDim = 1600, quality = 0.82) {
	if (!file.type || !file.type.startsWith('image/') || file.type === 'image/gif') return file;
	try {
		const dataUrl = await new Promise((resolve, reject) => {
			const fr = new FileReader();
			fr.onload = () => resolve(fr.result);
			fr.onerror = reject;
			fr.readAsDataURL(file);
		});
		const img = await new Promise((resolve, reject) => {
			const im = new Image();
			im.onload = () => resolve(im);
			im.onerror = reject;
			im.src = dataUrl;
		});
		const { width, height } = img;
		// Already modest in both size and dimensions — no point re-encoding.
		if (width <= maxDim && height <= maxDim && file.size < 1024 * 1024) return file;
		const scale = Math.min(1, maxDim / Math.max(width, height));
		const w = Math.round(width * scale), h = Math.round(height * scale);
		const canvas = document.createElement('canvas');
		canvas.width = w; canvas.height = h;
		canvas.getContext('2d').drawImage(img, 0, 0, w, h);
		const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
		if (!blob || blob.size >= file.size) return file; // compression didn't help
		const base = (file.name || 'photo').replace(/\.[^.]+$/, '');
		return new File([blob], base + '.jpg', { type: 'image/jpeg', lastModified: file.lastModified || undefined });
	} catch (e) {
		console.error('image compress error:', e);
		return file;
	}
}

// Upload one or more files for a task, then re-render the grid.
async function uploadAttachments(taskId, files, btnEl) {
	const { data: { session } } = await supa.auth.getSession();
	if (!session) { alert(_t('Please sign in to add attachments.')); return; }
	// Premium-only. RLS enforces this too, but fail early with a clear prompt.
	if (!(session.user.app_metadata && session.user.app_metadata.premium)) {
		openUpgradeCheckout();
		return;
	}
	const userId = session.user.id;
	const origLabel = btnEl ? btnEl.textContent : '';
	if (btnEl) { btnEl.disabled = true; btnEl.textContent = '⏳ Uploading…'; }
	try {
		for (const original of files) {
			const file = await compressImage(original); // shrink big images first
			if (file.size > ATTACH_MAX_BYTES) {
				alert(_t('"{name}" is larger than 10 MB (even after compression) and was skipped.', { name: original.name }));
				continue;
			}
			const safe = (file.name || 'file').replace(/[^\w.\-]+/g, '_').slice(-80);
			const path = `${userId}/${taskId}/${crypto.randomUUID()}-${safe}`;
			const { error: upErr } = await supa.storage.from(ATTACH_BUCKET).upload(path, file, {
				contentType: file.type || 'application/octet-stream',
				upsert: false
			});
			if (upErr) { console.error('upload error:', upErr); alert(_t('Upload failed:') + ' ' + (upErr.message || _t('unknown error'))); continue; }
			const { error: insErr } = await supa.from('task_attachments').insert({
				task_id: taskId, user_id: userId, path, name: file.name, mime: file.type || null, size: file.size || null
			});
			if (insErr) {
				console.error('metadata insert error:', insErr);
				await supa.storage.from(ATTACH_BUCKET).remove([path]); // roll back the orphaned file
			}
		}
	} finally {
		if (btnEl) { btnEl.disabled = false; btnEl.textContent = origLabel; }
	}
	await renderAttachments(taskId);
}

async function deleteAttachment(id, path, taskId) {
	try { await supa.storage.from(ATTACH_BUCKET).remove([path]); } catch (e) { console.error('storage remove error:', e); }
	await supa.from('task_attachments').delete().eq('id', id);
	await renderAttachments(taskId);
}

// ---- Add New Tile ----
// ---- New Tile (type or dictate the title) ----
// Remembered voice-recognition language (BCP-47 tag).
function getVoiceLang() {
	try { return localStorage.getItem('lw_voice_lang') || 'en-US'; } catch (e) { return 'en-US'; }
}
function setVoiceLang(lang) {
	try { localStorage.setItem('lw_voice_lang', lang); } catch (e) {}
}

// ---- Settings ----
function setSettingsTab(tab) {
	document.querySelectorAll('.settings-tab').forEach(b => {
		const on = b.dataset.stab === tab;
		b.classList.toggle('border-blue-500', on);
		b.classList.toggle('text-blue-600', on);
		b.classList.toggle('border-transparent', !on);
		b.classList.toggle('text-slate-400', !on);
	});
	const app = document.getElementById('stabApp');
	const acc = document.getElementById('stabAccount');
	if (app) app.classList.toggle('hidden', tab !== 'app');
	if (acc) acc.classList.toggle('hidden', tab !== 'account');
}

function openSettings(initialTab) {
	setSettingsTab(initialTab === 'account' ? 'account' : 'app');
	const sel = document.getElementById('settingsVoiceLang');
	if (sel) sel.value = getVoiceLang();
	const iconSel = document.getElementById('settingsHealthIcons');
	if (iconSel) iconSel.value = getHealthIconStyle();
	const themeSel = document.getElementById('settingsTheme');
	if (themeSel) themeSel.value = getThemePref();
	const languageSel = document.getElementById('settingsLanguage');
	if (languageSel) languageSel.value = i18n.lang;
	window.mountNotifSettings?.();
	window.mountInterestsSettings?.();
	// Show the signed-in account email
	supa.auth.getSession().then(({ data }) => {
		const el = document.getElementById('settingsAccountEmail');
		if (!el) return;
		const email = data && data.session && data.session.user && data.session.user.email;
		el.textContent = email || 'Not signed in';
	});
	document.getElementById('settingsOverlay').classList.remove('hidden');
}
function closeSettings() {
	document.getElementById('settingsOverlay').classList.add('hidden');
}

// Sign the user out and return to the landing / sign-in page.
async function signOut() {
	const btn = document.getElementById('signOutBtn');
	if (btn) { btn.disabled = true; btn.textContent = 'Signing out…'; }
	try {
		await supa.auth.signOut();
	} catch (e) {
		console.error('Sign out error:', e);
	}
	// Clear the PostHog identity so the next user isn't merged with this one
	if (window.posthogReset) window.posthogReset();
	window.location.replace('index.html');
}

// ---- Data export ----
function downloadBlob(filename, mime, content) {
	const blob = new Blob([content], { type: mime });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url; a.download = filename;
	document.body.appendChild(a); a.click(); a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function csvCell(v) {
	if (v === null || v === undefined) return '';
	const s = Array.isArray(v) ? v.join('; ') : String(v);
	return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function csvRows(rows) { return rows.map(r => r.map(csvCell).join(',')).join('\r\n'); }

async function exportUserData(format) {
	if (!currentUserId) { alert(_t('Please sign in first.')); return; }
	const { data: tasks, error: tErr } = await supa
		.from('tasks').select('*, task_logs(*), task_frequency_days(*)').eq('user_id', currentUserId);
	const { data: tags } = await supa.from('tags').select('*').eq('user_id', currentUserId);
	if (tErr) { alert(_t('Export failed:') + ' ' + tErr.message); return; }
	const stamp = todayLocal();

	if (format === 'json') {
		const payload = { exported_at: new Date().toISOString(), user_id: currentUserId, tags: tags || [], tasks: tasks || [] };
		downloadBlob(`fiblia-export-${stamp}.json`, 'application/json', JSON.stringify(payload, null, 2));
		return;
	}
	// CSV: one file for tiles, one for logs (both human-readable in a spreadsheet).
	const tileRows = [['id', 'name', 'frequency_mode', 'status', 'end_date', 'day_of_month', 'time_of_day', 'notes', 'created_at']];
	(tasks || []).forEach(t => tileRows.push([t.id, t.name, t.frequency_mode, t.status, t.end_date, t.day_of_month, t.time_of_day, t.notes || '', t.created_at]));
	downloadBlob(`fiblia-tiles-${stamp}.csv`, 'text/csv', csvRows(tileRows));

	const nameById = {}; (tasks || []).forEach(t => { nameById[t.id] = t.name; });
	const logRows = [['tile', 'log_date', 'status', 'note', 'created_at']];
	(tasks || []).forEach(t => (t.task_logs || []).forEach(l => logRows.push([nameById[t.id], l.log_date, l.status, l.note, l.created_at])));
	setTimeout(() => downloadBlob(`fiblia-logs-${stamp}.csv`, 'text/csv', csvRows(logRows)), 400);
}

// ---- Account deletion ----
function openDeleteAccount() {
	const note = document.getElementById('deleteAccountPremiumNote');
	if (note) note.classList.toggle('hidden', !isPremiumUser());
	const input = document.getElementById('deleteConfirmInput');
	const confirm = document.getElementById('confirmDeleteAccount');
	const err = document.getElementById('deleteAccountError');
	if (input) input.value = '';
	if (confirm) { confirm.disabled = true; confirm.textContent = 'Delete forever'; }
	if (err) { err.classList.add('hidden'); err.textContent = ''; }
	document.getElementById('deleteAccountOverlay').classList.remove('hidden');
	setTimeout(() => { if (input) input.focus(); }, 50);
}
function closeDeleteAccount() {
	document.getElementById('deleteAccountOverlay').classList.add('hidden');
}
async function confirmDeleteAccount() {
	const btn = document.getElementById('confirmDeleteAccount');
	const err = document.getElementById('deleteAccountError');
	const showErr = (m) => { if (err) { err.textContent = m; err.classList.remove('hidden'); } };
	if (btn) { btn.disabled = true; btn.textContent = 'Deleting…'; }
	try {
		const { data: { session } } = await supa.auth.getSession();
		const token = session && session.access_token;
		if (!token) { showErr('Session expired — please sign in again.'); if (btn) btn.textContent = 'Delete forever'; return; }
		const resp = await fetch(`${API_BASE}/api/delete-account`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
		});
		if (!resp.ok) {
			let msg = 'Deletion failed. Please try again or contact info@fiblia.com.';
			try { const j = await resp.json(); if (j && j.message) msg = j.message; } catch (e) {}
			showErr(msg);
			if (btn) { btn.disabled = false; btn.textContent = 'Delete forever'; }
			return;
		}
		if (window.posthogReset) window.posthogReset();
		try { await supa.auth.signOut(); } catch (e) {}
		window.location.replace('index.html');
	} catch (e) {
		showErr('Network error — please try again.');
		if (btn) { btn.disabled = false; btn.textContent = 'Delete forever'; }
	}
}

// A new tile gets the tag of the area being looked at (focus.js); the chip in the
// popup shows it and can be removed before creating.
let newTileTagId = null;
function setNewTileTag(id) {
	newTileTagId = id && TAGS_BY_ID[id] ? id : null;
	const box = document.getElementById('newTileTag');
	if (!box) return;
	box.classList.toggle('hidden', !newTileTagId);
	box.innerHTML = newTileTagId ? `<span class="inline-flex max-w-full items-center gap-1 rounded-full bg-white/70 border border-slate-200 px-3 py-1 text-xs font-medium text-slate-600"><span class="truncate" translate="no">🏷️ ${escapeHtml(tagPath(newTileTagId))}</span><button type="button" class="ml-1 text-slate-400 hover:text-red-500" aria-label="${escapeHtml(_t('Remove tag'))}">✕</button></span>` : '';
	box.querySelector('button')?.addEventListener('click', () => { setNewTileTag(null); document.getElementById('newTileInput')?.focus(); });
}

function addNewTile() {
	if (!currentUserId) return;
	stopTileDictation();
	setNewTileTag(window.lwCurrentArea?.());
	const input = document.getElementById('newTileInput');
	const status = document.getElementById('newTileMicStatus');
	if (input) input.value = '';
	if (status) { status.classList.add('hidden'); status.textContent = ''; }
	document.getElementById('newTileOverlay').classList.remove('hidden');
	setTimeout(() => { if (input) input.focus(); }, 50);
}

function closeNewTileModal() {
	stopTileDictation();
	document.getElementById('newTileOverlay').classList.add('hidden');
}

async function submitNewTile() {
	const input = document.getElementById('newTileInput');
	const name = (input && input.value || '').trim();
	if (!name) { if (input) input.focus(); return; }
	closeNewTileModal();
	const created = await createTileByName(name, 'once', { tagIds: newTileTagId ? [newTileTagId] : [] }); // handles insert + render + reminders
	if (created) window.requestTileIdeas?.(created.id); // background web ideas, only for tasks that need them
}

// --- Speech-to-text for the title ---
// Native Android uses the Capacitor speech-recognition plugin (the Web Speech
// API isn't available in the Android WebView); browsers fall back to it.
let webSpeechRecognizer = null;

function setMicStatus(msg, tone) {
	const el = document.getElementById('newTileMicStatus');
	if (!el) return;
	el.textContent = msg || '';
	el.className = `text-xs mb-3 ${tone === 'error' ? 'text-red-500' : tone === 'live' ? 'text-blue-600' : 'text-slate-500'}${msg ? '' : ' hidden'}`;
}

function setMicActive(active) {
	const btn = document.getElementById('newTileMicBtn');
	if (!btn) return;
	btn.classList.toggle('bg-red-100', active);
	btn.classList.toggle('border-red-300', active);
	btn.classList.toggle('animate-pulse', active);
}

async function startTileDictation() {
	const cap = window.Capacitor;
	const SR = cap && cap.Plugins && cap.Plugins.SpeechRecognition;
	const input = document.getElementById('newTileInput');

	// Native plugin path
	if (SR && cap.isNativePlatform && cap.isNativePlatform()) {
		try {
			const avail = await SR.available();
			if (!(avail && (avail.available === true || avail === true))) {
				setMicStatus('Speech recognition not available on this device.', 'error');
				return;
			}
			const perm = await SR.requestPermissions().catch(() => null);
			if (perm && perm.speechRecognition && perm.speechRecognition !== 'granted') {
				setMicStatus('Microphone permission denied.', 'error');
				return;
			}
			setMicActive(true);
			setMicStatus('🎙️ Listening… speak the title', 'live');
			const res = await SR.start({ language: getVoiceLang(), maxResults: 1, partialResults: false, popup: false });
			const text = res && res.matches && res.matches[0];
			if (text && input) input.value = text;
			setMicActive(false);
			setMicStatus(text ? '' : 'Didn\'t catch that — try again.', text ? '' : 'error');
			if (input) input.focus();
		} catch (e) {
			console.error('native dictation error:', e);
			setMicActive(false);
			setMicStatus('Could not start voice input.', 'error');
		}
		return;
	}

	// Web fallback (Chrome / PWA)
	const WebSR = window.SpeechRecognition || window.webkitSpeechRecognition;
	if (!WebSR) {
		setMicStatus('Voice input isn\'t supported here — please type the title.', 'error');
		return;
	}
	try {
		webSpeechRecognizer = new WebSR();
		webSpeechRecognizer.lang = getVoiceLang();
		webSpeechRecognizer.interimResults = false;
		webSpeechRecognizer.maxAlternatives = 1;
		setMicActive(true);
		setMicStatus('🎙️ Listening… speak the title', 'live');
		webSpeechRecognizer.onresult = (ev) => {
			const text = ev.results && ev.results[0] && ev.results[0][0] && ev.results[0][0].transcript;
			if (text && input) input.value = text.trim();
			if (input) input.focus();
		};
		webSpeechRecognizer.onerror = (ev) => {
			setMicActive(false);
			setMicStatus(ev.error === 'not-allowed' ? 'Microphone permission denied.' : 'Voice input error — please type.', 'error');
		};
		webSpeechRecognizer.onend = () => { setMicActive(false); setMicStatus(''); };
		webSpeechRecognizer.start();
	} catch (e) {
		console.error('web dictation error:', e);
		setMicActive(false);
		setMicStatus('Could not start voice input.', 'error');
	}
}

function stopTileDictation() {
	setMicActive(false);
	try {
		const cap = window.Capacitor;
		const SR = cap && cap.Plugins && cap.Plugins.SpeechRecognition;
		if (SR && cap.isNativePlatform && cap.isNativePlatform()) SR.stop().catch(() => {});
	} catch (e) {}
	if (webSpeechRecognizer) { try { webSpeechRecognizer.abort(); } catch (e) {} webSpeechRecognizer = null; }
}

// ---- Tags panel (UI in tagpanel.js) ----
function getDescendantIds(id) {
	const out = new Set();
	(function rec(pid) {
		TAGS.filter(t => t.parent_id === pid).forEach(c => { out.add(c.id); rec(c.id); });
	})(id);
	return out;
}

function openTagFilterPopup() { if (window.openTagPanel) window.openTagPanel(); }
function closeTagFilterPopup() { if (window.closeTagPanel) window.closeTagPanel(); else document.getElementById('tagFilterOverlay').classList.add('hidden'); }

function setTagFilter(tag) {
	activeTagFilter = tag;
	applyFilters();        // filter the gallery in the background
	updateFilterBar();
	// Keep the popup open and re-highlight the active tag (if it's showing).
	const overlay = document.getElementById('tagFilterOverlay');
	if (refreshTagTree && overlay && !overlay.classList.contains('hidden')) refreshTagTree();
}

function updateFilterBar() {
	// The tag filter now lives in the unified chip bar alongside search chips.
	renderSearchChips();
	// Keep the mobile filter button's count badge in sync.
	if (window.updateFilterCountBadge) window.updateFilterCountBadge();
}

// Is a task scheduled to occur on a specific date (by its frequency)?
function isTaskScheduledOnDate(task, dateObj) {
	const mode = task.frequency_mode || 'daily';
	if (mode === 'daily') return true;
	if (mode === 'monthly') {
		// Due only on its day-of-month (clamped to the month's last day).
		return monthlyDateFor(task, dateObj.getFullYear(), dateObj.getMonth()).getDate() === dateObj.getDate();
	}
	if (mode === 'weekly') {
		const freqDays = (task.task_frequency_days || []).map(d => d.day_of_week);
		return freqDays.includes(dateObj.getDay()) && isRepeatWeek(task, dateObj);
	}
	if (mode === 'once') {
		if (!task.end_date) return false;
		const iso = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
		return task.end_date === iso;
	}
	return true;
}

// Weekly tiles can repeat every N weeks (tasks.repeat_every, default 1),
// counted in Monday-start weeks from tasks.repeat_anchor (or the creation day).
function repeatEvery(task) {
	const n = parseInt(task && task.repeat_every, 10);
	return n >= 1 && n <= 12 ? n : 1;
}
function mondayOf(dateObj) {
	const d = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
	d.setDate(d.getDate() - (d.getDay() + 6) % 7);
	return d;
}
function isRepeatWeek(task, dateObj) {
	const n = repeatEvery(task);
	if (n === 1) return true;
	const a = String(task.repeat_anchor || task.created_at || '').slice(0, 10);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(a)) return true;
	const [y, m, d] = a.split('-').map(Number);
	const weeks = Math.round((mondayOf(dateObj) - mondayOf(new Date(y, m - 1, d))) / (7 * 86400000));
	return ((weeks % n) + n) % n === 0;
}

function isTileScheduledToday(tileId) {
	const raw = rawTiles[tileId];
	if (!raw) return false;
	return isTaskScheduledOnDate(raw, new Date());
}

// Reflect the current timeline filter on its button (if present in the DOM).
function syncTodayBtn() {
	const btn = document.getElementById('todayFilterBtn');
	if (!btn) return;
	if (activeTimelineFilter === 'today') {
		btn.classList.remove('bg-white');
		btn.classList.add('bg-blue-100', 'border-blue-400', 'text-blue-700');
	} else {
		btn.classList.remove('bg-blue-100', 'border-blue-400', 'text-blue-700');
		btn.classList.add('bg-white');
	}
}

function setTimelineFilter(key) {
	activeTimelineFilter = key;
	syncTodayBtn();
	applyFilters();
	updateFilterBar();
}

function toggleTodayFilter() {
	setTimelineFilter(activeTimelineFilter === 'today' ? null : 'today');
}

const STATUS_CYCLE = [
	{ key: null, label: '⭐ All', bg: 'bg-white' },
	{ key: 'done', label: '💪 Done', bg: 'bg-green-100' },
	{ key: 'skipped', label: '😢 Skip', bg: 'bg-yellow-100' },
	{ key: 'noaction', label: '💬 No Action', bg: 'bg-slate-100' }
];

// ---- Today Summary (done/skipped & remaining due) ----
// Bucket tiles by today's LOCAL log_date: done, skipped, and still
// scheduled-due-but-untouched. Read straight from the logs so it can't
// drift from a tile's cached status.
// Done, skipped and still-open tiles for a day (today by default).
function getTodaySummary(day) {
	const today = day || todayLocal();
	const dayDate = new Date(today + 'T00:00:00');
	const scheduledOn = t => {
		const raw = rawTiles[t.id];
		if (!raw) return false;
		if (!day) return isTileScheduledToday(t.id);
		const created = raw.created_at ? new Date(raw.created_at) : null;
		const createdDay = created && `${created.getFullYear()}-${String(created.getMonth() + 1).padStart(2, '0')}-${String(created.getDate()).padStart(2, '0')}`;
		return (!createdDay || createdDay <= today) && isTaskScheduledOnDate(raw, dayDate);
	};
	const done = [], skipped = [], remaining = [];
	(tiles || []).forEach(t => {
		const logs = (rawTiles[t.id] && rawTiles[t.id].task_logs) || [];
		const todayLog = logs.find(l => logDay(l) === today &&
			(l.status === 'done' || l.status === 'completed' || l.status === 'skipped'));
		if (todayLog) {
			(todayLog.status === 'skipped' ? skipped : done).push(t);
		} else if (!['completed', 'cancelled', 'failed'].includes(t.taskStatus) && scheduledOn(t)) {
			remaining.push(t); // scheduled today, not completed, no action yet
		}
	});
	return { done, skipped, remaining };
}

function refreshTodaySummaryCounts() {
	const { done, skipped, remaining } = getTodaySummary();
	const dc = document.getElementById('todayDoneCount');
	const rc = document.getElementById('todayRemainingCount');
	if (dc) dc.textContent = String(done.length + skipped.length);
	if (rc) rc.textContent = String(remaining.length);
}

function toggleTodaySummaryMenu(forceOpen) {
	const menu = document.getElementById('todaySummaryMenu');
	const btn = document.getElementById('todaySummaryBtn');
	if (!menu || !btn) return;
	const open = forceOpen !== undefined ? forceOpen : menu.classList.contains('hidden');
	menu.classList.toggle('hidden', !open);
	btn.setAttribute('aria-expanded', open ? 'true' : 'false');
	if (open) refreshTodaySummaryCounts();
}

// A row button that links to a tile's detail popup.
function todaySummaryRow(t, hover) {
	return `<button class="today-summary-row w-full flex items-center gap-2 px-2.5 py-2 rounded-lg ${hover} text-left transition" data-tile-id="${t.id}">
		<span class="text-lg shrink-0">${healthEmoji(t.healthLabel) || t.emoji}</span>
		<span translate="no" class="flex-1 text-sm font-medium text-slate-700 truncate">${escapeHtml(t.name)}</span>
	</button>`;
}

// Remaining tiles grouped by their (first) tag, groups in alphabetical order,
// tiles within a group by name. Returns HTML (or an em-dash placeholder).
function renderRemainingGrouped(remaining, rowHtml) {
	if (!remaining.length) return '<div class="text-center text-slate-300 text-xs py-3">—</div>';
	const groups = {};
	remaining.forEach(t => {
		const key = (t.tags && t.tags.length) ? t.tags[0] : '__untagged__';
		(groups[key] = groups[key] || []).push(t);
	});
	const label = k => k === '__untagged__' ? 'Untagged' : tagPath(k);
	return Object.keys(groups)
		.sort((a, b) => label(a).localeCompare(label(b)))
		.map(k => {
			const rows = groups[k]
				.sort((a, b) => a.name.localeCompare(b.name))
				.map(t => rowHtml ? rowHtml(t) : todaySummaryRow(t, 'hover:bg-slate-50')).join('');
			return `<div class="mb-2">
				<div class="text-xs font-semibold text-slate-500 px-2 mb-0.5">${escapeHtml(label(k))}</div>
				${rows}
			</div>`;
		}).join('');
}

function openTodaySummary(type) {
	const overlay = document.getElementById('todaySummaryOverlay');
	const titleEl = document.getElementById('todaySummaryTitle');
	const iconEl = document.getElementById('todaySummaryIcon');
	const body = document.getElementById('todaySummaryBody');
	const { done, skipped, remaining } = getTodaySummary();

	if (type === 'done') {
		titleEl.textContent = "Today's Log";
		iconEl.textContent = '✅';
		// Two-column table: Done on the left, Skip on the right.
		const column = (items, head, headClass, hover) => {
			const rows = items.length
				? items.map(t => todaySummaryRow(t, hover)).join('')
				: '<div class="text-center text-slate-300 text-xs py-6">—</div>';
			return `<div class="flex flex-col gap-0.5">
				<div class="sticky top-0 ${headClass} text-sm font-bold px-2 py-1.5 rounded-lg mb-1 text-center">${head} (${items.length})</div>
				${rows}
			</div>`;
		};
		body.innerHTML = (!done.length && !skipped.length)
			? '<div class="text-center text-slate-400 py-12 text-sm">Nothing logged yet today.</div>'
			: `<div class="grid grid-cols-2 gap-3 items-start">
				${column(done, '✅ Done', 'bg-green-100 text-green-700', 'hover:bg-green-50')}
				${column(skipped, '⏭️ Skip', 'bg-yellow-100 text-yellow-700', 'hover:bg-yellow-50')}
			</div>`;
	} else {
		titleEl.textContent = 'Remaining Today';
		iconEl.textContent = '📋';
		body.innerHTML = remaining.length
			? renderRemainingGrouped(remaining)
			: '<div class="text-center text-slate-400 py-12 text-sm">🎉 All done — nothing left for today!</div>';
	}

	body.querySelectorAll('.today-summary-row').forEach(row => {
		row.addEventListener('click', () => {
			closeTodaySummary();
			openTilePopup(row.getAttribute('data-tile-id'));
		});
	});

	toggleTodaySummaryMenu(false);
	overlay.classList.remove('hidden');
}

function closeTodaySummary() {
	document.getElementById('todaySummaryOverlay').classList.add('hidden');
}

// Combined day view: Done/Skip table plus what's left. Past days list what
// was missed, with a Done button that logs it for that day.
function openTodaySummaryCombined(day) {
	const today = todayLocal();
	day = day && day < today ? day : today;
	const isToday = day === today;
	const overlay = document.getElementById('todaySummaryOverlay');
	const titleEl = document.getElementById('todaySummaryTitle');
	const iconEl = document.getElementById('todaySummaryIcon');
	const body = document.getElementById('todaySummaryBody');
	const { done, skipped, remaining } = getTodaySummary(isToday ? undefined : day);
	titleEl.textContent = isToday ? "Today's Summary" : 'Day summary';
	iconEl.textContent = '📋';

	const shift = (key, days) => {
		const d = new Date(key + 'T00:00:00');
		d.setDate(d.getDate() + days);
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	};
	const dateText = new Date(day + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
	const dayLabel = isToday ? _t('Today') : day === shift(today, -1) ? `${_t('Yesterday')}, ${dateText}` : dateText;
	const navButton = 'grid place-items-center h-8 w-8 rounded-full text-lg text-slate-500 hover:bg-slate-100 transition disabled:opacity-30 disabled:hover:bg-transparent';

	const listOr = (items, hover) => items.length
		? items.map(t => todaySummaryRow(t, hover)).join('')
		: '<div class="text-center text-slate-300 text-xs py-3">—</div>';
	const col = (items, head, headClass, hover) =>
		`<div class="flex flex-col gap-0.5"><div class="${headClass} text-sm font-bold px-2 py-1.5 rounded-lg mb-1 text-center">${head} (${items.length})</div>${listOr(items, hover)}</div>`;
	const missedRow = t => `<div class="flex items-center gap-1"><div class="flex-1 min-w-0">${todaySummaryRow(t, 'hover:bg-slate-50')}</div><button type="button" data-mark-done="${t.id}" class="shrink-0 px-2 py-1 rounded-lg text-xs font-semibold bg-green-100 text-green-700 hover:bg-green-200 transition disabled:opacity-50">✅ ${_t('Done')}</button></div>`;

	body.innerHTML = `
		<div class="flex items-center justify-between gap-2 mb-3">
			<button type="button" data-day-shift="-1" class="${navButton}" aria-label="${_t('Previous day')}" title="${_t('Previous day')}">‹</button>
			<div class="flex items-center gap-2"><span class="text-sm font-semibold text-slate-700">${escapeHtml(dayLabel)}</span>${isToday ? '' : `<button type="button" data-day-today class="px-2 py-0.5 rounded-full text-xs font-semibold text-blue-600 bg-blue-50 hover:bg-blue-100 transition">${_t('Today')}</button>`}</div>
			<button type="button" data-day-shift="1" class="${navButton}" aria-label="${_t('Next day')}" title="${_t('Next day')}" ${isToday ? 'disabled' : ''}>›</button>
		</div>
		<div class="grid grid-cols-2 gap-3 items-start mb-4">
			${col(done, '✅ Done', 'bg-green-100 text-green-700', 'hover:bg-green-50')}
			${col(skipped, '⏭️ Skip', 'bg-yellow-100 text-yellow-700', 'hover:bg-yellow-50')}
		</div>
		<div>
			<div class="${isToday ? 'bg-blue-100 text-blue-700' : 'bg-rose-100 text-rose-700'} text-sm font-bold px-2 py-1.5 rounded-lg mb-1 text-center">${isToday ? '📋 Remaining' : '⏳ Missed'} (${remaining.length})</div>
			${renderRemainingGrouped(remaining, isToday ? null : missedRow)}
		</div>`;
	body.querySelectorAll('.today-summary-row').forEach(row => {
		row.addEventListener('click', () => { closeTodaySummary(); openTilePopup(row.getAttribute('data-tile-id')); });
	});
	body.querySelectorAll('[data-day-shift]').forEach(btn => {
		btn.addEventListener('click', () => openTodaySummaryCombined(shift(day, Number(btn.dataset.dayShift))));
	});
	body.querySelector('[data-day-today]')?.addEventListener('click', () => openTodaySummaryCombined());
	body.querySelectorAll('[data-mark-done]').forEach(btn => {
		btn.addEventListener('click', async () => {
			btn.disabled = true;
			await calMarkStatus(btn.dataset.markDone, day, 'done');
			window.track?.('task_completed', { source: 'past_day' });
			openTodaySummaryCombined(day);
		});
	});
	overlay.classList.remove('hidden');
}

// ---- Calendar & Filter menus ----
function openCalendarMenu() {
	// Reflect whether the Today filter is currently on.
	const t = document.getElementById('todayItemsBtn');
	if (t) {
		const on = activeTimelineFilter === 'today';
		t.classList.toggle('bg-blue-50', on);
		t.classList.toggle('border-blue-300', on);
		t.classList.toggle('text-blue-700', on);
	}
	document.getElementById('calendarMenuOverlay').classList.remove('hidden');
}
function closeCalendarMenu() { document.getElementById('calendarMenuOverlay').classList.add('hidden'); }
function openFilterMenu() { document.getElementById('filterMenuOverlay').classList.remove('hidden'); }
function closeFilterMenu() { document.getElementById('filterMenuOverlay').classList.add('hidden'); }

// Reflect the current status filter on its toolbar button.
function syncStatusBtn() {
	const cur = STATUS_CYCLE.find(s => s.key === activeStatusFilter) || STATUS_CYCLE[0];
	const btn = document.getElementById('statusFilterBtn');
	if (!btn) return;
	btn.classList.remove('bg-white', 'bg-green-100', 'bg-yellow-100', 'bg-slate-100', 'border-slate-800', 'text-slate-800');
	btn.classList.add(cur.bg);
	if (cur.key) {
		btn.classList.add('border-slate-800', 'text-slate-800');
	}
	btn.textContent = cur.label;
}

function setStatusFilter(key) {
	activeStatusFilter = key;
	syncStatusBtn();
	applyFilters();
	updateFilterBar();
}

function toggleStatusFilter() {
	const idx = STATUS_CYCLE.findIndex(s => s.key === activeStatusFilter);
	const next = STATUS_CYCLE[(idx + 1) % STATUS_CYCLE.length];
	setStatusFilter(next.key);
}

const LIFECYCLE_CYCLE = [
		{ key: 'active', label: '🔥 Active', bg: 'bg-orange-100 text-orange-700 border-orange-300' },
		{ key: 'all', label: '📊 All', bg: 'bg-white text-slate-700 border-slate-300' },
		{ key: 'completed', label: '✅ Completed', bg: 'bg-emerald-100 text-emerald-700 border-emerald-300' },
		{ key: 'cancelled', label: '🚫 Cancelled', bg: 'bg-rose-100 text-rose-700 border-rose-300' }
	];

// Reflect the current lifecycle filter on its toolbar button.
function syncLifecycleBtn() {
	const cur = LIFECYCLE_CYCLE.find(s => s.key === activeLifecycleFilter) || LIFECYCLE_CYCLE[0];
	const btn = document.getElementById('lifecycleFilterBtn');
	if (!btn) return;
	btn.className = `inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full border text-sm font-medium whitespace-nowrap shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md active:translate-y-0 ${cur.bg}`;
	btn.textContent = cur.label;
}

function toggleLifecycleFilter() {
	const idx = LIFECYCLE_CYCLE.findIndex(s => s.key === activeLifecycleFilter);
	const next = LIFECYCLE_CYCLE[(idx + 1) % LIFECYCLE_CYCLE.length];
	activeLifecycleFilter = next.key;
	syncLifecycleBtn();
	applyFilters();
	updateFilterBar();
}

// Set the lifecycle filter directly (used when removing its chip).
function setLifecycleFilter(key) {
	activeLifecycleFilter = key;
	syncLifecycleBtn();
	applyFilters();
	updateFilterBar();
}

// ---- Frequency filter ----
const FREQ_CYCLE = [
	{ key: null, label: '🔁 All Freq', bg: 'bg-white text-slate-700 border-slate-300' },
	{ key: 'daily', label: '📆 Daily', bg: 'bg-indigo-100 text-indigo-700 border-indigo-300' },
	{ key: 'weekly', label: '🗓️ Weekly', bg: 'bg-violet-100 text-violet-700 border-violet-300' },
	{ key: 'monthly', label: '📅 Monthly', bg: 'bg-teal-100 text-teal-700 border-teal-300' },
	{ key: 'once', label: '📍 Once', bg: 'bg-amber-100 text-amber-700 border-amber-300' }
];

function toggleFreqFilter() {
	const idx = FREQ_CYCLE.findIndex(s => s.key === activeFreqFilter);
	const next = FREQ_CYCLE[(idx + 1) % FREQ_CYCLE.length];
	activeFreqFilter = next.key;
	const btn = document.getElementById('freqFilterBtn');
	btn.className = `inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full border text-sm font-medium whitespace-nowrap shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md active:translate-y-0 ${next.bg}`;
	btn.textContent = next.label;
	applyFilters();
}

// ---- Mood (health state) filter ----
// Order/emoji mirror healthToPlant().
const MOODS = [
	{ label: 'Thriving', emoji: '🌞' },
	{ label: 'Healthy', emoji: '☀️' },
	{ label: 'Growing', emoji: '⛅' },
	{ label: 'Wilting', emoji: '🌧️' },
	{ label: 'Dying', emoji: '⚡' }
];

// Subtle tinted pill styles per mood, for the breakdown chips.
const MOOD_CHIP = {
	Thriving: 'bg-green-100 text-green-700',
	Healthy: 'bg-emerald-100 text-emerald-700',
	Growing: 'bg-amber-100 text-amber-700',
	Wilting: 'bg-orange-100 text-orange-700',
	Dying: 'bg-red-100 text-red-700'
};

// Compact colored chips for a mood-count map, e.g. { Thriving: 2, Dying: 1 }.
function moodChipsHtml(counts) {
	return MOODS
		.filter(m => (counts[m.label] || 0) > 0)
		.map(m => `<span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${MOOD_CHIP[m.label]}" title="${m.label}">${healthEmoji(m.label)}<span class="tabular-nums">${counts[m.label]}</span></span>`)
		.join('');
}

function openMoodFilterPopup() {
	const grid = document.getElementById('moodFilterGrid');
	grid.innerHTML = '';

	// Count tiles per mood — exclude completed cards (their health is irrelevant).
	const countable = tiles.filter(t => !['completed', 'cancelled', 'failed'].includes(t.taskStatus));
	const counts = {};
	MOODS.forEach(m => { counts[m.label] = 0; });
	countable.forEach(t => { if (counts[t.healthLabel] != null) counts[t.healthLabel]++; });

	const rowClass = active => `flex items-center justify-between gap-2 w-full px-4 py-2.5 rounded-xl border transition text-left ${active ? 'border-slate-800 bg-slate-100' : 'border-slate-200 bg-white hover:bg-slate-50'}`;

	// "All moods" row
	const allBtn = document.createElement('button');
	allBtn.className = rowClass(activeMoodFilter === null);
	allBtn.innerHTML = `<span class="font-semibold">🌈 All moods</span><span class="text-xs font-semibold text-slate-400">${countable.length}</span>`;
	allBtn.addEventListener('click', () => setMoodFilter(null));
	grid.appendChild(allBtn);

	MOODS.forEach(m => {
		const btn = document.createElement('button');
		btn.className = rowClass(activeMoodFilter === m.label);
		btn.innerHTML = `<span class="font-medium"><span class="text-lg mr-1.5">${healthEmoji(m.label)}</span>${m.label}</span><span class="text-xs font-semibold text-slate-500">${counts[m.label]}</span>`;
		btn.addEventListener('click', () => setMoodFilter(m.label));
		grid.appendChild(btn);
	});

	document.getElementById('moodFilterOverlay').classList.remove('hidden');
}

function closeMoodFilterPopup() {
	document.getElementById('moodFilterOverlay').classList.add('hidden');
}

function setMoodFilter(label) {
	activeMoodFilter = label;
	closeMoodFilterPopup();
	updateMoodFilterBtn();
	applyFilters();
}

function updateMoodFilterBtn() {
	const btn = document.getElementById('moodFilterBtn');
	if (!btn) return;
	if (activeMoodFilter) {
		const m = MOODS.find(x => x.label === activeMoodFilter);
		btn.textContent = `${m ? healthEmoji(m.label) : '🌦️'} ${activeMoodFilter}`;
		btn.classList.remove('bg-white');
		btn.classList.add('bg-sky-100', 'border-sky-300', 'text-sky-700');
	} else {
		btn.textContent = '🌦️ Mood';
		btn.classList.remove('bg-sky-100', 'border-sky-300', 'text-sky-700');
		btn.classList.add('bg-white');
	}
}

function applyFilters() {
	let filtered = [...tiles];
	if (activeTagFilter === '__untagged__') {
		filtered = filtered.filter(t => !t.tags || t.tags.length === 0);
	} else if (activeTagFilter) {
		// Include the selected tag AND all of its child tags (e.g. work → work-idari…).
		const wanted = getDescendantIds(activeTagFilter);
		wanted.add(activeTagFilter);
		filtered = filtered.filter(t => (t.tags || []).some(tag => wanted.has(tag)));
	}
	// Pinned tiles stay visible whatever the date or today's status; only
	// lifecycle (completed/cancelled), tag, mood, frequency and search hide them.
	const isPinned = t => !!(rawTiles[t.id] && rawTiles[t.id].pinned);
	if (activeTimelineFilter === 'today') {
		filtered = filtered.filter(t => isPinned(t) || isTileScheduledToday(t.id));
	}
	if (activeStatusFilter) {
		filtered = filtered.filter(t => isPinned(t) || t.status === activeStatusFilter);
	}
	if (activePinnedFilter) {
		filtered = filtered.filter(t => rawTiles[t.id] && rawTiles[t.id].pinned);
	}
	   // Lifecycle filter
	   if (activeLifecycleFilter && activeLifecycleFilter !== 'all') {
		   if (activeLifecycleFilter === 'active') {
			   filtered = filtered.filter(t => !['completed', 'cancelled', 'failed'].includes(t.taskStatus));
		   } else {
			   filtered = filtered.filter(t => t.taskStatus === activeLifecycleFilter); // 'completed' or 'cancelled'
		   }
	   }
		       if (activeMoodFilter) {
			filtered = filtered.filter(t => t.healthLabel === activeMoodFilter);
		}
		if (activeFreqFilter) {
			filtered = filtered.filter(t => ((rawTiles[t.id] && rawTiles[t.id].frequency_mode) || 'daily') === activeFreqFilter);
		}
		// Search: committed chips (Enter) plus the current uncommitted input.
		// Each term NARROWS the result (AND) — a tile must match every term.
		const q = (document.getElementById('searchBox').value || '').trim();
		const terms = [...searchChips];
		if (q) terms.push(q);
		if (terms.length) {
			filtered = filtered.filter(t => terms.every(term => matchesSearchTerm(t, term)));
		}
		// All · Routines · One-time switch (focus.js); counts reflect the other filters.
		window.lwRenderTileKinds?.(filtered);
		if (window.lwOfKind) filtered = filtered.filter(window.lwOfKind);
	renderGallery(filtered);
	renderSearchTagMatches(terms);
}

// The tag plus every ancestor (a tile tagged "Running" also belongs to "Health").
function tagWithAncestors(id) {
	const out = [];
	const seen = new Set();
	let cur = id;
	while (cur && TAGS_BY_ID[cur] && !seen.has(cur)) {
		seen.add(cur);
		out.push(cur);
		cur = TAGS_BY_ID[cur].parent_id;
	}
	return out;
}

// While searching, show the tags whose name matches as tappable pills above
// the tiles. Tapping one opens that tag as a list (the tag and all its tiles).
function renderSearchTagMatches(terms) {
	const box = document.getElementById('searchTagMatches');
	if (!box) return;
	const words = (terms || []).map(s => String(s).trim().toLowerCase())
		.filter(s => s && s !== 'overdue' && !MONTH_NAMES.includes(s));
	const matches = words.length
		? TAGS.filter(tag => words.some(w => (tag.name || '').toLowerCase().includes(w)))
		: [];
	if (!matches.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
	const isOpen = t => !['completed', 'cancelled', 'failed'].includes(t.taskStatus);
	const countFor = id => {
		const wanted = getDescendantIds(id);
		wanted.add(id);
		return tiles.filter(t => isOpen(t) && (t.tags || []).some(tg => wanted.has(tg))).length;
	};
	matches.sort((a, b) => tagPath(a.id).localeCompare(tagPath(b.id)));
	box.innerHTML = matches.slice(0, 12).map(tag => {
		const color = window.tagColor ? window.tagColor(tag.id) : '';
		const dot = color ? `<span class="inline-block w-2.5 h-2.5 rounded-full shrink-0" style="background:${escapeHtml(color)}" aria-hidden="true"></span>` : '🏷️';
		const n = countFor(tag.id);
		return `<button type="button" data-tag-match="${escapeHtml(String(tag.id))}" translate="no" class="inline-flex items-center gap-1.5 rounded-full bg-blue-50 border border-blue-200 text-blue-700 px-3 py-1 text-sm font-medium shadow-sm hover:bg-blue-100 transition">${dot}<span>${escapeHtml(tagPath(tag.id))}</span><span class="text-xs font-semibold px-1.5 py-0.5 rounded-full bg-white/80 text-blue-600">${n}</span><span class="text-blue-300" aria-hidden="true">›</span></button>`;
	}).join('');
	box.classList.remove('hidden');
	box.querySelectorAll('[data-tag-match]').forEach(b => b.addEventListener('click', () => {
		const id = b.dataset.tagMatch;
		const tagId = TAGS_BY_ID[id] ? id : (TAGS.find(t => String(t.id) === id) || {}).id;
		if (tagId == null) return;
		if (window.openTagList) window.openTagList(tagId); else setTagFilter(tagId);
		syncSearchClear();
		window.track?.('search_tag_opened');
	}));
}

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

// Does a tile match one search term? Supports "overdue", a month name, or a
// partial name/tag match — all case-insensitive.
function matchesSearchTerm(t, rawTerm) {
	const term = String(rawTerm || '').trim().toLowerCase();
	if (!term) return true;
	if (term === 'overdue') return getNextDueLabel(t.id) === 'overdue';
	if (MONTH_NAMES.includes(term)) {
		if (!t.lastUpdate) return false;
		return new Date(t.lastUpdate).toLocaleString('default', { month: 'long' }).toLowerCase() === term;
	}
	const nameMatch = t.name.toLowerCase().includes(term);
	// A tile matches its own tags and their parents (search "health" finds a "Running" tile).
	const tagMatch = (t.tags || []).some(id =>
		tagName(id).toLowerCase().includes(term) ||
		tagWithAncestors(id).some(a => tagName(a).toLowerCase().includes(term)));
	return nameMatch || tagMatch;
}

// One unified chip bar: the active tag filter (if any) + all search chips,
// each with its own ✕, plus a single "Clear all". Empty -> hidden.
// Show the search box's × only when there is something to clear.
function syncSearchClear() {
	const sb = document.getElementById('searchBox');
	document.getElementById('searchClearBtn')?.classList.toggle('hidden', !((sb && sb.value) || '').trim() && !searchChips.length);
}

function renderSearchChips() {
	syncSearchClear();
	const box = document.getElementById('searchChips');
	if (!box) return;
	const chip = (inner, xClass, extra = '') =>
		`<span class="inline-flex items-center gap-1 rounded-full bg-white/70 backdrop-blur border border-white/60 shadow-sm px-3 py-1 text-sm font-medium text-slate-600">${inner}<button class="${xClass} text-xs text-slate-400 hover:text-red-500 ml-1" ${extra} title="Remove">✕</button></span>`;
	const parts = [];
	// Show the lifecycle filter as a chip whenever one is applied (🔥 Active /
	// ✅ Completed). '📊 All' means no lifecycle restriction, so no chip then.
	if (activeLifecycleFilter && activeLifecycleFilter !== 'all') {
		const lc = LIFECYCLE_CYCLE.find(s => s.key === activeLifecycleFilter);
		if (lc) parts.push(chip(escapeHtml(lc.label), 'lifecycle-chip-x'));
	}
	if (activeTimelineFilter === 'today') {
		parts.push(chip('📅 Today', 'today-chip-x'));
	}
	if (activeStatusFilter) {
		const st = STATUS_CYCLE.find(s => s.key === activeStatusFilter);
		if (st) parts.push(chip(escapeHtml(st.label), 'status-chip-x'));
	}
	if (activeTagFilter) {
		const label = activeTagFilter === '__untagged__' ? '📦 Untagged' : '🏷️ ' + tagPath(activeTagFilter);
		parts.push(chip(escapeHtml(label), 'tag-chip-x'));
	}
	searchChips.forEach((term, i) => parts.push(chip('🔍 ' + escapeHtml(term), 'search-chip-x', `data-idx="${i}"`)));
	if (!parts.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
	box.classList.remove('hidden');
	box.innerHTML = parts.join('')
		+ `<button id="clearAllChipsBtn" class="text-xs px-2 py-1 rounded-full bg-slate-200/80 hover:bg-slate-300 transition">Clear all</button>`;
	const lifecycleX = box.querySelector('.lifecycle-chip-x');
	if (lifecycleX) lifecycleX.addEventListener('click', () => setLifecycleFilter('all')); // remove filter → show all
	const todayX = box.querySelector('.today-chip-x');
	if (todayX) todayX.addEventListener('click', () => setTimelineFilter(null)); // show all days
	const statusX = box.querySelector('.status-chip-x');
	if (statusX) statusX.addEventListener('click', () => setStatusFilter(null)); // show all statuses
	const tagX = box.querySelector('.tag-chip-x');
	if (tagX) tagX.addEventListener('click', () => setTagFilter(null)); // remove tag only, keep searches
	box.querySelectorAll('.search-chip-x').forEach(b => b.addEventListener('click', () => {
		searchChips.splice(parseInt(b.dataset.idx, 10), 1);
		renderSearchChips();
		applyFilters();
	}));
	box.querySelector('#clearAllChipsBtn').addEventListener('click', clearAllChips);
}

// Clear everything: the tag filter AND all search chips (one "Clear all").
function clearAllChips() {
	activePinnedFilter = false;
	searchChips = [];
	const sb = document.getElementById('searchBox');
	if (sb) sb.value = '';
	activeLifecycleFilter = 'active'; // baseline: keep completed items hidden
	activeTimelineFilter = null;   // drop the 📅 Today chip
	activeStatusFilter = null;     // drop the 💬 No Action chip
	syncLifecycleBtn();
	syncTodayBtn();
	syncStatusBtn();
	renderSearchChips();
	setTagFilter(null); // also runs applyFilters() + updateFilterBar()
}

// ---- AI Chat ----
const AI_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" class="inline-block w-4 h-4 align-[-2px]" aria-hidden="true"><path d="M19 9l1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25L19 9zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12l-5.5-2.5zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25L19 15z"/></svg>';
let aiChatHistory = []; // { role: 'user'|'assistant', content: string }

// ---- AI coach facts ----
// Computed for the coach so it cites real patterns instead of estimating them.
const COACH_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function coachDaysSince(day) {
	return Math.round((new Date(todayLocal() + 'T00:00:00') - new Date(day + 'T00:00:00')) / 86400000);
}

function coachTopWeekday(days) {
	const counts = {};
	days.forEach(day => {
		const weekday = suggestionWeekday(day);
		counts[weekday] = (counts[weekday] || 0) + 1;
	});
	const top = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
	return top === undefined ? null : { name: COACH_WEEKDAYS[top], count: counts[top] };
}

function coachTrend(doneDays) {
	if (!doneDays.length) return 'never done';
	const recent = doneDays.filter(d => d >= suggestionDaysAgo(14)).length;
	const earlier = doneDays.filter(d => d >= suggestionDaysAgo(28) && d < suggestionDaysAgo(14)).length;
	if (!recent && !earlier) return 'inactive';
	if (!recent) return 'stopped recently';
	if (recent > earlier) return 'improving';
	return recent < earlier ? 'declining' : 'steady';
}

function tileCoachFacts(task) {
	const logs = task.task_logs || [];
	const uniqueDays = statuses => [...new Set(logs.filter(l => statuses.includes(l.status)).map(logDay).filter(Boolean))].sort();
	const doneDays = uniqueDays(['done', 'completed']);
	const skippedDays = uniqueDays(['skipped']);
	const lastDone = doneDays[doneDays.length - 1];
	const lastDoneText = lastDone ? `last done ${lastDone} (${coachDaysSince(lastDone)} days ago)` : 'never done';
	if ((task.frequency_mode || 'daily') === 'once') return lastDoneText;
	const { expected, fulfilled } = healthCounts(task);
	const skipped = skippedDays.filter(d => d >= suggestionDaysAgo(30)).length;
	const facts = [
		lastDoneText,
		`last 30 days: ${fulfilled} done, ${skipped} skipped, ${Math.max(0, expected - fulfilled)} missed`,
		`trend: ${coachTrend(doneDays)}`
	];
	if (task.created_at && (Date.now() - new Date(task.created_at).getTime()) / 86400000 < 30) facts.push('tracked for under 30 days');
	const bestDay = coachTopWeekday(doneDays.filter(d => d >= suggestionDaysAgo(90)));
	if (bestDay && bestDay.count >= 3) facts.push(`most often done on ${bestDay.name}`);
	const skipDay = coachTopWeekday(skippedDays.filter(d => d >= suggestionDaysAgo(90)));
	if (skipDay && skipDay.count >= 3) facts.push(`most often skipped on ${skipDay.name}`);
	return facts.join('; ');
}

function coachSummary(tasks) {
	const active = tasks.filter(t => !tilePlant(t, 0).finished);
	const levels = {};
	const groups = {};
	let inactive = 0;
	active.forEach(task => {
		const health = calculateHealth(task);
		const label = healthToPlant(health).label;
		levels[label] = (levels[label] || 0) + 1;
		const doneDays = (task.task_logs || []).filter(l => l.status === 'done' || l.status === 'completed').map(logDay);
		const recentDone = [...new Set(doneDays)].filter(d => d >= suggestionDaysAgo(30)).length;
		if (task.frequency_mode !== 'once' && !recentDone) inactive++;
		const tag = (task.tag_ids && task.tag_ids.length) ? (typeof tagPath === 'function' ? tagPath : tagName)(task.tag_ids[0]) : 'Untagged';
		const group = groups[tag] = groups[tag] || { tiles: 0, health: 0, done: 0 };
		group.tiles++;
		group.health += health;
		group.done += recentDone;
	});
	const areas = Object.entries(groups)
		.map(([tag, g]) => ({ tag, tiles: g.tiles, health: Math.round(g.health / g.tiles), done: g.done }))
		.sort((a, b) => a.health - b.health)
		.slice(0, 15)
		.map(g => `- "${g.tag}": ${g.tiles} tiles, average health ${g.health}%, ${g.done} done days in last 30`);
	const levelText = Object.entries(levels).map(([label, count]) => `${count} ${label}`).join(', ') || 'none';
	return [`Active tiles by health: ${levelText}`, `Routine tiles with no Done in 30 days: ${inactive}`, 'Areas, weakest first:', ...areas].join('\n');
}

// Long-term record of one task: totals, recent months, best month, longest daily streak.
function coachHistory(task) {
	const days = [...new Set((task.task_logs || []).filter(l => l.status === 'done' || l.status === 'completed').map(logDay).filter(Boolean))].sort();
	if (!days.length) return '';
	const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	const perMonth = {};
	days.forEach(d => { const k = d.slice(0, 7); perMonth[k] = (perMonth[k] || 0) + 1; });
	const now = new Date();
	const recent = [];
	for (let i = 3; i >= 0; i--) {
		const m = new Date(now.getFullYear(), now.getMonth() - i, 1);
		const k = `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}`;
		recent.push(`${MON[m.getMonth()]} ${perMonth[k] || 0}${i === 0 ? ' (so far)' : ''}`);
	}
	const best = Object.entries(perMonth).sort((a, b) => b[1] - a[1])[0];
	const parts = [`${days.length} done since ${days[0]}`, `per month: ${recent.join(', ')}`];
	if (best && best[1] >= 3) parts.push(`best month ${MON[Number(best[0].slice(5)) - 1]} ${best[0].slice(0, 4)} (${best[1]})`);
	if ((task.frequency_mode || 'daily') === 'daily') {
		let run = 1, longest = 1, end = days[0];
		for (let i = 1; i < days.length; i++) {
			const gap = Math.round((new Date(days[i] + 'T00:00:00') - new Date(days[i - 1] + 'T00:00:00')) / 86400000);
			run = gap === 1 ? run + 1 : 1;
			if (run > longest) { longest = run; end = days[i]; }
		}
		if (longest >= 3) parts.push(`longest streak ${longest} days in a row (ended ${end})`);
	}
	return parts.join('; ');
}

// Daily habits that tend to happen on the same days. Only days with some activity count,
// so a day away from the app doesn't make everything look linked.
function coachConnections(tasks) {
	const since = suggestionDaysAgo(60);
	const isDone = l => l.status === 'done' || l.status === 'completed';
	const activeDays = [...new Set(tasks.flatMap(t => (t.task_logs || []).map(logDay)).filter(d => d && d >= since))];
	const habits = tasks
		.filter(t => (t.frequency_mode || 'daily') === 'daily' && !tilePlant(t, 0).finished)
		.map(t => ({ name: t.name, from: t.created_at ? suggestionDayKey(new Date(t.created_at)) : '', done: new Set((t.task_logs || []).filter(isDone).map(logDay).filter(d => d && d >= since)) }))
		.filter(h => h.done.size >= 8)
		.sort((a, b) => b.done.size - a.done.size)
		.slice(0, 20);
	const pairs = [];
	for (let i = 0; i < habits.length; i++) for (let j = i + 1; j < habits.length; j++) {
		const a = habits[i], b = habits[j];
		const days = activeDays.filter(d => d >= a.from && d >= b.from);
		const withA = days.filter(d => a.done.has(d)), withoutA = days.filter(d => !a.done.has(d));
		if (withA.length < 8 || withoutA.length < 8) continue;
		const both = withA.filter(d => b.done.has(d)).length, alone = withoutA.filter(d => b.done.has(d)).length;
		const gap = both / withA.length - alone / withoutA.length;
		if (Math.abs(gap) < 0.35) continue;
		pairs.push({ gap: Math.abs(gap), text: `- "${b.name}" was done on ${both} of ${withA.length} days with "${a.name}", and on ${alone} of ${withoutA.length} days without it` });
	}
	return pairs.sort((x, y) => y.gap - x.gap).slice(0, 5).map(p => p.text).join('\n');
}

// How the user has been using the app overall (presence vs. absence).
function coachUsage(tasks) {
	const days = [...new Set(tasks.flatMap(t => (t.task_logs || []).map(logDay)).filter(Boolean))].sort();
	if (!days.length) return 'Nothing has ever been logged yet (new user, or never marked anything done/skipped).';
	const last = days[days.length - 1];
	const since = coachDaysSince(last);
	const within = n => days.filter(d => d >= suggestionDaysAgo(n)).length;
	const lines = [
		`Last time anything was logged: ${last} (${since} days ago)`,
		`Days with any activity: ${within(7)} of the last 7, ${within(30)} of the last 30, ${within(90)} of the last 90`
	];
	if (since >= 5) lines.push(`The user has been away from the app for ${since} days. This is the most important thing to notice.`);
	else if (within(30) <= 6) lines.push('The user only uses the app occasionally.');
	return lines.join('\n');
}

// The plan the user agreed with the coach (saved in their account), if still running.
function coachPlanContext() {
	const p = window.coachPlan;
	if (!p || !p.summary) return '';
	const today = todayLocal();
	if (p.end_date && today > p.end_date) return `\n\nPREVIOUS PLAN (ended ${p.end_date}): "${p.title || 'Plan'}"\n${p.summary}`;
	const start = p.start_date || p.saved_at || today;
	const week = Math.max(1, Math.floor(coachDaysSince(start) / 7) + 1);
	const weeks = p.end_date ? Math.max(1, Math.ceil((coachDaysSince(start) - coachDaysSince(p.end_date)) / 7)) : null;
	return `\n\nACTIVE PLAN "${p.title || 'Plan'}" (${start} → ${p.end_date || 'open'}; now week ${week}${weeks ? ' of ' + weeks : ''}):\n${p.summary}`;
}

async function saveCoachPlan(plan) {
	const value = plan.cancel ? null : { title: plan.title || '', summary: plan.summary, start_date: plan.start_date || todayLocal(), end_date: plan.end_date || '', saved_at: todayLocal() };
	window.coachPlan = value;
	const { error } = await supa.auth.updateUser({ data: { coach_plan: value } });
	if (error) console.error('Plan save error:', error);
	window.track?.(plan.cancel ? 'coach_plan_cancelled' : 'coach_plan_saved');
}

function buildTaskContext() {
	// The server caps the context, so finished tasks go last.
	const finishedRank = t => ['completed', 'cancelled', 'failed'].includes(t.status) ? 1 : 0;
	const connections = coachConnections(Object.values(rawTiles));
	const taskSummaries = Object.values(rawTiles).sort((a, b) => finishedRank(a) - finishedRank(b)).map(task => {
		const logs = task.task_logs || [];
		const health = calculateHealth(task);
		const plant = healthToPlant(health);
		const lastLog = logs[0];
		const todayStr = todayLocal();
		const todayLog = logs.find(l => logDay(l) === todayStr);
		const recentLogs = logs.slice(0, 7).map(l => `${logDay(l)}: ${l.status}${l.note ? ' — ' + l.note : ''}`).join('; ');

		return `• id=${task.id} "${task.name}"${task.pinned ? ' | 📌 pinned' : ''} | tags: [${(task.tag_ids || []).map(tagPath).join(', ')}] | freq: ${task.frequency_mode}${task.frequency_mode === 'weekly' && repeatEvery(task) > 1 ? ` (every ${repeatEvery(task)} weeks)` : ''}${task.frequency_mode === 'weekly' ? ` on ${(task.task_frequency_days || []).map(d => d.day_of_week).sort().map(d => COACH_WEEKDAYS[d].slice(0, 3)).join('/') || 'no days set'}` : ''}${task.end_date ? ' | date: ' + task.end_date : ''}${task.day_of_month ? ' | dom: ' + task.day_of_month : ''} | lifecycle: ${task.status || 'in progress'} | health: ${health}% (${plant.label}) | total logs: ${logs.length} | today: ${todayLog ? todayLog.status : 'no action'}${typeof isTileScheduledToday === 'function' && isTileScheduledToday(task.id) ? ' (due today)' : ''} | recent: ${recentLogs || 'none'} | facts: ${tileCoachFacts(task)}${(h => h ? ' | history: ' + h : '')(coachHistory(task))}`;
	});

	const overallHealth = tiles.length > 0 ? Math.round(tiles.reduce((s, t) => s + (t.health || 0), 0) / tiles.length) : 0;
	const doneToday = tiles.filter(t => t.status === 'done' || t.status === 'completed').length;
	const skippedToday = tiles.filter(t => t.status === 'skipped').length;
	// Only tiles actually due today count as pending (not every untouched tile).
	const noActionToday = tiles.filter(t => t.status === 'noaction' && (typeof isTileScheduledToday !== 'function' || isTileScheduledToday(t.id))).length;

	return `Today: ${todayLocal()} (${new Date().toLocaleDateString('en-US', { weekday: 'long' })}), timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}
Total tasks: ${tiles.length}
Pinned tasks (📌, shown in the user's "Pinned" group): ${Object.values(rawTiles).filter(t => t.pinned).length}
Overall avg health: ${overallHealth}%
Today's progress: ${doneToday} done, ${skippedToday} skipped, ${noActionToday} still due today

USAGE:
${coachUsage(Object.values(rawTiles))}${coachPlanContext()}${window.picksContext?.() || ''}

SUMMARY:
${coachSummary(Object.values(rawTiles))}

CONNECTIONS (last 60 days):
${connections || 'No clear ones yet.'}

TASKS:
${taskSummaries.join('\n')}`;
}

function openAiChat() {
	document.getElementById('aiChatOverlay').classList.remove('hidden');
	document.getElementById('aiChatInput').focus();
	if (aiChatHistory.length === 0 && !document.getElementById('aiChatMessages').children.length) openCoachGreeting();
	window.onCoachOpened?.(); // fresh weekly picks show under the greeting (picks.js)
}

// Where and when the user is, for the coach's sense of season and weather and its web searches.
function coachWhereWhen() {
	const now = new Date();
	return {
		timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		country: ((navigator.language || '').split('-')[1] || '').toUpperCase() || undefined,
		today: todayLocal(),
		localTime: `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`
	};
}

// Today's progress, used to pick (and cache) the coach's opening line.
function coachDayState() {
	const done = tiles.filter(t => t.status === 'done' || t.status === 'completed').length;
	const skipped = tiles.filter(t => t.status === 'skipped').length;
	const open = tiles.filter(t => t.status === 'noaction' && isTileScheduledToday(t.id)).length;
	return { done, skipped, open, key: `${currentUserId}|${todayLocal()}|${done}|${skipped}|${i18n.lang}` };
}

// Instant, offline-safe opener in the user's language.
function coachFallbackGreeting(state) {
	if (state.done && !state.open) return _t('Everything for today is done 🌿 How does that feel? We can look back on the day, or quietly plan tomorrow.');
	if (state.done) return _t("You've already moved things forward today, and that counts. What would feel good to do next?");
	return _t("A fresh start, nothing ticked off yet. Let's begin with one small thing together. What feels doable right now?");
}

const COACH_GREETING_KEY = 'lw_coach_greeting';
const COACH_GREETING_TTL = 3 * 3600 * 1000;

// The coach speaks first: a short, warm AI line about today. Cached while
// today's progress is unchanged; falls back to a local line on any failure.
async function openCoachGreeting() {
	const state = coachDayState();
	const show = text => {
		document.getElementById('aiGreetingLoading')?.remove();
		if (aiChatHistory.length) return; // user already started typing a conversation
		aiChatHistory.push({ role: 'assistant', content: text });
		appendAiMessage('assistant', text);
	};
	try {
		const cached = JSON.parse(localStorage.getItem(COACH_GREETING_KEY) || 'null');
		if (cached && cached.key === state.key && Date.now() - cached.at < COACH_GREETING_TTL && cached.text) { show(cached.text); return; }
	} catch (e) { /* storage unavailable */ }
	appendAiMessage('loading', '');
	const loadingBubble = document.getElementById('aiLoadingBubble');
	if (loadingBubble) loadingBubble.id = 'aiGreetingLoading'; // keep apart from a message's own loader
	try {
		const { data: { session } } = await supa.auth.getSession();
		if (!session) throw new Error('no session');
		const response = await fetch(`${API_BASE}/api/ai`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
			body: JSON.stringify({ mode: 'greeting', taskContext: buildTaskContext(), language: i18n.lang, ...coachWhereWhen() })
		});
		const data = response.ok ? await response.json() : null;
		if (!data || !data.reply) throw new Error('greeting failed: ' + response.status);
		try { localStorage.setItem(COACH_GREETING_KEY, JSON.stringify({ key: state.key, at: Date.now(), text: data.reply })); } catch (e) {}
		window.track?.('ai_greeting_shown', { source: 'ai', done_today: Math.min(state.done, 10) });
		show(data.reply);
	} catch (e) {
		window.track?.('ai_greeting_shown', { source: 'fallback', done_today: Math.min(state.done, 10) });
		show(coachFallbackGreeting(state));
	}
}

function closeAiChat() {
	stopAiDictation();
	document.getElementById('aiChatOverlay').classList.add('hidden');
}

// ---- AI Chat voice input (same speech engine as the New Tile mic) ----
let aiSpeechRecognizer = null;
function setAiMicActive(active) {
	const btn = document.getElementById('aiMicBtn');
	if (!btn) return;
	btn.classList.toggle('bg-red-100', active);
	btn.classList.toggle('border-red-300', active);
	btn.classList.toggle('animate-pulse', active);
}
async function startAiDictation() {
	if (aiSpeechRecognizer) { try { aiSpeechRecognizer.stop(); } catch (e) {} return; } // tap again to stop (web)
	const cap = window.Capacitor;
	const SR = cap && cap.Plugins && cap.Plugins.SpeechRecognition;
	const input = document.getElementById('aiChatInput');
	// Native plugin path (Android)
	if (SR && cap.isNativePlatform && cap.isNativePlatform()) {
		try {
			const avail = await SR.available();
			if (!(avail && (avail.available === true || avail === true))) return;
			const perm = await SR.requestPermissions().catch(() => null);
			if (perm && perm.speechRecognition && perm.speechRecognition !== 'granted') return;
			setAiMicActive(true);
			const res = await SR.start({ language: getVoiceLang(), maxResults: 1, partialResults: false, popup: false });
			const text = res && res.matches && res.matches[0];
			if (text && input) input.value = text;
			setAiMicActive(false);
			if (input) input.focus();
		} catch (e) { console.error('AI dictation error:', e); setAiMicActive(false); }
		return;
	}
	// Web fallback (Chrome / PWA)
	const WebSR = window.SpeechRecognition || window.webkitSpeechRecognition;
	if (!WebSR) { alert(_t('Voice input isn\'t supported here — please type your message.')); return; }
	try {
		aiSpeechRecognizer = new WebSR();
		aiSpeechRecognizer.lang = getVoiceLang();
		aiSpeechRecognizer.interimResults = false;
		aiSpeechRecognizer.maxAlternatives = 1;
		setAiMicActive(true);
		aiSpeechRecognizer.onresult = (ev) => {
			const text = ev.results && ev.results[0] && ev.results[0][0] && ev.results[0][0].transcript;
			if (text && input) input.value = text.trim();
			if (input) input.focus();
		};
		aiSpeechRecognizer.onerror = () => { setAiMicActive(false); };
		aiSpeechRecognizer.onend = () => { setAiMicActive(false); aiSpeechRecognizer = null; };
		aiSpeechRecognizer.start();
	} catch (e) { console.error('AI web dictation error:', e); setAiMicActive(false); aiSpeechRecognizer = null; }
}
function stopAiDictation() {
	setAiMicActive(false);
	try {
		const cap = window.Capacitor;
		const SR = cap && cap.Plugins && cap.Plugins.SpeechRecognition;
		if (SR && cap.isNativePlatform && cap.isNativePlatform()) SR.stop().catch(() => {});
	} catch (e) {}
	if (aiSpeechRecognizer) { try { aiSpeechRecognizer.abort(); } catch (e) {} aiSpeechRecognizer = null; }
}

async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch (e) { /* older WebViews: fall back below */ }
	const area = document.createElement('textarea');
	area.value = text;
	area.style.position = 'fixed';
	area.style.opacity = '0';
	document.body.appendChild(area);
	area.select();
	let copied = false;
	try { copied = document.execCommand('copy'); } catch (e) {}
	area.remove();
	return copied;
}

function showCopyResult(button, result, original) {
	button.textContent = result;
	setTimeout(() => { button.textContent = original; }, 1500);
}

async function copyAiChat(button) {
	if (!aiChatHistory.length) return;
	const text = aiChatHistory.map(m => `${m.role === 'user' ? _t('You') : 'Fiblia AI'}: ${m.content}`).join('\n\n');
	showCopyResult(button, await copyText(text) ? '✅' : '⚠️', '📋');
}

function clearAiChat() {
	aiChatHistory = [];
	document.getElementById('aiChatMessages').innerHTML = '';
	openCoachGreeting();
}

function appendAiMessage(role, content) {
	const container = document.getElementById('aiChatMessages');
	const bubble = document.createElement('div');
	if (role === 'user') {
		bubble.className = 'flex justify-end';
		bubble.innerHTML = `<div translate="no" class="bg-purple-500 text-white rounded-2xl rounded-br-sm px-4 py-2 max-w-[80%] text-sm whitespace-pre-wrap">${escapeHtml(content)}</div>`;
	} else if (role === 'assistant') {
		bubble.className = 'flex flex-col items-start';
		bubble.innerHTML = `<div translate="no" class="bg-slate-100 text-slate-800 rounded-2xl rounded-bl-sm px-4 py-2 max-w-[80%] text-sm whitespace-pre-wrap">${formatAiResponse(content)}</div><button type="button" data-ai-copy class="mt-0.5 ml-1 text-[11px] text-slate-400 hover:text-slate-600 transition">📋 Copy</button>`;
		const copyBtn = bubble.querySelector('[data-ai-copy]');
		copyBtn.addEventListener('click', async () => {
			const copied = await copyText(content);
			showCopyResult(copyBtn, copied ? `✅ ${_t('Copied')}` : `⚠️ ${_t("Couldn't copy")}`, `📋 ${_t('Copy')}`);
		});
	} else if (role === 'loading') {
		bubble.className = 'flex justify-start';
		bubble.id = 'aiLoadingBubble';
		bubble.innerHTML = `<div class="bg-slate-100 text-slate-400 rounded-2xl rounded-bl-sm px-4 py-2 text-sm animate-pulse">Studying the board…</div>`;
	}
	container.appendChild(bubble);
	container.scrollTop = container.scrollHeight;
}

function formatAiResponse(text) {
	// Basic markdown-like formatting
	// Links first (markdown [text](url), then bare URLs) so the emphasis rules can't break them.
	const links = [];
	const keep = html => `\u0000${links.push(html) - 1}\u0000`;
	const a = (href, label) => keep(`<a href="${href}" target="_blank" rel="noopener noreferrer" class="text-violet-700 underline break-all">${label}</a>`);
	return escapeHtml(text)
		.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, href) => a(href, label))
		.replace(/https?:\/\/[^\s<>()"]+[^\s<>()".,;:!?]/g, href => a(href, href.replace(/^https?:\/\/(www\.)?/, '')))
		.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
		.replace(/\*(.*?)\*/g, '<em>$1</em>')
		.replace(/`(.*?)`/g, '<code class="bg-slate-200 px-1 rounded text-xs">$1</code>')
		.replace(/\u0000(\d+)\u0000/g, (_, i) => links[i]);
}

// Backend base URL. Same-origin on the web; absolute when the app runs from a
// bundled/native context (capacitor://, file://, or localhost) so /api calls
// still reach the deployed backend.
const API_BASE = (/^(capacitor|ionic|file):/i.test(location.protocol) || location.hostname === 'localhost')
	? 'https://fiblia.com'
	: '';

// Lemon Squeezy hosted checkout for the premium subscription.
const LEMONSQUEEZY_CHECKOUT_URL = 'https://lifeworld.lemonsqueezy.com/checkout/buy/e914f905-4cbb-44f6-b905-74e5478dd592';

// Open LS checkout, passing the Supabase user id so the webhook can grant premium.
async function openUpgradeCheckout() {
	if (LEMONSQUEEZY_CHECKOUT_URL.includes('STORE') || LEMONSQUEEZY_CHECKOUT_URL.includes('VARIANT_ID')) {
		appendAiMessage('assistant', '⚠️ ' + _t('Upgrades are not configured yet. Please check back soon.'));
		return;
	}
	const { data: { session } } = await supa.auth.getSession();
	if (!session) {
		appendAiMessage('assistant', '⚠️ ' + _t('Please sign in to upgrade.'));
		return;
	}
	const params = `checkout[custom][user_id]=${encodeURIComponent(session.user.id)}`
		+ (session.user.email ? `&checkout[email]=${encodeURIComponent(session.user.email)}` : '');
	const sep = LEMONSQUEEZY_CHECKOUT_URL.includes('?') ? '&' : '?';
	window.track?.('upgrade_clicked');
	window.open(`${LEMONSQUEEZY_CHECKOUT_URL}${sep}${params}`, '_blank');
}

// Render an "Upgrade to Premium" button as a chat bubble.
function appendUpgradeButton() {
	const container = document.getElementById('aiChatMessages');
	const wrap = document.createElement('div');
	wrap.className = 'flex justify-start';
	wrap.innerHTML = `<button class="px-4 py-2 rounded-full text-sm font-semibold text-white bg-gradient-to-r from-purple-500 to-fuchsia-500 shadow-md shadow-purple-500/30 hover:-translate-y-0.5 hover:shadow-lg transition-all duration-200">✨ Upgrade to Premium</button>`;
	wrap.querySelector('button').addEventListener('click', openUpgradeCheckout);
	container.appendChild(wrap);
	container.scrollTop = container.scrollHeight;
}

// ---- AI task actions (create / update / delete) ----
// The assistant may return {"actions":[...], "message":"..."}; we execute the
// actions against Supabase as the signed-in user, then refresh from the DB.
function resolveTagIds(names) {
	const ids = [];
	(names || []).forEach(n => {
		const t = (TAGS || []).find(x => x.name.toLowerCase() === String(n).trim().toLowerCase());
		if (t) ids.push(t.id);
	});
	return ids;
}

// Map an AI action's fields to a tasks-row patch (shared by create/update).
function aiTaskPatch(a) {
	const patch = {};
	if (a.name != null) patch.name = String(a.name).trim();
	if (a.frequency) patch.frequency_mode = a.frequency;
	if (a.status) patch.status = a.status;
	if (a.end_date !== undefined) patch.end_date = a.end_date || null;
	if (a.day_of_month !== undefined) patch.day_of_month = a.day_of_month ? parseInt(a.day_of_month, 10) : null;
	if (Array.isArray(a.tags)) patch.tag_ids = resolveTagIds(a.tags);
	return patch;
}

// Replace a task's weekly weekdays (0=Sun..6=Sat) when provided.
async function aiSetWeekdays(taskId, weekdays) {
	if (!Array.isArray(weekdays)) return;
	await supa.from('task_frequency_days').delete().eq('task_id', taskId);
	const rows = weekdays.map(d => ({ task_id: taskId, day_of_week: parseInt(d, 10) })).filter(r => r.day_of_week >= 0 && r.day_of_week <= 6);
	if (rows.length) await supa.from('task_frequency_days').insert(rows);
}

async function aiCreateTask(a) {
	const patch = aiTaskPatch(a);
	if (!patch.name) throw new Error('missing name');
	if (!patch.frequency_mode) patch.frequency_mode = 'daily';
	patch.user_id = currentUserId;
	const { data, error } = await supa.from('tasks').insert(patch).select('id').single();
	if (error || !data) throw error || new Error('insert failed');
	if (patch.frequency_mode === 'weekly') await aiSetWeekdays(data.id, a.weekdays);
	window.track?.('task_created', { frequency: patch.frequency_mode, source: 'ai' });
	return '✅ ' + _t('Created “{name}”', { name: patch.name });
}

async function aiUpdateTask(a) {
	if (!a.id || !rawTiles[a.id]) throw new Error('unknown task id');
	const patch = aiTaskPatch(a);
	delete patch.user_id;
	const name = patch.name || rawTiles[a.id].name;
	if (Object.keys(patch).length) {
		const { error } = await supa.from('tasks').update(patch).eq('id', a.id);
		if (error) throw error;
	}
	if ((patch.frequency_mode || rawTiles[a.id].frequency_mode) === 'weekly' && Array.isArray(a.weekdays)) {
		await aiSetWeekdays(a.id, a.weekdays);
	}
	return '✏️ ' + _t('Updated “{name}”', { name });
}

async function aiDeleteTask(a) {
	if (!a.id || !rawTiles[a.id]) throw new Error('unknown task id');
	const name = rawTiles[a.id].name;
	await supa.from('task_logs').delete().eq('task_id', a.id);
	await supa.from('task_frequency_days').delete().eq('task_id', a.id);
	const { error } = await supa.from('tasks').delete().eq('id', a.id);
	if (error) throw error;
	return '🗑️ ' + _t('Deleted “{name}”', { name });
}

// Readable field changes for one proposed action.
function aiActionDetails(a) {
	const frequencies = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', once: 'One-time' };
	const statuses = { 'in progress': 'Active', completed: 'Completed', cancelled: 'Cancelled' };
	const details = [];
	if (a.type === 'update' && a.name) details.push(`${_t('Name')}: ${a.name}`);
	if (a.frequency) details.push(`${_t('Frequency')}: ${_t(frequencies[a.frequency])}`);
	if (Array.isArray(a.weekdays) && a.weekdays.length) details.push(`${_t('Days')}: ${a.weekdays.map(d => i18n.dayName(d, 'short')).join(', ')}`);
	if (a.day_of_month) details.push(`${_t('Day of month')}: ${a.day_of_month}`);
	if (a.end_date) details.push(`${_t('Date')}: ${a.end_date}`);
	if (a.status) details.push(`${_t('Status')}: ${_t(statuses[a.status])}`);
	const tags = resolveTagIds(a.tags).map(tagName);
	if (tags.length) details.push(`${_t('Tags')}: ${tags.join(', ')}`);
	return details;
}

// Show proposed changes in the chat; nothing is applied until the user approves.
function appendAiActionPreview(actions, message) {
	const valid = actions.filter(a => a.type === 'create' || rawTiles[a.id]);
	const intro = message || _t('Review these changes');
	aiChatHistory.push({ role: 'assistant', content: intro });
	appendAiMessage('assistant', intro);
	if (!valid.length) return;
	window.track?.('ai_actions_proposed', { count: valid.length });
	const verbs = { create: ['➕', 'Create'], update: ['✏️', 'Update'], delete: ['🗑️', 'Delete'] };
	const rows = valid.map(a => {
		const [icon, verb] = verbs[a.type];
		const title = a.type === 'create' ? a.name : rawTiles[a.id].name;
		const details = aiActionDetails(a).map(d => `<div class="text-xs text-slate-500">${escapeHtml(d)}</div>`).join('');
		return `<div class="py-1.5 border-t border-slate-200 first:border-t-0"><div class="text-sm ${a.type === 'delete' ? 'text-red-600 font-semibold' : 'text-slate-800'}">${icon} ${_t(verb)}: ${escapeHtml(title)}</div>${details}</div>`;
	}).join('');
	const container = document.getElementById('aiChatMessages');
	const bubble = document.createElement('div');
	bubble.className = 'flex justify-start';
	bubble.setAttribute('translate', 'no');
	bubble.innerHTML = `<div class="bg-white border border-slate-200 rounded-2xl rounded-bl-sm px-4 py-3 max-w-[85%] w-full">
		<div class="text-xs font-semibold text-slate-500 mb-1">${_t('Review these changes')}</div>
		${rows}
		<div class="flex justify-end gap-2 mt-2">
			<button type="button" data-ai-cancel class="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-500 hover:bg-slate-100 transition disabled:opacity-50">${_t('Cancel')}</button>
			<button type="button" data-ai-apply class="px-3 py-1.5 rounded-lg text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 transition disabled:opacity-50">${_t('Apply changes')}</button>
		</div>
	</div>`;
	container.appendChild(bubble);
	container.scrollTop = container.scrollHeight;
	const buttons = bubble.querySelectorAll('button');
	const finish = text => {
		bubble.querySelector('[data-ai-apply]').parentElement.remove();
		aiChatHistory.push({ role: 'assistant', content: text });
		appendAiMessage('assistant', text);
	};
	bubble.querySelector('[data-ai-cancel]').addEventListener('click', () => {
		window.track?.('ai_actions_cancelled', { count: valid.length });
		finish('❌ ' + _t('Cancelled — nothing changed.'));
	});
	bubble.querySelector('[data-ai-apply]').addEventListener('click', async () => {
		buttons.forEach(b => { b.disabled = true; });
		const summary = await executeAiActions(valid);
		window.track?.('ai_actions_applied', { count: valid.length });
		finish(summary);
	});
}

async function executeAiActions(actions) {
	const results = [];
	for (const a of actions) {
		try {
			if (a.type === 'create') results.push(await aiCreateTask(a));
			else if (a.type === 'update') results.push(await aiUpdateTask(a));
			else if (a.type === 'delete') results.push(await aiDeleteTask(a));
		} catch (e) {
			console.error('AI action failed:', a, e);
			results.push('⚠️ ' + _t('Could not apply this change: {name}', { name: a.name || a.id || '' }));
		}
	}
	await fetchTilesFromSupabase(); // reload everything so the UI is consistent
	return results.join('\n');
}

// AI failures in the user's language, keyed by the server's error code.
function aiErrorText(status, err) {
	if (err.code === 'quota_exceeded') return _t("You've reached your free limit of {limit} AI messages today. Upgrade to Fiblia Premium for unlimited coaching.", { limit: err.limit });
	if (status === 401) return _t('Please sign in to use the AI assistant.');
	if (err.code === 'ai_unavailable') return _t('The AI assistant is temporarily unavailable. Please try again shortly.');
	if (err.code === 'too_large') return _t('That request is too large. Please select fewer items and try again.');
	return _t('Something went wrong. Please try again.');
}

// options.listTag: name of a quick list; proposed tasks default to it.
async function sendAiMessage(text, options = {}) {
	if (!text || !text.trim()) return;
	const msg = text.trim();

	// Add user message
	aiChatHistory.push({ role: 'user', content: msg });
	appendAiMessage('user', msg);
	document.getElementById('aiChatInput').value = '';

	// Show loading
	appendAiMessage('loading', '');

	try {
		const taskContext = buildTaskContext();
		const { data: { session } } = await supa.auth.getSession();
		if (!session) {
			const loading = document.getElementById('aiLoadingBubble');
			if (loading) loading.remove();
			appendAiMessage('assistant', '⚠️ ' + _t('Please sign in to use the AI assistant.'));
			return;
		}
		const response = await fetch(`${API_BASE}/api/ai`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': `Bearer ${session.access_token}`
			},
			body: JSON.stringify({
				messages: aiChatHistory,
				taskContext,
				language: i18n.lang,
				...coachWhereWhen()
			})
		});

		// Remove loading bubble
		const loading = document.getElementById('aiLoadingBubble');
		if (loading) loading.remove();

		if (!response.ok) {
			const err = await response.json().catch(() => ({}));
			if (err.code === 'quota_exceeded') {
				window.track?.('ai_quota_reached');
				appendAiMessage('assistant', '🔒 ' + aiErrorText(response.status, err));
				appendUpgradeButton();
				return;
			}
			const errMsg = aiErrorText(response.status, err);
			window.track?.('ai_error', { status: response.status, code: String(err.code || ''), upstream: Number(err.upstream) || 0 });
			appendAiMessage('assistant', '⚠️ ' + errMsg);
			return;
		}

		   const data = await response.json();
		   window.track?.('ai_message_sent', { language: i18n.lang });
		   const reply = data.reply || (data.plan || data.interests ? '' : _t('No response.'));
		   if (data.plan) await saveCoachPlan(data.plan);
		   if (data.interests) await window.applyCoachInterests?.(data.interests);
		   if (Array.isArray(data.actions) && data.actions.length) {
			   if (options.listTag) data.actions.forEach(a => {
				   if (a.type !== 'create') return;
				   if (!a.tags || !a.tags.length) a.tags = [options.listTag];
				   if (!a.frequency) a.frequency = 'once';
			   });
			   appendAiActionPreview(data.actions, data.reply);
		   } else {
			   if (reply) {
				   aiChatHistory.push({ role: 'assistant', content: reply });
				   appendAiMessage('assistant', reply);
			   }
		   }
		   if (data.plan) {
			   const note = data.plan.cancel ? _t('Plan cleared.') : _t("📌 Plan saved. I'll check in on it with you.");
			   aiChatHistory.push({ role: 'assistant', content: note });
			   appendAiMessage('assistant', note);
		   }
	} catch (err) {
		const loading = document.getElementById('aiLoadingBubble');
		if (loading) loading.remove();
		console.error('AI chat error:', err);
		appendAiMessage('assistant', '⚠️ ' + _t('Network error. Please check your connection and try again.'));
	}
}

function initAiChat() {
	document.getElementById('aiChatBtn').addEventListener('click', openAiChat);
	document.getElementById('closeAiChat').addEventListener('click', closeAiChat);
	document.getElementById('clearChatBtn').addEventListener('click', clearAiChat);
	document.getElementById('copyChatBtn').addEventListener('click', e => copyAiChat(e.currentTarget));
	document.getElementById('aiChatOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('aiChatOverlay')) closeAiChat();
	});
	document.getElementById('aiSendBtn').addEventListener('click', () => {
		sendAiMessage(document.getElementById('aiChatInput').value);
	});
	document.getElementById('aiMicBtn').addEventListener('click', startAiDictation);
	document.getElementById('aiChatInput').addEventListener('keydown', e => {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			sendAiMessage(document.getElementById('aiChatInput').value);
		}
	});
	document.querySelectorAll('.ai-quick-prompt').forEach(btn => {
		btn.addEventListener('click', () => {
			sendAiMessage(_t(btn.dataset.prompt));
		});
	});
}

// ---- Init ----
document.addEventListener('DOMContentLoaded', () => {
	initPopup();
	initAddLogPopup();
	initAiChat();
	initNotifications();
	fetchTilesFromSupabase();

	const searchBox = document.getElementById('searchBox');
	searchBox.addEventListener('input', () => { applyFilters(); syncSearchClear(); });
	// Big × inside the box: clears the typed text and the search chips in one tap.
	const searchClear = document.getElementById('searchClearBtn');
	if (searchClear) searchClear.addEventListener('click', () => {
		searchBox.value = '';
		searchChips = [];
		renderSearchChips();
		applyFilters();
		window.track?.('search_cleared');
	});
	searchBox.addEventListener('keydown', (e) => {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		const term = searchBox.value.trim();
		if (term && !searchChips.some(c => c.toLowerCase() === term.toLowerCase())) {
			searchChips.push(term);
			searchBox.value = '';
			renderSearchChips();
		}
		applyFilters();
	});
	document.getElementById('tagFilterBtn').addEventListener('click', openTagFilterPopup);
	document.getElementById('closeTagFilter').addEventListener('click', closeTagFilterPopup);
	document.getElementById('tagFilterOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('tagFilterOverlay')) closeTagFilterPopup();
	});
	document.getElementById('statusFilterBtn').addEventListener('click', toggleStatusFilter);
	document.getElementById('freqFilterBtn').addEventListener('click', toggleFreqFilter);

	// Auto-refresh the done/skip flags when reopened on a new day.
	document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeRefreshForNewDay(); });
	window.addEventListener('focus', maybeRefreshForNewDay);
	const capApp = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
	if (capApp) capApp.addListener('resume', maybeRefreshForNewDay);
	document.getElementById('lifecycleFilterBtn').addEventListener('click', toggleLifecycleFilter);
	document.getElementById('moodFilterBtn').addEventListener('click', openMoodFilterPopup);
	document.getElementById('closeMoodFilter').addEventListener('click', closeMoodFilterPopup);
	document.getElementById('moodFilterOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('moodFilterOverlay')) closeMoodFilterPopup();
	});
	document.getElementById('addTileBtn').addEventListener('click', addNewTile);

	// New-tile modal (type or dictate the title)
	document.getElementById('closeNewTile').addEventListener('click', closeNewTileModal);
	document.getElementById('createNewTileBtn').addEventListener('click', submitNewTile);
	document.getElementById('newTileMicBtn').addEventListener('click', startTileDictation);

	// Settings popup (voice language, …)
	document.getElementById('settingsBtn').addEventListener('click', () => openSettings());
	document.getElementById('closeSettings').addEventListener('click', closeSettings);
	document.getElementById('settingsOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('settingsOverlay')) closeSettings();
	});
	document.getElementById('settingsVoiceLang').addEventListener('change', async e => {
		const voiceLanguage = e.target.value;
		setVoiceLang(voiceLanguage);
		const { error } = await supa.auth.updateUser({ data: { voice_language: voiceLanguage } });
		if (error) console.error('Voice language save error:', error);
	});
	document.getElementById('settingsLanguage').addEventListener('change', async e => {
		const language = e.target.value;
		await i18n.setLanguage(language);
		window.track?.('language_changed', { language });
		// Saved to the account so the choice follows the user across devices.
		const { error } = await supa.auth.updateUser({ data: { language } });
		if (error) console.error('Language save error:', error);
	});
	window.addEventListener('i18n-change', () => {
		if (!tiles.length) return;
		applyFilters();
		scheduleReminders();
		if (activeTileId && !document.getElementById('tileOverlay').classList.contains('hidden')) openTilePopup(activeTileId);
	});
	document.getElementById('settingsTheme')?.addEventListener('change', e => setThemePref(e.target.value));
	document.getElementById('settingsHealthIcons').addEventListener('change', e => {
		setHealthIconStyle(e.target.value);
		applyFilters(); // re-render the gallery with the new icon set
		if (activeTileId && !document.getElementById('tileOverlay').classList.contains('hidden')) openTilePopup(activeTileId);
	});
	document.getElementById('signOutBtn').addEventListener('click', signOut);
	// Data export + account deletion
	document.querySelectorAll('.settings-tab').forEach(b => b.addEventListener('click', () => setSettingsTab(b.dataset.stab)));
	const _footerYear = document.getElementById('footerYear');
	if (_footerYear) _footerYear.textContent = new Date().getFullYear();
	document.getElementById('exportJsonBtn').addEventListener('click', () => exportUserData('json'));
	document.getElementById('exportCsvBtn').addEventListener('click', () => exportUserData('csv'));
	document.getElementById('deleteAccountBtn').addEventListener('click', openDeleteAccount);
	document.getElementById('cancelDeleteAccount').addEventListener('click', closeDeleteAccount);
	document.getElementById('confirmDeleteAccount').addEventListener('click', confirmDeleteAccount);
	document.getElementById('deleteConfirmInput').addEventListener('input', e => {
		document.getElementById('confirmDeleteAccount').disabled = e.target.value.trim() !== 'DELETE';
	});
	document.getElementById('deleteAccountOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('deleteAccountOverlay')) closeDeleteAccount();
	});
	document.getElementById('newTileOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('newTileOverlay')) closeNewTileModal();
	});
	document.getElementById('newTileInput').addEventListener('keydown', e => {
		if (e.key === 'Enter') { e.preventDefault(); submitNewTile(); }
	});

	// Mobile hamburger menu toggle
	const navToggle = document.getElementById('navToggle');
	const navMenu = document.getElementById('navMenu');
	if (navToggle && navMenu) {
		const setNavOpen = (open) => {
			navMenu.classList.toggle('hidden', !open);
			navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
			navToggle.textContent = open ? '✕' : '☰';
		};
		navToggle.addEventListener('click', () => {
			setNavOpen(navMenu.classList.contains('hidden'));
		});
		// Collapse the menu after tapping an action button (mobile only).
		// Skip buttons flagged data-keep-menu (e.g. the Today-summary sub-dropdown toggle).
		navMenu.querySelectorAll('button:not([data-keep-menu])').forEach(btn => {
			btn.addEventListener('click', () => {
				if (window.matchMedia('(max-width: 639px)').matches) setNavOpen(false);
			});
		});
	}

	// Today summary dropdown (❓): two options open a popup
	const todaySummaryBtn = document.getElementById('todaySummaryBtn');
	if (todaySummaryBtn) {
		todaySummaryBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			toggleTodaySummaryMenu();
		});
		document.getElementById('todayRemainingBtn').addEventListener('click', () => openTodaySummary('remaining'));
		document.getElementById('todayDoneBtn').addEventListener('click', () => openTodaySummary('done'));
		document.getElementById('closeTodaySummary').addEventListener('click', closeTodaySummary);
		document.getElementById('todaySummaryOverlay').addEventListener('click', e => {
			if (e.target === document.getElementById('todaySummaryOverlay')) closeTodaySummary();
		});
		// Close the dropdown when clicking anywhere outside it
		document.addEventListener('click', (e) => {
			const wrapper = document.getElementById('todaySummaryWrapper');
			if (wrapper && !wrapper.contains(e.target)) toggleTodaySummaryMenu(false);
		});
	}

	// Calendar menu (📆): long-term plan / today's items / today's summary
	document.getElementById('calendarMenuBtn').addEventListener('click', openCalendarMenu);
	document.getElementById('closeCalendarMenu').addEventListener('click', closeCalendarMenu);
	document.getElementById('calendarMenuOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('calendarMenuOverlay')) closeCalendarMenu();
	});
	document.getElementById('longTermPlanBtn').addEventListener('click', () => { closeCalendarMenu(); openCalendarPopup(); });
	document.getElementById('todayItemsBtn').addEventListener('click', () => { closeCalendarMenu(); toggleTodayFilter(); });
	document.getElementById('todaySummaryOpenBtn').addEventListener('click', () => { closeCalendarMenu(); openTodaySummaryCombined(); });

	// Planned-tasks calendar (opened from the calendar menu)
	document.getElementById('closeCalendar').addEventListener('click', closeCalendarPopup);
	document.getElementById('calendarOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('calendarOverlay')) closeCalendarPopup();
	});

	// Filter menu (🔽): relocate the filter pills into the modal
	document.getElementById('filterMenuBtn').addEventListener('click', openFilterMenu);
	document.getElementById('closeFilterMenu').addEventListener('click', closeFilterMenu);
	document.getElementById('filterMenuOverlay').addEventListener('click', e => {
		if (e.target === document.getElementById('filterMenuOverlay')) closeFilterMenu();
	});
	const filterMenuList = document.getElementById('filterMenuList');
	['statusFilterBtn', 'tagFilterBtn', 'freqFilterBtn', 'lifecycleFilterBtn', 'moodFilterBtn'].forEach(id => {
		const el = document.getElementById(id);
		if (el && filterMenuList) filterMenuList.appendChild(el);
	});
	// Tag/Mood open their own popups — close the filter menu so they aren't hidden behind it.
	document.getElementById('tagFilterBtn').addEventListener('click', closeFilterMenu);
	document.getElementById('moodFilterBtn').addEventListener('click', closeFilterMenu);

	// ---- Mobile chrome (redesigned home): top-bar icons, filter badge, bottom nav, FAB ----
	const lwIsMobile = window.matchMedia('(max-width: 639px)').matches;

	// Mobile filter button mirrors the 🔽 modal; its badge shows the active-filter count.
	window.updateFilterCountBadge = function () {
		const badge = document.getElementById('mobileFilterBadge');
		if (!badge) return;
		let n = 0;
		if (activeStatusFilter) n++;
		if (activeTagFilter) n++;
		if (activeLifecycleFilter && activeLifecycleFilter !== 'active') n++; // baseline 'active' isn't a chip
		if (activeTimelineFilter === 'today') n++;
		if (activeMoodFilter) n++;
		if (activeFreqFilter) n++;
		badge.textContent = String(n);
		badge.classList.toggle('hidden', n === 0);
	};
	const mobileFilterBtn = document.getElementById('mobileFilterBtn');
	if (mobileFilterBtn) mobileFilterBtn.addEventListener('click', openFilterMenu);
	updateFilterCountBadge();

	// Bottom nav: proxy to the existing controls (each opens its own overlay).
	document.querySelectorAll('#mobileBottomNav [data-nav]').forEach(btn => {
		btn.addEventListener('click', () => {
			const dest = btn.dataset.nav;
			if (dest === 'today') {
				// Return to the home/today view: dismiss any open modal, ensure the
				// today filter is on (refreshes the gallery), and scroll to the top.
				document.querySelectorAll('[id$="Overlay"]:not(.hidden)').forEach(o => o.classList.add('hidden'));
				setTimelineFilter('today');
				if (window.setLwView) window.setLwView('today');
				window.scrollTo({ top: 0, behavior: 'smooth' });
			}
			else if (dest === 'plan') document.getElementById('calendarMenuBtn').click();
			else if (dest === 'ai') document.getElementById('aiChatBtn').click();
			else if (dest === 'me') openSettings('account'); // account: sign out, export, delete
		});
	});

	// FAB: tap = add tile · long-press = add tile + start dictation.
	const fab = document.getElementById('mobileFab');
	if (fab) {
		let lpTimer = null, longPressed = false;
		const startLP = () => {
			longPressed = false;
			lpTimer = setTimeout(() => {
				longPressed = true;
				addNewTile();
				setTimeout(startTileDictation, 300); // wait for the modal to mount
			}, 500);
		};
		const cancelLP = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
		fab.addEventListener('touchstart', startLP, { passive: true });
		fab.addEventListener('touchend', cancelLP);
		fab.addEventListener('touchcancel', cancelLP);
		fab.addEventListener('click', () => {
			if (longPressed) { longPressed = false; return; } // long-press already handled it
			addNewTile();
		});
	}

	// Relocate the real notification control into the mobile top bar so its existing
	// handlers (dropdown, unread badge) keep working untouched. Settings is reached
	// via the bottom-nav "Me" tab, so it stays out of the top bar.
	if (lwIsMobile) {
		const mta = document.getElementById('mobileTopActions');
		const nw = document.getElementById('notifWrapper');
		if (mta && nw) mta.appendChild(nw);
		const iconify = (btn) => {
			if (!btn) return;
			btn.querySelectorAll('span.sm\\:hidden').forEach(s => s.classList.add('hidden')); // drop text labels
			['inline-flex', 'w-full', 'sm:w-auto', 'px-3.5', 'py-2', 'gap-1.5'].forEach(c => btn.classList.remove(c));
			['grid', 'place-items-center', 'h-10', 'w-10', 'text-lg'].forEach(c => btn.classList.add(c));
		};
		iconify(nw && nw.querySelector('#notifBellBtn'));
	}
});

// ---- Calendar Popup ----
function openCalendarPopup() {
	const overlay = document.getElementById('calendarOverlay');
	const container = document.getElementById('calendarContainer');
	container.innerHTML = renderOnceTasksCalendar();
	overlay.classList.remove('hidden');

	// Attach click handlers for calendar tile links
	setTimeout(() => {
		container.querySelectorAll('.calendar-tile-link').forEach(link => {
			link.addEventListener('click', function(e) {
				e.preventDefault();
				const tileId = this.getAttribute('data-tile-id');
				openTilePopup(tileId);
			});
		});
		container.querySelectorAll('.cal-complete-btn').forEach(btn => {
			btn.addEventListener('click', () => completeTaskFromCalendar(btn.getAttribute('data-tile-id')));
		});
		container.querySelectorAll('.cal-reschedule-btn').forEach(btn => {
			btn.addEventListener('click', () => rescheduleTaskFromCalendar(btn.getAttribute('data-tile-id'), btn));
		});
		// Mark done/skip straight from the table for that row's date.
		container.querySelectorAll('.cal-mark-done, .cal-mark-skip').forEach(btn => {
			btn.addEventListener('click', async () => {
				const id = btn.getAttribute('data-tile-id');
				const date = btn.getAttribute('data-date');
				const isDone = btn.classList.contains('cal-mark-done');
				// A one-time task marked done is completed (drops out) — full re-render.
				if (isDone && btn.getAttribute('data-kind') === 'once') { completeTaskFromCalendar(id); return; }
				const status = isDone ? 'done' : 'skipped';
				await calMarkStatus(id, date, status);
				window.track?.(status === 'done' ? 'task_completed' : 'task_skipped', { source: 'planned' });
				const cell = btn.closest('td');
				if (cell) cell.innerHTML = CAL_STATUS_LABELS[status];
			});
		});
		const autoBtn = document.getElementById('autoRescheduleBtn');
		if (autoBtn) autoBtn.addEventListener('click', autoRescheduleCalendar);

		// Row selection: per-row checkboxes + select-all, with a live button label.
		const updateAutoLabel = () => {
			const n = container.querySelectorAll('.cal-select:checked').length;
			const ab = document.getElementById('autoRescheduleBtn');
			if (ab) ab.innerHTML = n ? `${AI_ICON} Reschedule ${n} selected` : `${AI_ICON} Auto Reschedule`;
		};
		container.querySelectorAll('.cal-select').forEach(cb => cb.addEventListener('change', updateAutoLabel));
		const selectAll = document.getElementById('calSelectAll');
		if (selectAll) selectAll.addEventListener('change', () => {
			container.querySelectorAll('.cal-select').forEach(cb => {
				const row = cb.closest('tr');
				if (row && row.style.display !== 'none') cb.checked = selectAll.checked;
			});
			updateAutoLabel();
		});
	}, 0);

	       // Filter state: committed chips (Enter), the live input text, and the
	       // routine/one-time kind. All are AND-combined; text matches by "contains".
	       const filterInput = document.getElementById('calendarFilterInput');
	       const filterChipsContainer = document.getElementById('calendarFilterChips');
	       let filterTerms = [];
	       let activeKind = 'once'; // default: one-time only

	       function renderFilterChips() {
		       filterChipsContainer.innerHTML = '';
		       filterTerms.forEach((term, idx) => {
			       const chip = document.createElement('button');
			       chip.className = 'bg-blue-100 text-blue-700 rounded-full px-3 py-1 text-xs font-semibold mr-1 mb-1 flex items-center';
			       chip.innerHTML = `${escapeHtml(term)} <span class="ml-1 text-blue-500 cursor-pointer">&times;</span>`;
			       chip.addEventListener('click', () => {
				       filterTerms.splice(idx, 1);
				       renderFilterChips();
				       filterCalendarRows();
			       });
			       filterChipsContainer.appendChild(chip);
		       });
	       }

	       if (filterInput) {
		       // Live "contains" filtering as you type.
		       filterInput.addEventListener('input', filterCalendarRows);
		       // Enter commits the current text into a chip.
		       filterInput.addEventListener('keydown', function(e) {
			       if (e.key === 'Enter' && filterInput.value.trim()) {
				       const val = filterInput.value.trim().toLowerCase();
				       if (!filterTerms.includes(val)) filterTerms.push(val);
				       filterInput.value = '';
				       renderFilterChips();
				       filterCalendarRows();
				       e.preventDefault();
			       }
		       });
	       }

	       // Routine / One-time / All segmented control.
	       function setKind(kind) {
		       activeKind = kind;
		       container.querySelectorAll('.cal-kind-btn').forEach(b => {
			       const on = b.getAttribute('data-kind') === kind;
			       b.classList.toggle('bg-blue-50', on);
			       b.classList.toggle('text-blue-700', on);
			       b.classList.toggle('text-slate-600', !on);
			       b.classList.toggle('hover:bg-slate-100', !on);
		       });
		       filterCalendarRows();
	       }
	       container.querySelectorAll('.cal-kind-btn').forEach(b =>
		       b.addEventListener('click', () => setKind(b.getAttribute('data-kind'))));

	       function filterCalendarRows() {
		       const liveTerm = (filterInput && filterInput.value.trim().toLowerCase()) || '';
		       const terms = liveTerm ? [...filterTerms, liveTerm] : [...filterTerms];
		       const rows = container.querySelectorAll('tbody tr');
		       // Hide a month / date / time-of-day header when it has no visible rows under it.
		       let monthRow = null, monthVis = false;
		       let dateRow = null, dateVis = false;
		       let dpRow = null, dpVis = false;
		       const finalizeDaypart = () => {
			       if (dpRow) dpRow.style.display = dpVis ? '' : 'none';
			       dpRow = null; dpVis = false;
		       };
		       const finalizeDate = () => {
			       finalizeDaypart();
			       if (dateRow) dateRow.style.display = dateVis ? '' : 'none';
			       dateRow = null; dateVis = false;
		       };
		       const finalizeMonth = () => {
			       finalizeDate();
			       if (monthRow) monthRow.style.display = monthVis ? '' : 'none';
			       monthRow = null; monthVis = false;
		       };
		       rows.forEach(row => {
			       if (row.classList.contains('cal-month-row')) {
				       finalizeMonth();
				       monthRow = row; monthVis = false;
				       return;
			       }
			       if (row.classList.contains('cal-date-row')) {
				       finalizeDate();
				       dateRow = row; dateVis = false;
				       return;
			       }
			       if (row.classList.contains('cal-daypart-row')) {
				       finalizeDaypart();
				       dpRow = row; dpVis = false;
				       return;
			       }
			       const kind = row.getAttribute('data-kind') || 'once';
			       const kindMatch = activeKind === 'all' || kind === activeKind;
			       const date = (row.getAttribute('data-date') || '').toLowerCase();
			       const shortDate = row.getAttribute('data-shortdate') || '';
			       const tag = row.getAttribute('data-tag') || '';
			       const task = row.getAttribute('data-task') || '';
			       // Multi-term AND logic: every term must match date, shortDate, tag, or task.
			       const textMatch = terms.every(term =>
				       date.includes(term) || shortDate.includes(term) || tag.includes(term) || task.includes(term));
			       const visible = kindMatch && textMatch;
			       row.style.display = visible ? '' : 'none';
			       if (visible) { monthVis = true; dateVis = true; dpVis = true; }
		       });
		       finalizeMonth();
	       }

	       // Scroll to a date, or the next visible date that has tasks.
	       function jumpToCalendarDate(day) {
		       const note = document.getElementById('calendarJumpNote');
		       const target = [...container.querySelectorAll('.cal-date-row')]
			       .find(row => row.style.display !== 'none' && row.dataset.day >= day);
		       const label = new Date(day + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
		       if (!target) {
			       note.textContent = _t('Nothing planned on or after {date}.', { date: label });
			       return;
		       }
		       note.textContent = target.dataset.day === day ? '' : _t('Nothing on {date}. Showing the next planned date.', { date: label });
		       const toolbarHeight = document.getElementById('calendarToolbar').offsetHeight;
		       container.scrollTop += target.getBoundingClientRect().top - container.getBoundingClientRect().top - toolbarHeight;
		       target.style.outline = '2px solid #60a5fa';
		       setTimeout(() => { target.style.outline = ''; }, 1500);
	       }
	       document.getElementById('calendarJumpToday')?.addEventListener('click', () => jumpToCalendarDate(todayLocal()));
	       document.getElementById('calendarJumpTomorrow')?.addEventListener('click', () => {
		       const tomorrow = new Date();
		       tomorrow.setDate(tomorrow.getDate() + 1);
		       jumpToCalendarDate(suggestionDayKey(tomorrow));
	       });
	       const jumpDateInput = document.getElementById('calendarJumpDate');
	       jumpDateInput?.addEventListener('change', () => {
		       if (jumpDateInput.value) jumpToCalendarDate(jumpDateInput.value);
	       });

	       // Initial render: empty chips, default kind (one-time) applied.
	       renderFilterChips();
	       setKind(activeKind);
}

function closeCalendarPopup() {
	document.getElementById('calendarOverlay').classList.add('hidden');
}

// Mark a planned (once) task as completed straight from the calendar.
// Log a done/skipped status for a task on a specific date (used by the planned
// calendar's in-row Done/Skip buttons). Upserts one action log for that day.
async function calMarkStatus(tileId, dateStr, status) {
	const raw = rawTiles[tileId];
	if (!raw || !dateStr) return;
	raw.task_logs = raw.task_logs || [];
	const existing = raw.task_logs.find(l => logDay(l) === dateStr &&
		(l.status === 'done' || l.status === 'skipped' || l.status === 'completed'));
	if (existing) {
		existing.status = status;
		const { error } = await supa.from('task_logs').update({ status }).eq('id', existing.id);
		if (error) { console.error('calMarkStatus update error:', error); return; }
	} else {
		const { data, error } = await supa.from('task_logs')
			.insert({ task_id: tileId, status, log_date: dateStr }).select().single();
		if (error) { console.error('calMarkStatus insert error:', error); return; }
		if (data) raw.task_logs.unshift(data);
	}
	// Reflect on the gallery tile (today's status + health).
	const dt = tiles.find(t => t.id === tileId);
	if (dt) {
		dt.count = raw.task_logs.length;
		if (dateStr === todayLocal()) dt.status = status;
		const health = calculateHealth(raw);
		const plant = healthToPlant(health);
		dt.emoji = plant.emoji; dt.health = health; dt.healthLabel = plant.label; dt.healthColor = plant.color;
	}
	applyFilters();
	scheduleReminders();
}

async function completeTaskFromCalendar(tileId) {
	const raw = rawTiles[tileId];
	if (!raw) return;
	raw.status = 'completed';
	const dt = tiles.find(t => t.id === tileId);
	if (dt) dt.taskStatus = 'completed';
	await updateTask(tileId, { status: 'completed' });
	applyFilters();
	scheduleReminders();
	openCalendarPopup(); // re-render; completed tasks drop out of the calendar
}

// Reschedule a planned task: pick a new date, update its end_date.
function rescheduleTaskFromCalendar(tileId, btnEl) {
	const raw = rawTiles[tileId];
	if (!raw) return;
	if (!window.flatpickr) {
		const v = prompt(_t('New date (YYYY-MM-DD):'), raw.end_date || '');
		if (v && v.trim()) applyReschedule(tileId, v.trim());
		return;
	}
	const input = document.createElement('input');
	input.type = 'text';
	input.style.position = 'fixed';
	input.style.left = '-9999px';
	document.body.appendChild(input);
	let done = false;
	const fp = flatpickr(input, {
		defaultDate: raw.end_date || undefined,
		dateFormat: 'Y-m-d',
		disableMobile: true,
		positionElement: btnEl || undefined,
		onChange: (dates, dateStr) => {
			if (dateStr && !done) {
				done = true;
				applyReschedule(tileId, dateStr);
				try { fp.destroy(); } catch (e) {}
				input.remove();
			}
		},
		onClose: () => {
			setTimeout(() => { if (!done) { try { fp.destroy(); } catch (e) {} input.remove(); } }, 50);
		}
	});
	fp.open();
}

async function applyReschedule(tileId, dateStr) {
	const raw = rawTiles[tileId];
	if (!raw) return;
	raw.end_date = dateStr;
	await updateTask(tileId, { end_date: dateStr });
	applyFilters();
	scheduleReminders();
	openCalendarPopup(); // re-render at the new date
}

// ---- AI Auto-Reschedule ----
// Send the planned (once) tasks to the AI and ask it to spread same-category
// events out over time, then preview the proposal before applying.
let pendingReschedule = [];

function stripFences(s) {
	return String(s || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
}

function plannedOnceTasks() {
	return Object.values(rawTiles).filter(t => {
		if (t.frequency_mode !== 'once' || !t.end_date) return false;
		const s = (t.status || '').toLowerCase();
		return s !== 'completed' && s !== 'failed' && s !== 'cancelled';
	});
}

async function autoRescheduleCalendar() {
	const onceTasks = plannedOnceTasks();
	// If rows are checked, reschedule only those; otherwise the whole list.
	const selectedIds = Array.from(document.querySelectorAll('.cal-select:checked')).map(c => c.getAttribute('data-tile-id'));
	const hasSelection = selectedIds.length > 0;
	const targetTasks = hasSelection ? onceTasks.filter(t => selectedIds.includes(t.id)) : onceTasks;

	if (!hasSelection && onceTasks.length < 2) {
		alert(_t('Need at least 2 planned tasks to auto-distribute (or tick specific rows to reschedule just those).'));
		return;
	}
	if (hasSelection && !targetTasks.length) { alert(_t('No valid tasks selected.')); return; }

	const btn = document.getElementById('autoRescheduleBtn');
	const orig = btn ? btn.innerHTML : '';
	if (btn) { btn.disabled = true; btn.innerHTML = `${AI_ICON} Thinking…`; }

	try {
		const { data: { session } } = await supa.auth.getSession();
		if (!session) { alert(_t('Please sign in to use AI auto-reschedule.')); return; }

		const today = todayLocal();
		// Send the full list (so the AI sees existing dates to avoid clustering),
		// flagging which ones to actually move. Overdue/oldest first.
		const list = onceTasks
			.map(t => ({
				id: t.id,
				name: t.name,
				tag: (t.tag_ids && t.tag_ids[0]) ? tagName(t.tag_ids[0]) : '',
				date: t.end_date,
				overdue: t.end_date < today,
				reschedule: hasSelection ? selectedIds.includes(t.id) : true
			}))
			.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

		const scopeRule = hasSelection
			? `Only reschedule events marked "reschedule": true. Leave every other event on its current date — treat those as fixed and use them so the moved events don't land in the same week as a same-tag event.`
			: `Reschedule every event ("reschedule" is true for all of them).`;

		const instruction = `You are a scheduling assistant. Today is ${today}. Below is a JSON list of one-time planned events, each with an id, name, tag (category), current date, an "overdue" flag, and a "reschedule" flag.

${scopeRule}

CRITICAL: Any event you reschedule that is marked "overdue": true has a date in the PAST and MUST be moved to a future date (on or after ${today}). These overdue events are the top priority — none may keep a past date.

When choosing new dates, spread events of the same category/tag out over time instead of clustering them in the same week or month. For example, dining out or social events should land roughly once or twice a month, not all at once. Keep every rescheduled event on or after ${today}, do not invent or drop events, and don't put two same-tag events on the same day. Spread them across enough months that the spacing feels natural and relaxed.

Events:
${JSON.stringify(list)}

Respond with ONLY a JSON object in exactly this shape, listing only the events you moved, no prose:
{"schedule":[{"id":"<id>","date":"YYYY-MM-DD","reason":"<short reason>"}]}`;

		const response = await fetch(`${API_BASE}/api/ai`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': `Bearer ${session.access_token}`
			},
			body: JSON.stringify({
				messages: [{ role: 'user', content: instruction }],
				taskContext: '',
				responseFormat: { type: 'json_object' },
				language: i18n.lang
			})
		});

		if (!response.ok) {
			const err = await response.json().catch(() => ({}));
			alert(aiErrorText(response.status, err));
			return;
		}

		const data = await response.json();
		let parsed;
		try { parsed = JSON.parse(stripFences(data.reply)); }
		catch (e) { alert(_t('The AI returned an unexpected format. Please try again.')); return; }

		const byId = {};
		onceTasks.forEach(t => { byId[t.id] = t; });
		const proposals = (parsed && Array.isArray(parsed.schedule) ? parsed.schedule : [])
			.filter(s => s && byId[s.id] && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && s.date >= today)
			.filter(s => !hasSelection || selectedIds.includes(s.id)) // never touch unselected rows
			.map(s => ({ id: s.id, name: byId[s.id].name, from: byId[s.id].end_date, to: s.date, reason: s.reason || '', overdue: byId[s.id].end_date < today }))
			.filter(p => p.from !== p.to);

		if (!proposals.length) { alert(_t('The AI did not suggest any changes — your schedule already looks well spread out.')); return; }

		// Overdue tasks (within the rescheduled set) the AI failed to move forward.
		const movedIds = new Set(proposals.map(p => p.id));
		const missedOverdue = targetTasks.filter(t => t.end_date < today && !movedIds.has(t.id)).length;
		renderReschedulePreview(proposals, missedOverdue);
	} catch (e) {
		console.error('auto reschedule error:', e);
		alert(_t('Something went wrong with auto-reschedule.'));
	} finally {
		if (btn) { btn.disabled = false; btn.innerHTML = orig; }
	}
}

function renderReschedulePreview(proposals, missedOverdue) {
	// Order the preview by the new date so it reads as a timeline (old → new).
	// 'YYYY-MM-DD' strings sort chronologically as plain text.
	proposals = proposals.slice().sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
	pendingReschedule = proposals;
	const container = document.getElementById('calendarContainer');
	// e.g. "28 Jun '26 Tue"
	const fmt = ds => {
		const d = new Date(ds + 'T00:00:00');
		const yy = String(d.getFullYear()).slice(-2);
		return `${d.getDate()} ${d.toLocaleDateString(undefined, { month: 'short' })} '${yy} ${d.toLocaleDateString(undefined, { weekday: 'short' })}`;
	};
	const overdueCount = proposals.filter(p => p.overdue).length;
	const rows = proposals.map(p => `<tr>
		<td class="border px-3 py-2">${p.overdue ? '<span class="text-xs font-semibold text-red-500 mr-1">⚠️</span>' : ''}${escapeHtml(p.name)}</td>
		<td class="border px-3 py-2 whitespace-nowrap line-through ${p.overdue ? 'text-red-400' : 'text-slate-400'}">${fmt(p.from)}</td>
		<td class="border px-3 py-2 whitespace-nowrap font-semibold text-blue-700">${fmt(p.to)}</td>
		<td translate="no" class="border px-3 py-2 text-xs text-slate-500">${escapeHtml(p.reason)}</td>
	</tr>`).join('');
	const warn = missedOverdue ? `<div class="mb-2 text-xs text-red-500">⚠️ ${missedOverdue} overdue task(s) were not moved — try again to reschedule them.</div>` : '';
	container.innerHTML = `
		<div class="mb-1 text-sm text-slate-600">${AI_ICON} ${_t('Proposed new dates for {count} task(s). Review, then apply.', { count: proposals.length })}${overdueCount ? ` <b class="text-red-500">${overdueCount} overdue</b>` : ''}</div>
		${warn}
		<div class="overflow-x-auto"><table class="min-w-full text-sm"><thead><tr>
			<th class="px-3 py-2 text-left">Task</th>
			<th class="px-3 py-2 text-left">From</th>
			<th class="px-3 py-2 text-left">To</th>
			<th class="px-3 py-2 text-left">Why</th>
		</tr></thead><tbody>${rows}</tbody></table></div>
		<div class="flex gap-2 justify-end mt-4">
			<button id="cancelRescheduleBtn" class="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-sm font-semibold transition">Cancel</button>
			<button id="applyRescheduleBtn" class="px-4 py-2 rounded-xl bg-gradient-to-r from-blue-500 to-indigo-500 text-white text-sm font-semibold shadow-md hover:-translate-y-0.5 transition-all">✅ Apply all</button>
		</div>`;
	document.getElementById('cancelRescheduleBtn').addEventListener('click', () => { pendingReschedule = []; openCalendarPopup(); });
	document.getElementById('applyRescheduleBtn').addEventListener('click', applyAllReschedules);
}

async function applyAllReschedules() {
	const btn = document.getElementById('applyRescheduleBtn');
	if (btn) { btn.disabled = true; btn.textContent = 'Applying…'; }
	for (const p of pendingReschedule) {
		const raw = rawTiles[p.id];
		if (!raw) continue;
		raw.end_date = p.to;
		await updateTask(p.id, { end_date: p.to });
	}
	pendingReschedule = [];
	applyFilters();
	scheduleReminders();
	openCalendarPopup();
}

// Status pills for the planned-tasks table (shared by the renderer and the
// in-table Done/Skip handler).
const CAL_STATUS_LABELS = {
	done: '<span class="text-xs font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">✅ done</span>',
	skipped: '<span class="text-xs font-semibold px-2 py-0.5 rounded-full bg-yellow-100 text-yellow-700">⏭️ skip</span>',
	noaction: '<span class="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-500">💬 no action</span>'
};

function renderOnceTasksCalendar() {
	const isActive = t => {
		const s = (t.status || '').toLowerCase();
		return s !== 'completed' && s !== 'failed' && s !== 'cancelled';
	};
	// One-time planned tasks (need an end_date) + routine tasks at their next due date.
	const entries = [];
	Object.values(rawTiles).forEach(t => {
		if (!isActive(t)) return;
		const mode = t.frequency_mode || 'daily';
		if (mode === 'once') {
			if (t.end_date) entries.push({ task: t, kind: 'once', date: t.end_date });
		} else {
			const date = nextDueDateStr(t);
			if (date) entries.push({ task: t, kind: 'routine', date });
		}
	});
	if (entries.length === 0) {
		return '<div class="text-center text-slate-400 py-8">No planned tasks found.</div>';
	}

	// Filtering UI: kind segmented control (default One-time) + text input + chips.
	const kindBtn = (k, label) =>
		`<button type="button" class="cal-kind-btn px-3 py-1 rounded-full transition ${k === 'once' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100'}" data-kind="${k}">${label}</button>`;
	const jumpBtn = 'px-3 py-1.5 rounded-full border border-slate-200 bg-white text-xs font-semibold text-slate-600 hover:bg-slate-100 transition';
	let html = `<div id="calendarToolbar" class="sticky top-0 z-20 bg-white pb-3 mb-1 flex flex-col gap-2">
		       <div id="calendarFilterChips" class="flex flex-wrap gap-1 w-full"></div>
		       <div class="flex items-center gap-2 w-full justify-between flex-wrap">
			       <div class="flex items-center gap-2 flex-wrap">
				       <input id="calendarFilterInput" type="text" class="rounded-xl border p-2 w-full sm:w-64"
			   placeholder="Filter by task, tag, or date..." />
				       <div id="calendarKindFilter" class="inline-flex items-center rounded-full border border-slate-200 bg-white p-0.5 text-xs font-semibold">
					       ${kindBtn('once', 'One-time')}${kindBtn('routine', 'Routine')}
				       </div>
			       </div>
		       </div>
		       <div class="flex items-center gap-2 flex-wrap">
			       <button type="button" id="calendarJumpToday" class="${jumpBtn}">Today</button>
			       <button type="button" id="calendarJumpTomorrow" class="${jumpBtn}">Tomorrow</button>
			       <input type="date" id="calendarJumpDate" lang="en-GB" aria-label="Go to date" title="Go to date" class="rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-semibold text-slate-600" />
			       <span id="calendarJumpNote" class="text-xs text-slate-500" role="status"></span>
		       </div>
		</div>`;

	// Build a map: date string -> array of entries, sorted by date.
	const dateMap = {};
	entries.forEach(e => { (dateMap[e.date] = dateMap[e.date] || []).push(e); });
	const allDates = Object.keys(dateMap).sort();

	// Render a table calendar grouped by month, with a select checkbox per one-time row.
	html += '<div class="overflow-x-auto"><table class="min-w-full text-xs"><thead><tr>'
		+ '<th class="px-4 py-2 text-left">Task</th><th class="px-3 py-2 text-left">Status</th>'
		+ '</tr></thead><tbody>';
	// Time-of-day buckets (display order); '' = no preference.
	const DAYPARTS = [
		{ key: 'morning', icon: '🌅', label: 'Morning' },
		{ key: 'afternoon', icon: '☀️', label: 'Afternoon' },
		{ key: 'evening', icon: '🌇', label: 'Evening' },
		{ key: 'night', icon: '🌙', label: 'Night' },
		{ key: '', icon: '🕒', label: 'Any time' }
	];
	// Order within a date/daypart: by tag path (untagged last), then name.
	const tagSortKey = t => {
		const id = (t.tag_ids && t.tag_ids.length) ? t.tag_ids[0] : '';
		return id ? tagPath(id).toLowerCase() : '￿';
	};
	const bySort = (a, b) => tagSortKey(a.task).localeCompare(tagSortKey(b.task)) || a.task.name.localeCompare(b.task.name);

	function renderRow(e, date) {
		const t = e.task, kind = e.kind;
		const tagId = (t.tag_ids && t.tag_ids.length > 0) ? t.tag_ids[0] : '';
		const tagLabel = tagId ? tagName(tagId) : '';
		const desc = escapeHtml(t.name);
		const allTags = (t.tag_ids || []).map(tagName).join(',');
		const d = new Date(date + 'T00:00:00');
		const shortDate = `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}`;
		// Routine rows: a frequency badge, no select/complete/reschedule (open the tile instead).
		const freqBadge = kind === 'routine'
			? ` <span class="ml-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 align-middle">🔁 ${escapeHtml(t.frequency_mode)}</span>`
			: '';
		// Last column: once done/skipped show the status pill; otherwise show
		// Done/Skip so it can be marked right here (for this row's date). One-time
		// rows also keep a 📅 reschedule button.
		const st = statusOnDate(t, date);
		const doneBtn = `<button class="cal-mark-done text-base leading-none px-2 py-1 rounded-lg bg-green-100 hover:bg-green-200 transition mr-1" data-tile-id="${t.id}" data-date="${date}" data-kind="${kind}" title="Mark done" aria-label="Mark done">✅</button>`;
		// One-time tasks aren't "skipped" — they're either done or rescheduled.
		const skipBtn = kind === 'once' ? '' : `<button class="cal-mark-skip text-base leading-none px-2 py-1 rounded-lg bg-yellow-100 hover:bg-yellow-200 transition mr-1" data-tile-id="${t.id}" data-date="${date}" title="Skip" aria-label="Skip">⏭️</button>`;
		const reschedBtn = kind === 'once' ? `<button class="cal-reschedule-btn text-base px-2 py-1 rounded bg-blue-100 text-blue-700 hover:bg-blue-200 transition" data-tile-id="${t.id}" title="Reschedule" aria-label="Reschedule">📅</button>` : '';
		const actionsCell = (st === 'done' || st === 'skipped') ? CAL_STATUS_LABELS[st] : (doneBtn + skipBtn + reschedBtn);
		return `<tr data-date="${date}" data-shortdate="${shortDate}" data-tag="${escapeHtml(tagLabel).toLowerCase()}" data-task="${desc.toLowerCase()}" data-tags="${escapeHtml(allTags)}" data-kind="${kind}" data-tod="${tileTimeOfDay(t)}"><td class="border px-4 py-2"><a translate="no" href="#" class="calendar-tile-link text-blue-600 underline hover:text-blue-800" data-tile-id="${t.id}">${desc}</a>${freqBadge}</td><td class="border px-4 py-2 whitespace-nowrap">${actionsCell}</td></tr>`;
	}

	allDates.forEach(date => {
		const dObj = new Date(date + 'T00:00:00');
		// Date header: groups the day's rows (dayparts nest beneath it).
		const dayName = dObj.toLocaleDateString(undefined, { weekday: 'short' });
		const shortDate = `${String(dObj.getDate()).padStart(2, '0')}-${String(dObj.getMonth() + 1).padStart(2, '0')}`;
		html += `<tr class="cal-date-row" data-day="${date}"><td colspan="2" class="bg-slate-50 font-semibold text-slate-700 px-4 py-1.5">${shortDate} · ${dayName}</td></tr>`;
		const rows = dateMap[date].slice().sort(bySort);
		// Sub-group a date's rows by time of day — but only when at least one row
		// has a time set, so one-time lists that don't use it stay flat.
		if (!rows.some(e => tileTimeOfDay(e.task))) {
			rows.forEach(e => { html += renderRow(e, date); });
		} else {
			DAYPARTS.forEach(dp => {
				const group = rows.filter(e => tileTimeOfDay(e.task) === dp.key);
				if (!group.length) return;
				html += `<tr class="cal-daypart-row"><td colspan="2" class="text-slate-500 text-xs font-semibold px-4 py-1">${dp.icon} ${dp.label}</td></tr>`;
				group.forEach(e => { html += renderRow(e, date); });
			});
		}
	});
	html += '</tbody></table></div>';
	return html;
}

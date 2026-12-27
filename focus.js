// Today view — "one thing at a time" (redesign phase 1, from alternative2.html).
// A date strip, one big Up next card, the rest of the day queued below, and a
// garden panel with health per area. The existing tile grid stays as "All tiles".
// Uses app.js globals: tiles, rawTiles, getTodaySummary, quickLog, openTilePopup,
// tilePlant, tileTimeOfDay, tileSuggestion, getNextDueLabel, todayLocal, escapeHtml,
// tagPath, TAGS, addNewTile, _t; tilecal.js: window.clearTileDay; quicklist.js: window.openTagList.
(function () {
	const VIEW_KEY = 'lw_view';
	const SLOT_ORDER = { morning: 0, afternoon: 1, evening: 2, night: 3 };
	const SLOT_ICON = { morning: '🌅', afternoon: '☀️', evening: '🌇', night: '🌙' };
	const FINISHED = ['completed', 'cancelled', 'failed'];
	let view = 'dashboard';   // the app always opens on the Dashboard (the last tab is not restored)
	let selDay = null;      // 'YYYY-MM-DD' of the selected strip day; null = today
	let busy = false;       // focus-card animation running: hold re-renders until it ends
	let pending = false;
	let toastTimer = null;
	const KIND_KEY = 'lw_today_kind';
	let kind = 'all';       // Today filter: 'all' | 'routine' | 'once'
	try { const k = localStorage.getItem(KIND_KEY); if (['routine', 'once'].includes(k)) kind = k; } catch (e) {}
	const isOnce = t => (rawTiles[t.id] || {}).frequency_mode === 'once';
	const ofKind = (t, k = kind) => k === 'all' || isOnce(t) === (k === 'once');
	const SLOTS = ['morning', 'afternoon', 'evening', 'night'];
	const SLOT_LABEL = { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening', night: 'Night', '': 'Any time' };
	const slotOf = t => tileTimeOfDay(rawTiles[t.id]) || '';
	const TOD_KEY = 'lw_month_tod';
	let monthTod = '';      // Month filter: '' (all) | 'morning' | 'afternoon' | 'evening' | 'night'
	try { const v = localStorage.getItem(TOD_KEY); if (SLOTS.includes(v)) monthTod = v; } catch (e) {}
	// Narrow a day summary to the chosen kind.
	const byKind = s => ({ done: s.done.filter(t => ofKind(t)), skipped: s.skipped.filter(t => ofKind(t)), remaining: s.remaining.filter(t => ofKind(t)) });

	const css = `
	#viewTabs{display:flex;gap:4px;padding:4px;margin:0 auto 14px;width:max-content;max-width:100%;border-radius:999px;background:var(--lw-glass);border:1px solid var(--lw-line);box-shadow:0 4px 14px rgba(76,62,140,.06)}
	#viewTabs button{height:36px;padding:0 16px;border-radius:999px;font-weight:700;font-size:14px;color:var(--lw-ink2);display:inline-flex;align-items:center;gap:6px;transition:all .15s}
	#viewTabs button{white-space:nowrap}
	@media (max-width:420px){#viewTabs{gap:2px;padding:3px}#viewTabs button{padding:0 8px;font-size:12.5px;gap:3px}}
	@media (max-width:480px){#viewTabs{overflow-x:auto;scrollbar-width:none}#viewTabs button{padding:0 5px;font-size:12px;gap:2px}}
	@media (min-width:1100px){
		#subBar{display:flex;align-items:center;gap:16px;margin:-12px 0 16px}
		#subBar #searchChips{flex:1;min-width:0;margin:0}
		#subBar #viewTabs{flex:none;margin:0 0 0 auto}
	}
	#viewTabs button.on{background:var(--lw-brand-bg);color:var(--lw-brand);box-shadow:inset 0 0 0 1px var(--lw-brand-line)}
	#focusView,#dashView{--fv-line:var(--lw-line);--fv-ink2:var(--lw-ink2);--fv-ink3:var(--lw-ink3)}
	#focusView{width:100%;max-width:900px;margin:0 auto}
	#fvGardenPanel{width:100%;max-width:440px;margin:0 auto;padding:8px 0}
	#fvGardenHead:empty{display:none}
	#dashView .fv-garden{grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
	#dashView .fv-g{padding:20px 8px 16px}
	.fv-empty{color:var(--fv-ink3);font-size:14px;padding:8px 2px}
	#dashView:not(.hidden){display:flex;flex-direction:column;gap:16px}
	.bal h3{flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:2px}
	.bal-sub{font-size:12.5px;color:var(--fv-ink3);margin-bottom:12px}
	.bal-chips{display:inline-flex;gap:4px}
	.bal-chip{height:28px;padding:0 10px;border-radius:999px;font-size:12px;font-weight:700;color:var(--fv-ink2);background:var(--lw-glass);box-shadow:inset 0 0 0 1px var(--fv-line)}
	.bal-chip.on{background:var(--lw-brand-bg);color:var(--lw-brand);box-shadow:inset 0 0 0 1px var(--lw-brand-line)}
	.bal-bar{display:flex;height:16px;border-radius:999px;overflow:hidden;background:var(--lw-track);margin-bottom:14px}
	.bal-bar span{height:100%;min-width:3px}
	.bal-bar span+span{box-shadow:inset 2px 0 0 var(--lw-surface)}
	.bal-list{display:flex;flex-direction:column;gap:2px}
	.bal-row{display:grid;grid-template-columns:10px minmax(70px,160px) 1fr 52px 92px;align-items:center;gap:10px;padding:7px 8px;border-radius:12px;text-align:left;width:100%;transition:background .15s}
	.bal-row[data-fv-tag]:hover{background:var(--lw-glass)}
	.bal-name{font-weight:700;font-size:14px;color:var(--lw-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
	.bal-track{height:8px;border-radius:999px;background:var(--lw-track);overflow:hidden}
	.bal-track span{display:block;height:100%;border-radius:999px;opacity:.85}
	.bal-row b{font-size:14px;font-weight:800;color:var(--lw-ink);text-align:right;white-space:nowrap}
	.bal-row b i{font-style:normal;font-size:12px;margin-left:3px}
	.bal-row b i.up{color:var(--lw-done)}.bal-row b i.down{color:var(--lw-late)}
	.bal-row small{font-size:12px;color:var(--fv-ink3);white-space:nowrap}
	.bal-row.behind{background:var(--lw-late-bg,rgba(245,192,188,.18))}
	.bal-row.behind small{color:var(--lw-late);font-weight:700}
	@media (max-width:520px){.bal-row{grid-template-columns:10px 1fr 52px;row-gap:4px}.bal-track{grid-column:2/4;grid-row:2}.bal-row small{grid-column:2/4;grid-row:3}}
	.fv-strip{display:flex;gap:8px;overflow-x:auto;padding:4px 2px 10px;margin-bottom:12px;scrollbar-width:none}
	.fv-strip::-webkit-scrollbar{display:none}
	.fv-day{flex:none;width:56px;padding:9px 0 8px;border-radius:18px;background:var(--lw-surface);border:1px solid var(--fv-line);display:flex;flex-direction:column;align-items:center;gap:1px;transition:transform .15s}
	.fv-day:hover{transform:translateY(-2px)}
	.fv-day small{font-size:10.5px;font-weight:700;color:var(--fv-ink3);text-transform:uppercase;letter-spacing:.04em}
	.fv-day b{font-size:18px;font-weight:800;color:var(--lw-ink)}
	.fv-day.past{opacity:.8}
	.fv-day.today{background:var(--lw-brand-bg);border-color:var(--lw-brand-line)}
	.fv-day.today small,.fv-day.today b{color:var(--lw-brand)}
	.fv-day.sel{box-shadow:0 0 0 3px var(--lw-brand-line)}
	.fv-pips{display:flex;gap:3px;height:6px;margin-top:3px}
	.fv-pips i{width:6px;height:6px;border-radius:50%;background:var(--lw-line)}
	.fv-pips i.d{background:#a8dfc4}.fv-pips i.s{background:#f3d79c}.fv-pips i.m{background:#f5c0bc}
	.fv-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:20px;align-items:start}
	.fv-hello{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin-bottom:14px}
	.fv-hello h1{font-size:clamp(24px,3vw,32px);font-weight:800;letter-spacing:-.02em;line-height:1.1;color:var(--lw-ink)}
	.fv-hello p{margin-top:4px;color:var(--fv-ink2);font-size:14px}
	/* wide screens: the greeting sits in the top bar (placeGreeting) */
	header>.fv-greet{flex:1;min-width:0;text-align:center}
	header>.fv-greet h1,header>.fv-greet p{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
	header>.fv-greet h1{font-size:20px;font-weight:800;letter-spacing:-.02em;line-height:1.2;color:var(--lw-ink)}
	header>.fv-greet p{font-size:13px;line-height:16px;color:var(--lw-ink2)}
	.fv-hello>.fv-kinds{margin:0}
	.fv-bar{width:150px;flex:none;margin-left:auto}
	.fv-bar .t{height:9px;border-radius:999px;background:var(--lw-track);overflow:hidden}
	.fv-bar .f{height:100%;border-radius:999px;background:linear-gradient(90deg,#b9e6cf,#8fd6b4);transition:width .5s cubic-bezier(.2,.8,.2,1)}
	.fv-bar small{display:block;text-align:right;margin-top:5px;font-size:12px;font-weight:700;color:var(--fv-ink3)}
	.fv-card{background:var(--lw-surface);border:1px solid var(--fv-line);border-radius:24px;box-shadow:0 2px 4px rgba(76,62,140,.04),0 10px 30px rgba(76,62,140,.07)}
	.fv-focus{position:relative;overflow:hidden;padding:24px;background:var(--a-bg,var(--lw-brand-bg));border-color:var(--a-line,var(--lw-brand-line))}
	.fv-focus.enter{animation:fvIn .45s cubic-bezier(.2,.8,.2,1)}
	.fv-focus.leave{animation:fvOut .28s ease-in forwards}
	@keyframes fvIn{from{opacity:0;transform:translateX(40px) scale(.98)}to{opacity:1;transform:none}}
	@keyframes fvOut{to{opacity:0;transform:translateX(-50px) scale(.97)}}
	.fv-eyebrow{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:800;letter-spacing:.07em;text-transform:uppercase;color:var(--fv-ink2);background:var(--lw-surface);padding:6px 12px;border-radius:999px;box-shadow:inset 0 0 0 1px var(--a-line,var(--lw-brand-line));max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
	.fv-main{display:flex;gap:18px;align-items:center;margin:20px 0}
	.fv-main h2{font-size:clamp(24px,3.2vw,34px);font-weight:800;letter-spacing:-.02em;line-height:1.12;color:var(--lw-ink);word-break:break-word}
	.fv-why{margin-top:8px;color:var(--fv-ink2);line-height:1.5;font-size:14.5px}
	.fv-plant{position:relative;flex:none}
	.fv-plant svg{transform:rotate(-90deg);display:block}
	.fv-plant .arc{transition:stroke-dashoffset .8s cubic-bezier(.2,.8,.2,1)}
	.fv-plant span{position:absolute;inset:0;display:grid;place-items:center}
	.fv-plant.grow span{animation:fvGrow .7s cubic-bezier(.3,1.6,.5,1)}
	@keyframes fvGrow{0%{transform:scale(1)}35%{transform:scale(.7) rotate(-8deg)}70%{transform:scale(1.3) rotate(4deg)}100%{transform:scale(1)}}
	.fv-actions{display:flex;gap:10px}
	.fv-big{height:52px;padding:0 22px;border-radius:17px;font-weight:800;font-size:15.5px;display:inline-flex;align-items:center;justify-content:center;gap:8px;transition:transform .15s,background .15s}
	.fv-big:active{transform:scale(.97)}
	.fv-big.done{flex:1;background:var(--lw-surface);color:var(--lw-done);box-shadow:inset 0 0 0 2px var(--lw-done-line),0 6px 16px rgba(46,148,112,.12)}
	.fv-big.done:hover,.fv-big.done.on{background:var(--lw-done-bg)}
	.fv-big.soft{background:var(--lw-glass);color:var(--fv-ink2);box-shadow:inset 0 0 0 1px var(--fv-line)}
	.fv-big.soft:hover{background:var(--lw-surface)}
	.fv-meta{display:flex;flex-wrap:wrap;gap:14px;margin-top:16px;font-size:13px;color:var(--fv-ink2)}
	.fv-late{color:var(--lw-late)}
	.fv-calm{text-align:center;padding:44px 24px;background:linear-gradient(135deg,var(--lw-done-bg),var(--lw-brand-bg))}
	.fv-calm .e{font-size:52px;display:inline-block;animation:fvGrow .9s cubic-bezier(.3,1.6,.5,1)}
	.fv-calm h2{margin-top:8px;font-size:24px;font-weight:800;color:var(--lw-ink)}
	.fv-calm p{margin-top:6px;color:var(--fv-ink2)}
	.fv-calm button{margin-top:14px}
	.fv-kinds{display:flex;gap:4px;padding:3px;margin:0 0 12px;width:max-content;max-width:100%;border-radius:999px;background:var(--lw-glass);box-shadow:inset 0 0 0 1px var(--lw-line)}
	.fv-kinds button{height:30px;padding:0 12px;border-radius:999px;font-size:13px;font-weight:700;color:var(--lw-ink2);white-space:nowrap;transition:all .15s}
	.fv-kinds button i{font-style:normal;font-weight:600;color:var(--lw-ink3);margin-left:5px}
	.fv-kinds button.on{background:var(--lw-surface);color:var(--lw-brand);box-shadow:inset 0 0 0 1px var(--lw-brand-line),0 2px 6px rgba(76,62,140,.08)}
	.fv-kinds button.on i{color:var(--lw-brand)}
	.fv-qhead{display:flex;justify-content:space-between;align-items:baseline;margin:24px 4px 10px}
	.fv-qhead h3{font-size:17px;font-weight:800;color:var(--lw-ink)}
	.fv-qhead small{color:var(--fv-ink3);font-weight:700}
	.fv-q{display:flex;align-items:center;gap:12px;padding:10px 12px 10px 10px;border-radius:18px;background:var(--lw-surface);border:1px solid var(--fv-line);margin-bottom:8px;cursor:pointer;transition:transform .15s,box-shadow .15s}
	.fv-q:hover{transform:translateX(3px);box-shadow:0 6px 18px rgba(76,62,140,.08)}
	.fv-q .ic{width:40px;height:40px;border-radius:13px;display:grid;place-items:center;font-size:19px;background:var(--a-bg,var(--lw-brand-bg));flex:none}
	.fv-q .tx{flex:1;min-width:0}
	.fv-q .tx b{display:block;font-weight:700;color:var(--lw-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
	.fv-q .tx small{font-size:12.5px;color:var(--fv-ink3)}
	.fv-q.done,.fv-q.skipped{opacity:.6}
	.fv-slot{font-size:12px;font-weight:800;color:var(--fv-ink3);margin:14px 6px 6px}
	.fv-slot:first-child{margin-top:0}
	.fv-q.done .tx b,.fv-q.skipped .tx b{text-decoration:line-through;text-decoration-color:var(--lw-ink3)}
	.fv-tick{width:34px;height:34px;border-radius:11px;border:2px solid var(--fv-line);background:var(--lw-surface);display:grid;place-items:center;color:transparent;font-weight:800;flex:none;transition:all .15s}
	.fv-tick:hover{border-color:var(--lw-done-line);color:var(--lw-done-line)}
	.fv-q.done .fv-tick{background:var(--lw-done-bg);border-color:var(--lw-done-line);color:var(--lw-done)}
	.fv-q.skipped .fv-tick{background:var(--lw-skip-bg);border-color:var(--lw-skip-line);color:var(--lw-skip)}
	.fv-qskip{height:34px;padding:0 10px;border-radius:11px;background:var(--lw-glass);box-shadow:inset 0 0 0 1px var(--fv-line);color:var(--fv-ink3);font-size:12.5px;font-weight:700;flex:none;transition:all .15s}
	.fv-qskip:hover{background:var(--lw-skip-bg);color:var(--lw-skip);box-shadow:inset 0 0 0 1px var(--lw-skip-line)}
	.fv-tag{display:inline-flex;align-items:center;gap:5px}
	.fv-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none}
	.fv-panel{padding:18px}
	.fv-panel h3{display:flex;justify-content:space-between;align-items:baseline;font-size:16px;font-weight:800;color:var(--lw-ink);margin-bottom:12px}
	.fv-panel h3 small{font-size:12px;font-weight:600;color:var(--fv-ink3)}
	.fv-garden{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
	.fv-g{padding:12px 6px;border-radius:18px;background:var(--a-bg,var(--lw-brand-bg));text-align:center;border:1px solid transparent;transition:all .15s;min-width:0}
	.fv-g:hover{border-color:var(--a-line,var(--lw-brand-line));transform:translateY(-2px)}
	.fv-g .fv-plant{margin:0 auto 6px}
	.fv-g b{display:block;font-size:12.5px;font-weight:700;color:var(--lw-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
	.fv-g small{font-size:11px;color:var(--fv-ink3)}
	.fv-g.done{opacity:.65}
	.fv-g.done:hover{opacity:1}
	.fv-g .more{color:var(--fv-ink3);font-weight:800;margin-left:3px}
	.fv-crumbs{display:flex;align-items:center;flex-wrap:wrap;gap:2px 6px;min-width:0}
	.fv-crumbs button{font:inherit;color:var(--fv-ink3);border-radius:8px;padding:0 2px}
	.fv-crumbs button:hover{color:var(--lw-ink)}
	.fv-crumbs .up{display:inline-grid;place-items:center;width:26px;height:26px;border-radius:50%;background:var(--lw-brand-bg);color:var(--lw-ink);font-size:14px;margin-right:2px}
	.fv-crumbs .sep{color:var(--fv-ink3);font-weight:600}
	.fv-crumbs .cur{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
	.fv-panel h3 .fv-all{font-size:12px;font-weight:700;color:var(--fv-ink3);white-space:nowrap;margin-left:8px}
	.fv-panel h3 .fv-all:hover{color:var(--lw-ink);text-decoration:underline}
	.fv-leaf{position:fixed;z-index:9999;pointer-events:none;font-size:22px;transform:translate(-50%,-50%);animation:fvFly 1.1s cubic-bezier(.15,.8,.3,1) forwards}
	@keyframes fvFly{0%{opacity:0;transform:translate(-50%,-50%) scale(.4)}15%{opacity:1}75%{opacity:1}100%{opacity:0;transform:translate(calc(-50% + var(--dx)),calc(-50% + var(--dy))) rotate(var(--rot))}}
	@media (max-width:640px){
		.fv-focus{padding:14px;border-radius:20px}.fv-main{gap:12px;margin:12px 0}.fv-bar{width:100px}
		.fv-eyebrow{font-size:10.5px;padding:4px 10px}
		.fv-focus .fv-plant{width:60px!important;height:60px!important}
		.fv-focus .fv-plant svg{width:60px;height:60px}
		.fv-focus .fv-plant span{font-size:26px!important}
		.fv-main h2{font-size:21px}.fv-why{margin-top:4px;font-size:13px;line-height:1.4}
		.fv-actions{gap:8px}.fv-big{height:42px;padding:0 14px;border-radius:14px;font-size:14.5px}
		.fv-meta{margin-top:10px;gap:12px;font-size:12px}
		.fv-hello{margin-bottom:10px}.fv-hello h1{font-size:22px}.fv-hello p{font-size:13px}
		.fv-strip{gap:6px;margin-bottom:6px}.fv-day{width:48px;padding:6px 0;border-radius:15px}.fv-day b{font-size:16px}
		.fv-qhead{margin:16px 4px 8px}.fv-qhead h3{font-size:16px}
		.fv-q{gap:10px;padding:7px 10px 7px 7px;border-radius:15px;margin-bottom:6px}
		.fv-q .ic{width:34px;height:34px;border-radius:11px;font-size:17px}
		.fv-q .tx b{font-size:14.5px}.fv-q .tx small{font-size:12px}
		.fv-tick{width:30px;height:30px;border-radius:10px}.fv-qskip{height:30px;padding:0 8px;border-radius:10px;font-size:12px}
		.fv-calm{padding:28px 18px}.fv-calm .e{font-size:40px}.fv-calm h2{font-size:20px}
	}
	@media (prefers-reduced-motion:reduce){#focusView *{animation:none!important;transition:none!important}}
	.wk-head{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;margin-bottom:10px;flex-wrap:wrap}
	.wk-head h1{font-size:clamp(24px,3vw,32px);font-weight:800;letter-spacing:-.02em;color:var(--lw-ink);line-height:1.1}
	.wk-head p{margin-top:4px;color:var(--lw-ink2);font-size:14px}
	.wk-nav{display:flex;gap:6px}
	.wk-nav button{min-width:38px;height:38px;padding:0 10px;border-radius:12px;background:var(--lw-surface);border:1px solid var(--lw-line);font-size:20px;font-weight:700;color:var(--lw-ink2)}
	.wk-nav button.txt{font-size:13px;color:var(--lw-brand);background:var(--lw-brand-bg);border-color:var(--lw-brand-line)}
	.wk-nav button:hover{border-color:var(--lw-brand-line)}
	.wk-legend{display:flex;flex-wrap:wrap;gap:14px;margin:0 2px 12px;font-size:12px;font-weight:600;color:var(--lw-ink3)}
	.wk-legend i{display:inline-block;width:11px;height:11px;border-radius:4px;margin-right:5px;vertical-align:-1px;background:var(--lw-surface);box-shadow:inset 0 0 0 1.5px var(--lw-line)}
	.wk-legend i.d{background:var(--lw-done-line);box-shadow:none}.wk-legend i.s{background:var(--lw-skip-line);box-shadow:none}.wk-legend i.m{background:var(--lw-surface);box-shadow:inset 0 0 0 1.5px var(--lw-late-line)}
	.cal-top .wk-head{flex-wrap:nowrap}
	.cal-top .wk-head>div:first-child{min-width:0}
	.cal-top .wk-head h1,.cal-top .wk-head p{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
	.cal-top .wk-nav{flex:none}
	.cal-pane{position:relative;overflow-y:auto;overflow-x:hidden;overflow-anchor:none;overscroll-behavior:contain;margin:0 -6px;padding:0 6px;border-radius:16px;scrollbar-width:thin;scrollbar-color:var(--lw-line) transparent}
	.cal-pane:focus-visible{outline:2px solid var(--lw-brand-line)}
	.cal-dows{position:sticky;top:0;z-index:2;background:var(--lw-surface);border:1px solid var(--lw-line);border-radius:12px;padding:5px 0}
	.cal-sec{padding-bottom:14px}
	.cal-sec>h2{display:flex;align-items:baseline;gap:8px;padding:8px 4px;font-size:16px;font-weight:800;color:var(--lw-ink)}
	.cal-sec>h2 small{font-size:12.5px;font-weight:600;color:var(--lw-ink3)}
	.wk-board{display:grid;grid-template-columns:repeat(7,minmax(130px,1fr));gap:10px;overflow-x:auto;padding-bottom:8px}
	.wk-col{background:var(--lw-glass);border:1px solid var(--lw-line);border-radius:20px;padding:10px 8px;min-height:300px}
	.wk-col.now{background:var(--lw-surface);border-color:var(--lw-brand-line);box-shadow:0 0 0 3px var(--lw-brand-bg)}
	.wk-col h4{display:flex;justify-content:space-between;align-items:baseline;margin:0 4px 10px;font-size:13px;font-weight:800;color:var(--lw-ink2);cursor:pointer}
	.wk-col h4 b{font-weight:700;color:var(--lw-ink3)}
	.wk-col.now h4,.wk-col.now h4 b{color:var(--lw-brand)}
	.wk-items{display:flex;flex-direction:column;gap:6px}
	.wk-chip{display:flex;align-items:center;gap:7px;padding:8px 9px;border-radius:13px;background:var(--a-bg,var(--lw-brand-bg));border:1px solid var(--a-line,var(--lw-line));font-size:12.5px;font-weight:600;color:var(--lw-ink);cursor:pointer;min-width:0;transition:transform .15s}
	.wk-chip:hover{transform:translateY(-1px)}
	.wk-nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
	.wk-sk{flex:none;width:22px;height:22px;margin:-3px -3px -3px 0;border-radius:7px;display:grid;place-items:center;font-size:12px;font-weight:800;color:var(--lw-ink3);opacity:.6;transition:all .15s}
	.wk-sk:hover{opacity:1;background:var(--lw-skip-bg);color:var(--lw-skip)}
	.wk-k{width:17px;height:17px;border-radius:6px;border:2px solid var(--a,#b7aef0);flex:none;display:grid;place-items:center;font-size:10px;font-weight:800;color:var(--lw-surface);background:var(--lw-surface);padding:0}
	button.wk-k:hover{background:var(--lw-done-bg);border-color:#8fd6b4}
	.wk-chip.done .wk-k{background:var(--a,#8fd6b4);border-color:var(--a,#8fd6b4)}
	.wk-chip.skipped .wk-k{background:var(--lw-skip-bg);border-color:var(--lw-skip-line);color:var(--lw-skip)}
	.wk-chip.done,.wk-chip.skipped{opacity:.65}
	.wk-chip.done .wk-nm,.wk-chip.skipped .wk-nm{text-decoration:line-through}
	.wk-chip.missed{background:var(--lw-surface);border-style:dashed;border-color:var(--lw-late-line)}
	.wk-free{font-size:12.5px;color:var(--lw-ink3);padding:4px}
	.wk-slot{font-size:11px;font-weight:700;color:var(--lw-ink3);margin:4px 3px -1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
	.wk-slot:first-child{margin-top:0}
	.mo-filters{display:flex;flex-wrap:wrap;gap:0 8px}
	.mo-filters .fv-kinds:empty{display:none}
	.mo-filters .fv-kinds{overflow-x:auto}
	@media (max-width:700px){
		.wk-board{grid-template-columns:1fr;overflow:visible;gap:8px}
		.wk-col{min-height:0;display:flex;gap:10px;align-items:flex-start;padding:10px}
		.wk-col h4{flex-direction:column;align-items:center;width:42px;margin:0;flex:none;padding-top:3px;gap:0}
		.wk-col h4 b{font-size:18px;color:var(--lw-ink)}
		.wk-col.past{opacity:.85}
		.wk-items{flex:1;flex-direction:row;flex-wrap:wrap;min-width:0}
		.wk-chip{max-width:100%}
		.wk-slot{flex-basis:100%;margin:2px 3px -2px}
	}
	#calWrap:not(.hidden){display:grid;grid-template-columns:minmax(0,1fr) 250px;gap:16px;align-items:start}
	#calSide{position:sticky;top:96px;max-height:calc(100vh - 112px);display:flex;flex-direction:column;gap:12px;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}
	#calLists{display:contents}
	#basket,.cl-box{flex:none;display:flex;flex-direction:column;min-height:0;background:var(--lw-glass);border:1px solid var(--lw-line);border-radius:20px;padding:10px}
	.cl-top{display:flex;align-items:center;gap:6px}
	.cl-add{width:30px;height:30px;flex:none;border-radius:10px;font-size:18px;line-height:1;color:var(--lw-brand);background:var(--lw-brand-bg);border:1px solid var(--lw-brand-line)}
	.cl-add:hover{filter:brightness(.97)}
	#listItemOverlay{position:fixed;inset:0;z-index:60;display:none;align-items:center;justify-content:center;padding:16px;background:var(--lw-veil);backdrop-filter:blur(4px)}
	#listItemOverlay.open{display:flex}
	#listItemOverlay .li-card{width:100%;max-width:400px;background:var(--lw-surface);color:var(--lw-ink);border:1px solid var(--lw-line);border-radius:22px;padding:20px;box-shadow:0 20px 50px rgba(60,45,120,.18)}
	#listItemOverlay h3{font-size:17px;font-weight:800;margin:0 0 14px}
	#listItemOverlay .li-lbl{display:block;font-size:12px;font-weight:700;color:var(--lw-ink2);margin:10px 2px 5px}
	#liName,#liNotes{width:100%;padding:9px 12px;border-radius:12px;border:1px solid var(--lw-line);background:var(--lw-soft);color:var(--lw-ink);font-size:14px;font-family:inherit}
	#liNotes{resize:vertical;min-height:84px;line-height:1.45}
	#liName:focus,#liNotes:focus{outline:none;border-color:var(--lw-brand-line);box-shadow:0 0 0 3px var(--lw-brand-bg)}
	#listItemOverlay .li-err{margin:8px 2px 0;font-size:12px;color:var(--lw-late)}
	#listItemOverlay .li-btns{display:flex;align-items:center;gap:8px;margin-top:16px}
	#listItemOverlay .li-btns span{flex:1}
	#listItemOverlay .li-btns button{padding:8px 14px;border-radius:12px;font-size:14px;font-weight:700}
	#listItemOverlay .li-pri{color:var(--lw-brand);background:var(--lw-brand-bg);border:1px solid var(--lw-brand-line)}
	#listItemOverlay .li-pri:disabled{opacity:.5}
	#listItemOverlay .li-sec{color:var(--lw-ink2)}
	#listItemOverlay .li-del{color:var(--lw-late)}
	@media (max-width:640px){#liName,#liNotes{font-size:16px}}
	.cl-head{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:4px 6px;font-size:15px;font-weight:800;color:var(--lw-ink);text-align:left}
	.cl-head i{font-style:normal;font-size:12px;font-weight:700;color:var(--lw-brand);background:var(--lw-brand-bg);border-radius:999px;padding:1px 8px}
	.cl-head em{margin-left:auto;font-style:normal;color:var(--lw-ink3);transition:transform .15s}
	.cl-box.closed .cl-head em{transform:rotate(-90deg)}
	.cl-body{display:flex;flex-direction:column;min-height:0;margin-top:8px}
	.cl-box.closed .cl-body{display:none}
	.cl-hint{margin:0 4px 8px;font-size:12px;line-height:1.4;color:var(--lw-ink3)}
	.cl-list{display:flex;flex-direction:column;gap:6px;overflow-y:auto;min-height:0;max-height:210px;padding:2px}
	.cl-list .wk-chip{flex:none;cursor:grab}
	#bkHead{display:flex;align-items:center;gap:8px;width:100%;padding:4px 6px;font-size:15px;font-weight:800;color:var(--lw-ink);text-align:left}
	#bkHead i{font-style:normal;font-size:12px;font-weight:700;color:var(--lw-brand);background:var(--lw-brand-bg);border-radius:999px;padding:1px 8px}
	#bkHead em{margin-left:auto;font-style:normal;color:var(--lw-ink3);transition:transform .15s}
	#basket.closed #bkHead em{transform:rotate(-90deg)}
	#bkBody{display:flex;flex-direction:column;min-height:0;margin-top:8px}
	#basket.closed #bkBody{display:none}
	#bkForm{display:flex;gap:6px}
	#bkInput{flex:1;min-width:0;height:36px;padding:0 11px;border-radius:12px;border:1px solid var(--lw-line);background:var(--lw-surface);color:var(--lw-ink);font-size:13px}
	#bkInput:focus{outline:none;border-color:var(--lw-brand-line);box-shadow:0 0 0 3px var(--lw-brand-bg)}
	#bkAdd{width:36px;height:36px;flex:none;border-radius:12px;font-size:20px;line-height:1;color:var(--lw-brand);background:var(--lw-brand-bg);border:1px solid var(--lw-brand-line)}
	#bkHint{margin:8px 4px;font-size:12px;line-height:1.4;color:var(--lw-ink3)}
	#bkList{display:flex;flex-direction:column;gap:6px;overflow-y:auto;min-height:0;max-height:300px;padding:2px}
	#bkList .wk-chip{flex:none}
	@media (max-width:1299px){
		#calWrap:not(.hidden){grid-template-columns:minmax(0,1fr);gap:12px}
		#calSide{order:-1;position:static;max-height:none}
		#bkList,.cl-list{flex-direction:row;flex-wrap:wrap;max-height:132px}
		#bkList .wk-chip,.cl-list .wk-chip{max-width:100%}
		#bkInput{font-size:16px}
	}
	.mo-board{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:8px}
	.mo-dow{font-size:12px;font-weight:800;color:var(--lw-ink3);text-align:center}
	.mo-cell{background:var(--lw-glass);border:1px solid var(--lw-line);border-radius:16px;padding:7px 6px;min-height:112px;min-width:0;display:flex;flex-direction:column;gap:4px;cursor:pointer;transition:border-color .15s}
	.mo-cell:hover{border-color:var(--lw-brand-line)}
	.mo-cell.blank{background:none;border:none;cursor:default}
	.mo-cell.now{background:var(--lw-surface);border-color:var(--lw-brand-line);box-shadow:0 0 0 3px var(--lw-brand-bg)}
	.mo-cell.past{opacity:.85}
	.mo-cell h4{display:flex;justify-content:space-between;align-items:center;margin:0 2px 2px;font-size:13px;font-weight:800;color:var(--lw-ink2)}
	.mo-cell.now h4{color:var(--lw-brand)}
	.mo-cell h4 small{font-size:11px;font-weight:700;color:var(--lw-ink3)}
	.mo-chip{display:flex;align-items:center;gap:5px;padding:3px 6px;border-radius:8px;background:var(--a-bg,var(--lw-brand-bg));border:1px solid var(--a-line,var(--lw-line));font-size:11.5px;font-weight:600;color:var(--lw-ink);min-width:0}
	.mo-chip .wk-k{width:12px;height:12px;border-radius:4px;border-width:1.5px;font-size:8px}
	.mo-chip.done .wk-k{background:var(--a,#8fd6b4);border-color:var(--a,#8fd6b4)}
	.mo-chip.skipped .wk-k{background:var(--lw-skip-bg);border-color:var(--lw-skip-line);color:var(--lw-skip)}
	.mo-chip.done,.mo-chip.skipped{opacity:.65}
	.mo-chip.done .wk-nm,.mo-chip.skipped .wk-nm{text-decoration:line-through}
	.mo-chip.missed{background:var(--lw-surface);border-style:dashed;border-color:var(--lw-late-line)}
	.mo-more{font-size:11px;font-weight:700;color:var(--lw-ink3);padding:0 4px}
	.mo-dots{display:none}
	@media (max-width:700px){
		.mo-board{gap:4px}
		.cal-top .wk-head h1{font-size:21px}.cal-top .wk-head p{font-size:13px}
		.mo-cell{min-height:58px;padding:5px 3px;border-radius:12px;align-items:center}
		.mo-cell h4{margin:0;justify-content:center}.mo-cell h4 small{display:none}
		.mo-chip,.mo-more{display:none}
		.mo-dots{display:flex;flex-wrap:wrap;justify-content:center;gap:3px;max-width:100%}
		.mo-dots i{width:7px;height:7px;border-radius:50%;background:var(--a,var(--lw-brand-line))}
		.mo-dots i.open{background:var(--lw-surface);box-shadow:inset 0 0 0 1.5px var(--a,var(--lw-brand-line))}
		.mo-dots i.missed{background:var(--lw-surface);box-shadow:inset 0 0 0 1.5px var(--lw-late-line)}
		.mo-dots i.skipped{background:var(--lw-skip-line)}
	}`;

	const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	const parse = s => new Date(s + 'T00:00:00');
	const esc = s => escapeHtml(String(s ?? ''));
	const isFinished = t => FINISHED.includes(t.taskStatus);

	// Pastel tint for a tile's first tag (tag colour mixed into white).
	function tint(tile) {
		const id = (tile.tags || [])[0];
		const c = id && window.tagColor ? window.tagColor(id) : '';
		if (!c) return '';
		return `--a:${c};--a-bg:color-mix(in srgb, ${c} 13%, var(--lw-surface));--a-line:color-mix(in srgb, ${c} 35%, var(--lw-surface))`;
	}
	function tagLabel(tile) {
		const id = (tile.tags || [])[0];
		if (!id) return '';
		const c = window.tagColor ? window.tagColor(id) : '';
		return `<span class="fv-tag" translate="no">${c ? `<span class="fv-dot" style="background:${c}"></span>` : ''}${esc(tagPath(id))}</span>`;
	}
	function freqLabel(raw) {
		const mode = (raw && raw.frequency_mode) || 'daily';
		return { daily: _t('Daily'), weekly: _t('Weekly'), monthly: _t('Monthly'), once: _t('One-time') }[mode] || '';
	}
	function shortDate(s) {
		if (!s) return '';
		return new Date(String(s).slice(0, 10) + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
	}
	const healthIcon = tile => tilePlant({ status: tile.taskStatus }, tile.health).emoji;

	// Ring that fills with health, the tile's health icon in the middle.
	function plant(tile, size, fromHealth, icon) {
		const r = size / 2 - 5, c = 2 * Math.PI * r;
		const h = fromHealth ?? tile.health;
		const stroke = tint(tile) ? 'var(--a)' : '#9f93ec';
		return `<div class="fv-plant" style="width:${size}px;height:${size}px" data-c="${c}"><svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
			<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="var(--lw-surface)" stroke="var(--lw-glass)" stroke-width="6"/>
			<circle class="arc" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${stroke}" stroke-opacity=".6" stroke-width="6" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - h / 100)}"/>
			</svg><span style="font-size:${Math.round(size * .42)}px">${icon || tilePlant({ status: tile.taskStatus }, h).emoji}</span></div>`;
	}

	// Today's list: only what is scheduled for today (no overdue items from
	// earlier days — those live in All tiles), by time of day, weakest first.
	function todayItems() {
		const { done, skipped, remaining } = getTodaySummary();
		const slot = t => SLOT_ORDER[tileTimeOfDay(rawTiles[t.id])] ?? 9;
		remaining.sort((a, b) => (slot(a) - slot(b)) || (a.health - b.health));
		return { done, skipped, remaining };
	}

	function renderStrip() {
		const today = new Date(); today.setHours(0, 0, 0, 0);
		const todayStr = iso(today);
		let html = '';
		for (let i = -6; i <= 7; i++) {
			const d = new Date(today); d.setDate(today.getDate() + i);
			const day = iso(d);
			const s = getTodaySummary(i === 0 ? undefined : day);
			const pips = [...s.done.map(() => 'd'), ...s.skipped.map(() => 's'), ...s.remaining.map(() => i < 0 ? 'm' : '')].slice(0, 4);
			const sel = (selDay || todayStr) === day;
			html += `<button type="button" class="fv-day ${i < 0 ? 'past' : ''} ${i === 0 ? 'today' : ''} ${sel ? 'sel' : ''}" data-day="${day}">
				<small>${i === 0 ? esc(_t('Today')) : esc(d.toLocaleDateString(undefined, { weekday: 'short' }))}</small><b>${d.getDate()}</b>
				<span class="fv-pips">${pips.map(p => `<i class="${p}"></i>`).join('')}</span></button>`;
		}
		const strip = document.getElementById('fvStrip');
		strip.innerHTML = html;
		setTimeout(() => {   // after layout (the view may have just been unhidden)
			const s = strip.querySelector('.sel');
			if (s) strip.scrollLeft = s.offsetLeft - strip.offsetLeft - strip.clientWidth / 2 + s.clientWidth / 2;
		}, 0);
	}

	function queueRow(t, state, opts = {}) {
		const raw = rawTiles[t.id];
		const slot = tileTimeOfDay(raw);
		const bits = [];
		if (slot && !opts.grouped) bits.push(`${SLOT_ICON[slot] || ''} ${esc(_t(slot.charAt(0).toUpperCase() + slot.slice(1)))}`);
		const tag = tagLabel(t);
		if (tag) bits.push(tag);
		if (opts.late) bits.push(`<span class="fv-late">${esc(_t('Overdue'))}</span>`);
		if (state === 'missed') bits.push(`<span class="fv-late">${esc(_t('Missed'))}</span>`);
		const tick = opts.tick ? `<button type="button" class="fv-tick" data-fv-tick="${t.id}" aria-label="${esc(_t('Done'))}">${state === 'skipped' ? '⏭' : '✓'}</button>` : '';
		const skip = opts.skip ? `<button type="button" class="fv-qskip" data-fv-skip="${t.id}">${esc(_t('Skip'))}</button>` : '';
		return `<div class="fv-q ${state === 'done' ? 'done' : state === 'skipped' ? 'skipped' : ''}" style="${tint(t)}" data-fv-open="${t.id}">
			<div class="ic">${healthIcon(t)}</div>
			<div class="tx"><b translate="no">${esc(t.name)}</b><small>${bits.join(' · ') || esc(freqLabel(raw))}</small></div>${skip}${tick}</div>`;
	}

	// Open rows under Morning / Afternoon / Evening / Night / Any time labels,
	// then done + skipped under "Done". Labels only when something has a time;
	// rows then drop the slot from their meta line (the label already says it).
	function slotQueue(open, closed, openRow, closedRow) {
		const grouped = open.some(t => slotOf(t));
		const label = (icon, text) => `<div class="fv-slot">${icon} ${esc(text)}</div>`;
		const html = [...SLOTS, ''].map(s => {
			const group = open.filter(t => slotOf(t) === s);
			if (!group.length) return '';
			return (grouped ? label(SLOT_ICON[s] || '🕒', _t(SLOT_LABEL[s])) : '') + group.map(t => openRow(t, grouped)).join('');
		}).join('');
		const rest = closed.map(([t, st]) => closedRow(t, st, grouped)).join('');
		return html + (rest && grouped ? label('✓', _t('Done')) : '') + rest;
	}

	// Greeting + date. On the Today tab it follows the day picked in the strip;
	// on every other tab it is always about today.
	function renderGreeting() {
		const hi = document.getElementById('fvHi');
		if (!hi) return;
		const todayStr = todayLocal();
		const day = (view === 'today' && selDay) || todayStr;
		const longDate = parse(day).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
		const { done, skipped, remaining } = byKind(getTodaySummary(day === todayStr ? undefined : day));
		const handled = done.length + skipped.length;
		const hr = new Date().getHours();
		hi.textContent = day === todayStr ? (hr < 5 ? _t('Good evening') : hr < 12 ? _t('Good morning') : hr < 18 ? _t('Good afternoon') : _t('Good evening')) + ' 👋' : longDate;
		document.getElementById('fvSub').textContent = day === todayStr ? `${longDate} · ${_t('{n} to go', { n: remaining.length })}`
			: day > todayStr ? _t('{n} planned', { n: remaining.length }) : _t('{n} of {total} done that day', { n: handled, total: handled + remaining.length });
	}

	function renderMain(enter) {
		renderGreeting();
		const todayStr = todayLocal();
		const day = selDay || todayStr;
		const isToday = day === todayStr, future = day > todayStr;
		let focusHtml = '', queueHtml = '', title = '', count = '';
		let total = 0, handled = 0;

		const all = isToday ? todayItems() : getTodaySummary(day);
		renderKinds(all);
		const allTotal = all.done.length + all.skipped.length + all.remaining.length;
		const kindDone = { routine: _t('Routines all done'), once: _t('One-time tasks all done') }[kind];
		const showAll = `<button type="button" class="fv-big soft" style="flex:none" data-fv-kind="all">${esc(_t('Show all'))}</button>`;
		const emptyKind = `<div class="fv-card fv-calm"><div class="e">🗂️</div><h2>${esc(_t('Nothing here'))}</h2><p>${esc(kind === 'once' ? _t('No one-time tasks on this day.') : _t('No routines on this day.'))}</p>${showAll}</div>`;

		if (isToday) {
			const { done, skipped, remaining } = byKind(all);
			total = done.length + skipped.length + remaining.length;
			handled = done.length + skipped.length;
			const f = remaining[0];
			if (f) {
				const raw = rawTiles[f.id];
				const late = getNextDueLabel(f.id) === 'overdue';
				const hint = f.health < 40 ? tileSuggestion(raw)?.hint : '';
				const why = hint || [freqLabel(raw), f.lastDone ? _t('Last done {date}', { date: shortDate(f.lastDone) }) : _t('Not done yet')].filter(Boolean).join(' · ');
				const eyebrow = late ? `⏰ ${_t('Needs you')}` : f.health < 40 ? `🌱 ${_t('Needs care')}` : `🎯 ${_t('Up next')}`;
				const tagText = (f.tags || [])[0] ? ` · ${tagPath(f.tags[0])}` : '';
				focusHtml = `<div class="fv-card fv-focus ${enter ? 'enter' : ''}" style="${tint(f)}" data-fv-focus="${f.id}">
					<span class="fv-eyebrow"><span>${esc(eyebrow)}</span><span translate="no">${esc(tagText)}</span></span>
					<div class="fv-main">${plant(f, 92)}<div style="min-width:0"><h2 translate="no">${esc(f.name)}</h2><div class="fv-why">${esc(why)}</div></div></div>
					<div class="fv-actions">
						<button type="button" class="fv-big done" data-fv-done="${f.id}">✓ ${esc(_t('Done'))}</button>
						<button type="button" class="fv-big soft" data-fv-skip="${f.id}">${esc(_t('Skip'))}</button>
						<button type="button" class="fv-big soft" data-fv-open="${f.id}" aria-label="${esc(_t('Details'))}">⋯</button>
					</div>
					<div class="fv-meta"><span>🔁 ${esc(freqLabel(raw))}</span><span>${healthIcon(f)} ${esc(_t(f.healthLabel || ''))}</span>${late ? `<span class="fv-late">⏰ ${esc(_t('Overdue'))}</span>` : ''}</div>
				</div>`;
			} else if (total && kindDone) {
				focusHtml = `<div class="fv-card fv-calm"><div class="e">🌳</div><h2>${esc(kindDone)}</h2><p>${esc(all.remaining.length ? _t('{n} more to go under All.', { n: all.remaining.length }) : _t('Your garden thanks you. Rest well.'))}</p>${all.remaining.length ? showAll : ''}</div>`;
			} else if (total) {
				focusHtml = `<div class="fv-card fv-calm"><div class="e">🌳</div><h2>${esc(_t('All done for today'))}</h2><p>${esc(_t('Your garden thanks you. Rest well.'))} 🌙</p></div>`;
			} else if (allTotal) {
				focusHtml = emptyKind;
			} else {
				focusHtml = `<div class="fv-card fv-calm"><div class="e">☁️</div><h2>${esc(_t('Nothing planned today'))}</h2><p>${esc(_t('Enjoy the quiet, or add something new.'))}</p>
					<button type="button" class="fv-big done" style="flex:none" data-fv-add>＋ ${esc(_t('New tile'))}</button></div>`;
			}
			const rest = remaining.slice(1);
			queueHtml = slotQueue(rest, [...done.map(t => [t, 'done']), ...skipped.map(t => [t, 'skipped'])],
				(t, grouped) => queueRow(t, '', { tick: true, skip: true, late: getNextDueLabel(t.id) === 'overdue', grouped }),
				(t, st, grouped) => queueRow(t, st, { tick: true, grouped }));
			title = f ? _t('After that') : _t('Handled today');
			count = rest.length + done.length + skipped.length;
		} else {
			const { done, skipped, remaining } = byKind(all);
			total = done.length + skipped.length + remaining.length;
			handled = done.length + skipped.length;
			focusHtml = !total && allTotal ? emptyKind : `<div class="fv-card fv-calm" style="padding:28px 24px"><div class="e">${future ? '📅' : '🗓️'}</div>
				<h2>${esc(future ? _t('Planned') : _t('Looking back'))}</h2><p>${esc(future ? _t('Open a tile to change its plan.') : _t('Open a tile to add or fix a log for that day.'))}</p>
				<button type="button" class="fv-big soft" style="flex:none" data-day="${todayStr}">← ${esc(_t('Back to today'))}</button></div>`;
			queueHtml = slotQueue(remaining, [...done.map(t => [t, 'done']), ...skipped.map(t => [t, 'skipped'])],
				(t, grouped) => queueRow(t, future ? '' : 'missed', { grouped }),
				(t, st, grouped) => queueRow(t, st, { grouped }));
			title = future ? _t('Planned') : _t('That day');
			count = total;
		}
		document.querySelector('#focusView .fv-bar').style.visibility = future || !total ? 'hidden' : '';
		document.getElementById('fvFill').style.width = total ? `${handled / total * 100}%` : '0';
		document.getElementById('fvBarTxt').textContent = _t('{n} of {total} done', { n: handled, total });
		document.getElementById('fvFocus').innerHTML = focusHtml;
		document.getElementById('fvQTitle').textContent = title;
		document.getElementById('fvQCount').textContent = count ? String(count) : '';
		document.getElementById('fvQueue').innerHTML = queueHtml;
		document.getElementById('fvQHead').style.display = queueHtml ? '' : 'none';
	}

	// All · Routines · One-time switch. Shown only when the day mixes both kinds
	// (or a filter is on, so it can always be turned off again).
	// The same switch (and the same saved choice) is used by Today, Week and All tiles.
	function renderKinds(s, id = 'fvKinds', keep = false) {
		const box = document.getElementById(id);
		if (!box) return;
		const list = Array.isArray(s) ? s : [...s.done, ...s.skipped, ...s.remaining];
		const once = list.filter(isOnce).length, routine = list.length - once;
		if (kind === 'all' && !keep && (!once || !routine)) { box.innerHTML = ''; box.style.display = 'none'; return; }
		const b = (k, label, n) => `<button type="button" class="${kind === k ? 'on' : ''}" data-fv-kind="${k}" aria-pressed="${kind === k}">${esc(label)}<i>${n}</i></button>`;
		box.style.display = '';
		box.innerHTML = b('all', _t('All'), list.length) + b('routine', _t('Routines'), routine) + b('once', _t('One-time'), once);
	}
	function setKind(k) {
		kind = ['routine', 'once'].includes(k) ? k : 'all';
		try { localStorage.setItem(KIND_KEY, kind); } catch (err) {}
		window.track?.('today_kind', { kind, view });
		renderGreeting();
		if (view === 'week') renderWeek();
		else if (view === 'month') renderMonth();
		else if (view === 'tiles') { if (typeof applyFilters === 'function') applyFilters(); }
		else render(true);
	}
	// app.js's tile grid asks these: is a tile in the chosen kind, and draw the switch.
	window.lwOfKind = t => ofKind(t);
	window.lwRenderTileKinds = list => renderKinds(list, 'tlKinds');

	// Health per tag (including its sub-tags). The garden starts at the top-level areas;
	// tapping an area drills into its sub-areas; at the last level it shows the tag's tiles.
	let gardenRoot = null; // tag id we've drilled into, null = top level (not persisted)
	let gardenOwn = false; // showing only the tiles tagged with gardenRoot itself (its "General" card)
	// An area whose tasks are all completed stays in the garden for a while instead of vanishing.
	const DONE_AREA_DAYS = 30;
	// Day a completed task was finished. completed_at needs scripts/task-completed-at.sql;
	// without it, the latest day we know of: last done check-in, planned day or creation.
	function finishedOn(t) {
		const raw = rawTiles[t.id] || {};
		const day = v => { const d = new Date(v); return isNaN(d) ? '' : toDay(d); };
		if (raw.completed_at) return day(raw.completed_at);
		const today = todayLocal();
		const known = [raw.end_date, t.lastDone && String(t.lastDone).slice(0, 10), t.createdAt && day(t.createdAt)];
		return known.filter(d => d && d <= today).sort().pop() || '';
	}
	const toDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	function renderGarden() {
		const all = TAGS || [];
		if (gardenRoot && !TAGS_BY_ID[gardenRoot]) gardenRoot = null;
		if (!gardenRoot) gardenOwn = false;
		const childrenOf = id => all.filter(t => (t.parent_id || null) === id);
		const kids = id => childrenOf(id).flatMap(t => [t.id, ...kids(t.id)]);
		const listed = listTagIds();
		const open = tiles.filter(t => !isFinished(t) && !isListed(t, listed));
		const health = ids => {
			const members = open.filter(t => (t.tags || []).some(id => ids.has(id)));
			return members.length ? { avg: Math.round(members.reduce((s, t) => s + t.health, 0) / members.length), n: members.length } : null;
		};
		const subtree = id => new Set([id, ...kids(id)]);
		const since = new Date(todayLocal() + 'T00:00:00');
		since.setDate(since.getDate() - DONE_AREA_DAYS);
		const recent = tiles.filter(t => t.taskStatus === 'completed' && !isListed(t, listed) && finishedOn(t) >= toDay(since));
		const justDone = ids => recent.some(t => (t.tags || []).some(id => ids.has(id)));
		const cards = childrenOf(gardenRoot).map(tag => {
			const ids = subtree(tag.id), h = health(ids);
			if (h) return { tag, ...h };
			return justDone(ids) ? { tag, avg: 100, done: true } : null;
		}).filter(Boolean)
			.sort((a, b) => !!a.done - !!b.done || String(a.tag.name || '').localeCompare(String(b.tag.name || ''), undefined, { sensitivity: 'base', numeric: true }));
		renderGardenHead();
		const box = document.getElementById('fvGarden');
		// Last level: no sub-areas left to open, so show the tiles themselves, weakest first.
		if (gardenRoot && (gardenOwn || !cards.length)) {
			const list = open.filter(t => (t.tags || []).includes(gardenRoot)).sort((a, b) => a.health - b.health);
			box.innerHTML = list.map(t => {
				const c = window.tagColor ? window.tagColor(gardenRoot) : '';
				const look = { ...t, tags: [gardenRoot] };
				return `<button type="button" class="fv-g" style="${c ? tint(look) : ''}" data-fv-open="${t.id}" title="${esc(t.name)}">${plant(look, 52)}<b translate="no">${esc(t.name)}</b><small>${esc(_t(tilePlant({ status: t.taskStatus }, t.health).label))}</small></button>`;
			}).join('') || `<div class="fv-empty">${esc(_t('Nothing open here right now.'))}</div>`;
			return;
		}
		// Tiles tagged with the area itself (not a sub-area) get their own card.
		if (gardenRoot) {
			const own = health(new Set([gardenRoot]));
			if (own) cards.push({ tag: TAGS_BY_ID[gardenRoot], ...own, general: true });
		}
		if (!cards.length) {
			box.innerHTML = `<div class="fv-empty">${esc(_t('Tag your tiles to see how each area of your life is doing.'))}</div>`;
			return;
		}
		box.innerHTML = cards.map(({ tag, avg, general, done }) => {
			const c = window.tagColor ? window.tagColor(tag.id) : '';
			const fake = { tags: [tag.id], health: avg, taskStatus: 'in progress' };
			const label = done ? _t('All done') : _t(tilePlant({}, avg).label);
			const act = `data-fv-garden="${tag.id}"${general ? ' data-fv-own' : ''}`;
			const name = `<b translate="no">${esc(tag.name)}<span class="more" aria-hidden="true">›</span></b>`;
			return `<button type="button" class="fv-g${done ? ' done' : ''}" style="${c ? tint(fake) : ''}" ${act}>${plant(fake, 52, undefined, done ? '🌸' : '')}${name}<small>${esc(general ? `${_t('General')} · ${label}` : label)}</small></button>`;
		}).join('');
	}
	// Panel header: plain title at the top, breadcrumb + "See all tasks" when drilled in.
	function renderGardenHead() {
		const head = document.getElementById('fvGardenHead');
		if (!head) return;
		if (!gardenRoot) {
			head.innerHTML = '';
			return;
		}
		const path = [];
		for (let cur = gardenRoot, seen = 0; cur && TAGS_BY_ID[cur] && seen < 20; cur = TAGS_BY_ID[cur].parent_id, seen++) path.unshift(TAGS_BY_ID[cur]);
		const up = gardenOwn ? gardenRoot : path.length > 1 ? path[path.length - 2].id : '';
		const crumbs = path.map((t, i) => i === path.length - 1 && !gardenOwn
			? `<span class="cur" translate="no">${esc(t.name)}</span>`
			: `<button type="button" data-fv-garden="${t.id}" translate="no">${esc(t.name)}</button>`);
		if (gardenOwn) crumbs.push(`<span class="cur">${esc(_t('General'))}</span>`);
		head.innerHTML = `<span class="fv-crumbs">
			<button type="button" class="up" data-fv-garden="${up}" aria-label="${esc(_t('Back'))}">←</button>
			<button type="button" data-fv-garden="">${esc(_t('Your garden'))}</button>
			${crumbs.map(c => `<span class="sep">›</span>${c}`).join('')}
		</span><button type="button" class="fv-all" data-fv-tag="${gardenRoot}">${esc(_t('See all tasks'))}</button>`;
	}
	function setGardenRoot(id, own = false) {
		gardenRoot = id && TAGS_BY_ID[id] ? id : null;
		gardenOwn = !!gardenRoot && own;
		window.track?.('garden_drill', { level: gardenOwn ? 'own' : gardenRoot ? 'sub' : 'top' });
		renderGarden();
	}

	// Dashboard → All tiles keeps the area you're looking at. Back on the Dashboard,
	// that filter is dropped again; one picked elsewhere stays.
	let gardenFilter = null;
	function applyGardenFilter() {
		if (!gardenRoot || !TAGS_BY_ID[gardenRoot] || activeTagFilter === gardenRoot) return;
		gardenFilter = gardenRoot;
		window.openTagList?.(gardenRoot);
	}
	function dropGardenFilter() {
		const id = gardenFilter;
		gardenFilter = null;
		if (id && activeTagFilter === id) window.exitTagList?.();
	}

	// ---- Balance: each area's share of what you did (done check-ins) vs what you planned ----
	const BAL_KEY = 'lw_balance_days';
	let balDays = 30;
	try { const n = parseInt(localStorage.getItem(BAL_KEY), 10); if ([7, 30, 90].includes(n)) balDays = n; } catch (e) {}
	const BAL_FALLBACK = ['#a5b4fc', '#f9a8d4', '#86efac', '#fcd34d', '#93c5fd', '#c4b5fd', '#fdba74', '#5eead4'];

	// Top-level area of a tag (walk up the parents).
	function topOf(id) {
		let cur = id, seen = 0;
		while (cur && TAGS_BY_ID[cur] && TAGS_BY_ID[cur].parent_id && seen++ < 20) cur = TAGS_BY_ID[cur].parent_id;
		return TAGS_BY_ID[cur] ? cur : null;
	}
	// The areas a tile counts towards; a tile in two areas splits its credit.
	function areasOf(raw, tile) {
		const ids = (tile && tile.tags) || raw.tag_ids || [];
		const tops = [...new Set(ids.map(topOf).filter(Boolean))];
		return tops.length ? tops : ['__other__'];
	}
	// Done check-ins and planned occurrences per area for [from, to] (YYYY-MM-DD, inclusive).
	function balanceWindow(from, to) {
		const done = {}, planned = {};
		const add = (map, areas, n = 1) => areas.forEach(a => { map[a] = (map[a] || 0) + n / areas.length; });
		const days = [];
		for (let d = parse(from); iso(d) <= to; d.setDate(d.getDate() + 1)) days.push(new Date(d));
		Object.values(rawTiles || {}).forEach(raw => {
			const tile = tiles.find(t => t.id === raw.id);
			const areas = areasOf(raw, tile);
			(raw.task_logs || []).forEach(l => {
				const day = logDay(l);
				if ((l.status === 'done' || l.status === 'completed') && day >= from && day <= to) add(done, areas);
			});
			const created = String(raw.created_at || '').slice(0, 10);
			let n = 0;
			days.forEach(d => { if ((!created || created <= iso(d)) && isTaskScheduledOnDate(raw, d)) n++; });
			if (n) add(planned, areas, n);
		});
		return { done, planned };
	}
	const pct = (map, key) => { const tot = Object.values(map).reduce((s, v) => s + v, 0); return tot ? (map[key] || 0) / tot * 100 : 0; };

	function renderBalance() {
		const box = document.getElementById('fvBalance');
		if (!box) return;
		const today = parse(todayLocal());
		const back = n => { const d = new Date(today); d.setDate(d.getDate() - n); return iso(d); };
		const cur = balanceWindow(back(balDays - 1), iso(today));
		const prev = balanceWindow(back(balDays * 2 - 1), back(balDays));
		const keys = [...new Set([...Object.keys(cur.done), ...Object.keys(cur.planned)])];
		const totalDone = Object.values(cur.done).reduce((s, v) => s + v, 0);
		const prevTotal = Object.values(prev.done).reduce((s, v) => s + v, 0);
		const chips = [7, 30, 90].map(n => `<button type="button" class="bal-chip ${n === balDays ? 'on' : ''}" data-bal-days="${n}">${esc(_t('{n} days', { n }))}</button>`).join('');
		const head = `<h3>${esc(_t('Your balance'))} <span class="bal-chips">${chips}</span></h3>
			<p class="bal-sub">${esc(_t('Share of what you did, by area'))}${totalDone ? ` · ${esc(_t('{n} check-ins', { n: Math.round(totalDone) }))}` : ''}</p>`;
		if (!totalDone) { box.innerHTML = head + `<div class="fv-empty">${esc(_t('No check-ins in this period yet.'))}</div>`; return; }
		const rows = keys.map((k, i) => ({
			k,
			name: k === '__other__' ? _t('Other') : TAGS_BY_ID[k].name,
			color: (k !== '__other__' && window.tagColor && window.tagColor(k)) || (k === '__other__' ? '#cbd5e1' : BAL_FALLBACK[i % BAL_FALLBACK.length]),
			did: pct(cur.done, k),
			plan: pct(cur.planned, k),
			was: prevTotal ? pct(prev.done, k) : null
		})).sort((a, b) => b.did - a.did || b.plan - a.plan);
		const r = v => Math.round(v);
		const bar = rows.filter(x => x.did > 0).map(x => `<span style="width:${x.did}%;background:${x.color}" title="${esc(x.name)} ${r(x.did)}%"></span>`).join('');
		const list = rows.map(x => {
			const gap = x.plan - x.did;
			const behind = x.plan >= 5 && gap >= 5;
			const trend = x.was == null ? '' : x.did - x.was >= 3 ? '<i class="up">↑</i>' : x.was - x.did >= 3 ? '<i class="down">↓</i>' : '';
			const open = x.k === '__other__' ? '' : ` data-fv-tag="${esc(x.k)}"`;
			return `<button type="button" class="bal-row ${behind ? 'behind' : ''}"${open}>
				<span class="fv-dot" style="background:${x.color}"></span>
				<span class="bal-name" translate="no">${esc(x.name)}</span>
				<span class="bal-track"><span style="width:${Math.min(100, x.did)}%;background:${x.color}"></span></span>
				<b>${r(x.did)}%${trend}</b>
				<small>${esc(_t('planned {p}%', { p: r(x.plan) }))}</small></button>`;
		}).join('');
		box.innerHTML = head + `<div class="bal-bar">${bar}</div><div class="bal-list">${list}</div>`;
	}

	function render(enter = false) {
		if (!document.getElementById('focusView')) return;
		if (busy) { pending = true; return; }
		if (selDay && selDay === todayLocal()) selDay = null;
		if (view === 'dashboard') { renderGarden(); window.renderLifeTree?.(); return; }
		renderStrip();
		renderMain(enter);
	}

	function toast(text, undo) {
		document.getElementById('fvToast')?.remove();
		clearTimeout(toastTimer);
		const t = document.createElement('div');
		t.id = 'fvToast';
		t.className = 'fixed left-1/2 -translate-x-1/2 bottom-24 sm:bottom-8 z-[9999] flex items-center gap-3 max-w-[calc(100vw-2rem)] bg-white text-slate-700 border border-slate-200 text-sm font-semibold rounded-full shadow-lg shadow-slate-900/10 pl-4 pr-2 py-2';
		t.innerHTML = `<span class="truncate">${esc(text)}</span>`;
		if (undo) {
			const b = document.createElement('button');
			b.type = 'button';
			b.className = 'shrink-0 px-3 py-1 rounded-full font-bold text-indigo-600 bg-indigo-50 hover:bg-indigo-100';
			b.textContent = _t('Undo');
			b.addEventListener('click', async () => { t.remove(); clearTimeout(toastTimer); await undo(); });
			t.appendChild(b);
		}
		document.body.appendChild(t);
		toastTimer = setTimeout(() => t.remove(), 5000);
	}

	function burst(el, n = 12, big = false) {
		if (!el || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
		const r = el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
		const set = big ? ['🌸', '✨', '🍃', '🌼', '💚', '🌿'] : ['🍃', '✨', '🌿', '🍃', '🌸'];
		for (let i = 0; i < n; i++) {
			const s = document.createElement('span');
			s.className = 'fv-leaf';
			s.textContent = set[i % set.length];
			const ang = (i / n) * Math.PI * 2 + Math.random() * .6, dist = (big ? 150 : 85) + Math.random() * 60;
			s.style.left = cx + 'px'; s.style.top = cy + 'px';
			s.style.setProperty('--dx', Math.cos(ang) * dist + 'px');
			s.style.setProperty('--dy', Math.sin(ang) * dist - 40 + 'px');
			s.style.setProperty('--rot', (Math.random() * 280 - 140) + 'deg');
			document.body.appendChild(s);
			setTimeout(() => s.remove(), 1300);
		}
	}

	const statusOf = id => (tiles.find(t => t.id === id) || {}).status || 'noaction';
	function undoTo(id, prev) {
		return async () => {
			if (prev === 'done' || prev === 'skipped') await quickLog(id, prev);
			else if (window.clearTileDay) await window.clearTileDay(id, todayLocal());
		};
	}

	// Done on the Up next card: the ring fills, the plant bounces, leaves burst, the next card slides in.
	async function completeFocus(id) {
		if (busy) return;
		const card = document.querySelector('#fvFocus .fv-focus');
		const tile = tiles.find(t => t.id === id);
		if (!card || !tile) return;
		busy = true;
		const before = tile.health, beforeLabel = tile.healthLabel, prev = statusOf(id);
		const btn = card.querySelector('[data-fv-done]');
		btn.classList.add('on');
		btn.textContent = '✓ ' + _t('Nice!');
		const started = Date.now();
		try { await quickLog(id, 'done'); } catch (e) { console.error(e); }
		const p = card.querySelector('.fv-plant');
		if (p) {
			p.querySelector('.arc').style.strokeDashoffset = p.dataset.c * (1 - tile.health / 100);
			p.classList.add('grow');
			setTimeout(() => { p.querySelector('span').textContent = healthIcon(tile); }, 250);
			burst(p);
		}
		const grew = tile.health > before && tile.healthLabel !== beforeLabel;
		toast(grew ? `${healthIcon(tile)} ${_t('{name} grew to {label}!', { name: tile.name, label: _t(tile.healthLabel) })}` : `${healthIcon(tile)} ${tile.name} · ${_t('Done')}`, undoTo(id, prev));
		window.track?.('focus_done', { grew });
		setTimeout(() => {
			card.classList.add('leave');
			setTimeout(() => {
				busy = false; pending = false;
				render(true);
				const calm = document.querySelector('#fvFocus .fv-calm .e');
				if (calm && !selDay) burst(calm, 20, true);
			}, 280);
		}, Math.max(300, 850 - (Date.now() - started)));
	}

	async function logFromQueue(id, status) {
		const prev = statusOf(id);
		const tile = tiles.find(t => t.id === id);
		if (prev === status && window.clearTileDay) await window.clearTileDay(id, todayLocal());
		else await quickLog(id, status);
		if (prev !== status) toast(`${status === 'done' ? healthIcon(tile) : '⏭️'} ${tile.name} · ${_t(status === 'done' ? 'Done' : 'Skipped')}`, undoTo(id, prev));
	}

	// ---- Basket: one-time tasks with no date, beside the Week and Month boards.
	// Drag one onto a day to plan it, or a planned one back here (caldrag.js). ----
	const BASKET_KEY = 'lw_basket_closed';
	let basketClosed = false;
	try { basketClosed = localStorage.getItem(BASKET_KEY) === '1'; } catch (e) {}
	function basketItems() {
		const listed = listTagIds();
		return tiles.filter(t => {
			const raw = rawTiles[t.id];
			return raw && !isListed(t, listed) && isOnce(t) && !raw.end_date && !isFinished(t)
				&& !(raw.task_logs || []).some(l => l.status === 'done' || l.status === 'completed');
		}).sort((a, b) => (rawTiles[b.id].pinned ? 1 : 0) - (rawTiles[a.id].pinned ? 1 : 0)
			|| String(rawTiles[b.id].created_at || '').localeCompare(String(rawTiles[a.id].created_at || '')));
	}
	// Only the list is redrawn, so text being typed in the add field survives a refresh.
	function renderBasket() {
		const box = document.getElementById('basket');
		if (!box) return;
		const list = basketItems();
		box.classList.toggle('closed', basketClosed);
		const head = document.getElementById('bkHead');
		head.setAttribute('aria-expanded', String(!basketClosed));
		head.innerHTML = `<span>🧺 ${esc(_t('Basket'))}</span><i>${list.length}</i><em aria-hidden="true">▾</em>`;
		document.getElementById('bkHint').textContent = list.length ? _t('Drag a task onto a day to plan it, or back here to remove its date.') : _t('No tasks waiting for a date. Add one, or drag a planned task here.');
		const input = document.getElementById('bkInput');
		input.placeholder = _t('Add a task without a date');
		input.setAttribute('aria-label', input.placeholder);
		document.getElementById('bkAdd').setAttribute('aria-label', input.placeholder);
		document.getElementById('bkList').innerHTML = list.map(t => `<div class="wk-chip open" style="${tint(t)}" data-fv-open="${t.id}" title="${esc(t.name)}"><button type="button" class="wk-k" data-wk-tick="${t.id}" aria-label="${esc(_t('Done'))}"></button><span class="wk-nm" translate="no">${esc(t.name)}</span></div>`).join('');
		renderLists();
	}

	// ---- Lists: idea lists under the basket (places, restaurants, cooking,
	// reading). A list is a tag with one of the names below; its tiles (and those
	// of its sub-tags) show in their own section and stay out of the basket and the
	// garden. Dragging one onto a day makes a new dated tile and leaves the list as
	// it is (caldrag.js). ----
	const LISTS = [
		{ key: 'places', icon: '📍', names: ['places', 'place', 'yerler', 'mekanlar'] },
		{ key: 'restaurants', icon: '🍽️', names: ['restaurants', 'restaurant', 'restoranlar', 'restoran'] },
		{ key: 'cooking', icon: '🍳', names: ['cooking', 'recipes', 'yemek', 'tarifler'] },
		{ key: 'reading', icon: '📚', names: ['reading', 'books', 'okuma', 'kitaplar'] }
	];
	const LISTS_KEY = 'lw_lists_closed';
	let listsClosed = [];
	try { listsClosed = JSON.parse(localStorage.getItem(LISTS_KEY) || '[]'); } catch (e) {}
	if (!Array.isArray(listsClosed)) listsClosed = [];
	// The lists the user has a tag for, each with its tag and the ids of its subtree.
	function listDefs() {
		const all = TAGS || [];
		const norm = s => String(s || '').trim().toLocaleLowerCase('tr');
		return LISTS.map(def => {
			const tag = all.find(t => !t.parent_id && def.names.includes(norm(t.name))) || all.find(t => def.names.includes(norm(t.name)));
			if (!tag) return null;
			const ids = new Set([tag.id]);
			for (let grew = true; grew;) {
				grew = false;
				for (const t of all) if (t.parent_id && ids.has(t.parent_id) && !ids.has(t.id)) { ids.add(t.id); grew = true; }
			}
			return { ...def, tag, ids };
		}).filter(Boolean);
	}
	function listTagIds() {
		const out = new Set();
		listDefs().forEach(d => d.ids.forEach(id => out.add(id)));
		return out;
	}
	const isListed = (t, ids) => ids.size > 0 && (t.tags || []).some(id => ids.has(id));
	window.listTagIds = listTagIds;
	function renderLists() {
		const box = document.getElementById('calLists');
		if (!box) return;
		const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base', numeric: true });
		box.innerHTML = listDefs().map(d => {
			const list = tiles.filter(t => isListed(t, d.ids) && !isFinished(t)).sort(byName);
			const closed = listsClosed.includes(d.key);
			const hint = list.length ? _t('Drag one onto a day to plan it. The list stays as it is.') : _t('Nothing here yet. Tap + to add one.');
			return `<aside class="cl-box${closed ? ' closed' : ''}" data-list="${d.key}">
				<div class="cl-top"><button type="button" class="cl-head" data-list-toggle="${d.key}" aria-expanded="${!closed}"><span>${d.icon} <span translate="no">${esc(d.tag.name)}</span></span><i>${list.length}</i><em aria-hidden="true">▾</em></button><button type="button" class="cl-add" data-list-add="${d.key}" aria-label="${esc(_t('Add to {list}', { list: d.tag.name }))}">+</button></div>
				<div class="cl-body"><p class="cl-hint">${esc(hint)}</p>
				<div class="cl-list">${list.map(t => { const note = (rawTiles[t.id] || {}).notes || ''; return `<div class="wk-chip open" style="${tint(t)}" data-list-item="${t.id}" title="${esc(note ? `${t.name}\n${note}` : t.name)}"><span class="wk-nm" translate="no">${d.icon} ${esc(t.name)}</span></div>`; }).join('')}</div></div>
			</aside>`;
		}).join('');
	}

	// A list item has only a name and a description, so it gets its own small
	// window instead of the full tile popup. id null = a new item for listKey.
	let itemModal = null;
	function openListItem(listKey, id) {
		const d = listDefs().find(x => x.key === listKey) || (id && listDefs().find(x => isListed(tiles.find(t => t.id === id) || {}, x.ids)));
		if (!d) return;
		const raw = id ? rawTiles[id] : null;
		if (id && !raw) return;
		if (!itemModal) {
			itemModal = document.createElement('div');
			itemModal.id = 'listItemOverlay';
			itemModal.innerHTML = `<div class="li-card" role="dialog" aria-modal="true" aria-labelledby="liTitle">
				<h3 id="liTitle"></h3>
				<label class="li-lbl" for="liName"></label>
				<input id="liName" type="text" maxlength="200" autocomplete="off">
				<label class="li-lbl" for="liNotes"></label>
				<textarea id="liNotes" rows="4" maxlength="4000"></textarea>
				<p id="liError" class="li-err" hidden></p>
				<div class="li-btns"><button type="button" id="liDelete" class="li-del"></button><span></span><button type="button" id="liCancel" class="li-sec"></button><button type="button" id="liSave" class="li-pri"></button></div>
			</div>`;
			document.body.appendChild(itemModal);
			itemModal.addEventListener('click', e => { if (e.target === itemModal) closeListItem(); });
			itemModal.querySelector('#liCancel').addEventListener('click', closeListItem);
			itemModal.querySelector('#liSave').addEventListener('click', saveListItem);
			itemModal.querySelector('#liDelete').addEventListener('click', deleteListItem);
			itemModal.querySelector('#liName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveListItem(); } });
			itemModal.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closeListItem(); } });
		}
		itemModal.dataset.list = d.key;
		itemModal.dataset.id = id || '';
		const $m = s => itemModal.querySelector(s);
		$m('#liTitle').innerHTML = `${d.icon} <span translate="no">${esc(d.tag.name)}</span> · ${esc(id ? _t('Edit item') : _t('New item'))}`;
		$m('label[for="liName"]').textContent = _t('Name');
		$m('label[for="liNotes"]').textContent = _t('Description');
		$m('#liNotes').placeholder = _t('Optional: address, link, a note…');
		$m('#liCancel').textContent = _t('Cancel');
		$m('#liSave').textContent = _t('Save');
		$m('#liDelete').textContent = _t('Delete');
		$m('#liDelete').hidden = !id;
		$m('#liName').value = raw ? raw.name || '' : '';
		$m('#liNotes').value = raw ? raw.notes || '' : '';
		$m('#liError').hidden = true;
		$m('#liSave').disabled = false;
		itemModal.classList.add('open');
		$m('#liName').focus();
	}
	function closeListItem() { itemModal?.classList.remove('open'); }
	function listItemError() {
		const el = itemModal.querySelector('#liError');
		el.textContent = _t("That didn't save. Please try again.");
		el.hidden = false;
	}
	async function saveListItem() {
		const $m = s => itemModal.querySelector(s);
		const name = $m('#liName').value.trim();
		const notes = $m('#liNotes').value.trim() || null;
		if (!name) { $m('#liName').focus(); return; }
		const save = $m('#liSave');
		if (save.disabled) return;
		save.disabled = true;
		const id = itemModal.dataset.id;
		try {
			if (id) {
				const raw = rawTiles[id];
				const patch = {};
				if (name !== raw.name) patch.name = name;
				if (notes !== (raw.notes || null)) patch.notes = notes;
				if (Object.keys(patch).length) {
					const { error } = await supa.from('tasks').update(patch).eq('id', id);
					if (error) throw error;
					Object.assign(raw, patch);
					const tile = tiles.find(t => t.id === id);
					if (tile && patch.name) tile.name = name;
				}
			} else {
				const d = listDefs().find(x => x.key === itemModal.dataset.list);
				if (!d) throw new Error('list tag missing');
				const created = await createTileByName(name, 'once', { tagIds: [d.tag.id], endDate: null, open: false });
				if (!created) throw new Error('create failed');
				if (notes) {
					const { error } = await supa.from('tasks').update({ notes }).eq('id', created.id);
					if (!error) created.notes = notes;
				}
				window.track?.('list_item_added', { list: d.key });
			}
		} catch (e) {
			console.error('List item save error:', e);
			listItemError();
			save.disabled = false;
			return;
		}
		closeListItem();
		if (typeof applyFilters === 'function') applyFilters();
		renderLists();
	}
	async function deleteListItem() {
		const id = itemModal.dataset.id;
		if (!id || !confirm(_t('Delete this item from the list?'))) return;
		await supa.from('task_logs').delete().eq('task_id', id);
		await supa.from('task_frequency_days').delete().eq('task_id', id);
		const { error } = await supa.from('tasks').delete().eq('id', id);
		if (error) { listItemError(); return; }
		delete rawTiles[id];
		const i = tiles.findIndex(t => t.id === id);
		if (i >= 0) tiles.splice(i, 1);
		closeListItem();
		if (typeof applyFilters === 'function') applyFilters();
		if (typeof scheduleReminders === 'function') scheduleReminders();
		renderLists();
	}
	async function addToBasket() {
		const input = document.getElementById('bkInput');
		const name = input.value.trim();
		if (!name || input.disabled) return;
		input.disabled = true;
		let created = null;
		try { created = await createTileByName(name, 'once', { endDate: null, open: false }); } catch (e) { console.error('Basket add error:', e); }
		input.disabled = false;
		if (created) { input.value = ''; renderBasket(); }
		else toast(_t("That didn't save. Please try again."));
		input.focus();
	}

	// ---- Week board: Mon–Sun columns (a vertical day list on phones) ----
	function weekSection(off) {   // 0 = this week, -1 = last week, …
		const today = new Date(); today.setHours(0, 0, 0, 0);
		const todayStr = iso(today);
		const mon = new Date(today); mon.setDate(today.getDate() - (today.getDay() + 6) % 7 + off * 7);
		const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
		const fmt = d => d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
		let total = 0, handled = 0;
		const cols = [], seen = new Map();
		for (let i = 0; i < 7; i++) {
			const d = new Date(mon); d.setDate(mon.getDate() + i);
			const day = iso(d);
			const isToday = day === todayStr, future = day > todayStr;
			const daySum = getTodaySummary(isToday ? undefined : day);
			[...daySum.done, ...daySum.skipped, ...daySum.remaining].forEach(t => seen.set(t.id, t));
			const { done, skipped, remaining } = byKind(daySum);
			if (!future) { total += done.length + skipped.length + remaining.length; handled += done.length + skipped.length; }
			const chip = (t, state) => {
				const mark = state === 'done' ? '✓' : state === 'skipped' ? '–' : '';
				const tick = isToday ? `<button type="button" class="wk-k" data-wk-tick="${t.id}" aria-label="${esc(_t('Done'))}">${mark}</button>` : `<span class="wk-k">${mark}</span>`;
				const skip = isToday && state === 'open' ? `<button type="button" class="wk-sk" data-wk-skip="${t.id}" title="${esc(_t('Skip'))}" aria-label="${esc(_t('Skip'))}">⏭</button>` : '';
				return `<div class="wk-chip ${state}" style="${tint(t)}" data-fv-open="${t.id}" title="${esc(t.name)}">${tick}<span class="wk-nm" translate="no">${esc(t.name)}</span>${skip}</div>`;
			};
			// Open tasks grouped by time of day; a label appears only when the day
			// has a timed task, so days of plain "any time" tasks look as before.
			const openState = future || isToday ? 'open' : 'missed';
			const grouped = remaining.some(t => slotOf(t));
			const label = (icon, text) => `<div class="wk-slot">${icon} ${esc(text)}</div>`;
			const items = [...SLOTS, ''].flatMap(s => {
				const group = remaining.filter(t => slotOf(t) === s);
				if (!group.length) return [];
				return [grouped ? label(SLOT_ICON[s] || '🕒', _t(SLOT_LABEL[s])) : '', ...group.map(t => chip(t, openState))];
			});
			const closed = done.map(t => chip(t, 'done')).concat(skipped.map(t => chip(t, 'skipped')));
			if (closed.length) items.push(grouped ? label('✓', _t('Done')) : '', ...closed);
			cols.push(`<div class="wk-col ${isToday ? 'now' : ''} ${day < todayStr ? 'past' : ''}" data-drop-day="${day}">
				<h4 data-day-open="${day}"><span>${esc(d.toLocaleDateString(undefined, { weekday: 'short' }))}</span><b>${d.getDate()}</b></h4>
				<div class="wk-items">${items.join('') || `<div class="wk-free">${esc(_t('Free day'))} ☁️</div>`}</div></div>`);
		}
		const range = `${fmt(mon)} – ${fmt(sun)}`;
		return {
			title: off === 0 ? _t('This week') : off === -1 ? _t('Last week') : off === 1 ? _t('Next week') : range,
			name: range, total, handled, seen: [...seen.values()],
			html: `<div class="wk-board">${cols.join('')}</div>`
		};
	}

	// ---- Month board: a calendar grid (dots only on phones) ----
	function monthSection(off) {   // 0 = this month, -1 = last month, …
		const today = new Date(); today.setHours(0, 0, 0, 0);
		const todayStr = iso(today);
		const first = new Date(today.getFullYear(), today.getMonth() + off, 1);
		const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
		const lead = (first.getDay() + 6) % 7;   // Monday first
		const MAX = 3;
		let total = 0, handled = 0;
		const cells = [], seen = new Map(), seenKind = new Map();
		for (let i = 0; i < lead; i++) cells.push('<div class="mo-cell blank"></div>');
		for (let n = 1; n <= days; n++) {
			const d = new Date(first.getFullYear(), first.getMonth(), n);
			const day = iso(d);
			const isToday = day === todayStr, future = day > todayStr;
			const daySum = getTodaySummary(isToday ? undefined : day);
			[...daySum.done, ...daySum.skipped, ...daySum.remaining].forEach(t => seen.set(t.id, t));
			const k = byKind(daySum);
			[...k.done, ...k.skipped, ...k.remaining].forEach(t => seenKind.set(t.id, t));
			const inTod = t => !monthTod || slotOf(t) === monthTod;
			const done = k.done.filter(inTod), skipped = k.skipped.filter(inTod), remaining = k.remaining.filter(inTod);
			if (!future) { total += done.length + skipped.length + remaining.length; handled += done.length + skipped.length; }
			const slot = t => SLOT_ORDER[slotOf(t)] ?? 9;
			const open = future || isToday ? 'open' : 'missed';
			const list = remaining.sort((a, b) => slot(a) - slot(b)).map(t => [t, open])
				.concat(done.map(t => [t, 'done']), skipped.map(t => [t, 'skipped']));
			const mark = st => st === 'done' ? '✓' : st === 'skipped' ? '–' : '';
			const chips = list.slice(0, MAX).map(([t, st]) => `<div class="mo-chip ${st}" style="${tint(t)}" data-fv-open="${t.id}" title="${esc(t.name)}"><span class="wk-k">${mark(st)}</span><span class="wk-nm" translate="no">${esc(t.name)}</span></div>`).join('');
			const more = list.length > MAX ? `<div class="mo-more">${esc(_t('+{n} more', { n: list.length - MAX }))}</div>` : '';
			const dots = list.length ? `<div class="mo-dots">${list.slice(0, 6).map(([t, st]) => `<i class="${st}" style="${tint(t)}"></i>`).join('')}</div>` : '';
			const cnt = list.length ? `<small>${done.length + skipped.length}/${list.length}</small>` : '';
			cells.push(`<div class="mo-cell ${isToday ? 'now' : ''} ${day < todayStr ? 'past' : ''}" data-day-open="${day}" data-drop-day="${day}"><h4><span>${n}</span>${cnt}</h4>${chips}${more}${dots}</div>`);
		}
		const name = first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
		return {
			title: off === 0 ? _t('This month') : name,
			name, total, handled, seen: [...seen.values()], seenKind: [...seenKind.values()],
			html: `<div class="mo-board">${cells.join('')}</div>`
		};
	}
	function dowRow() {
		const days = Array.from({ length: 7 }, (_, i) => `<div class="mo-dow">${esc(new Date(2024, 0, 1 + i).toLocaleDateString(undefined, { weekday: 'short' }))}</div>`);   // 1 Jan 2024 is a Monday
		return `<div class="mo-board cal-dows">${days.join('')}</div>`;
	}

	// ---- Endless scrolling, shared by Week and Month. The weeks/months are stacked
	// in a scrolling pane; more are added near either end and far ones are dropped.
	// The heading, its counts and the filters follow the period at the top. ----
	const CAL_AHEAD = 600;    // px kept ready above and below the visible part
	const CAL_DROP = 2500;    // px away from the visible part where a period is dropped
	// off: period at the top · delta: scroll position within it (null = its start)
	const cals = {
		week: { boxId: 'weekView', section: weekSection, off: 0, delta: null, prev: 'Previous week', now: 'This week', next: 'Next week' },
		month: { boxId: 'monthView', section: monthSection, off: 0, delta: null, prev: 'Previous month', now: 'This month', next: 'Next month' }
	};
	const renderWeek = () => renderCal(cals.week);
	const renderMonth = () => renderCal(cals.month);
	const doneOf = i => i.total ? _t('{n} of {total} done', { n: i.handled, total: i.total }) : '';

	function calSection(c, off) {
		const el = document.createElement('div');
		el.className = 'cal-sec';
		el.calOff = off;
		el.calInfo = c.section(off);
		const i = el.calInfo, sub = [i.title === i.name ? '' : i.name, doneOf(i)].filter(Boolean).join(' · ');
		el.innerHTML = `<h2>${esc(i.title)}${sub ? `<small>${esc(sub)}</small>` : ''}</h2>${i.html}`;
		return el;
	}
	function renderCalTop(c) {
		const i = c.list.children.length && [...c.list.children].find(el => el.calOff === c.off)?.calInfo;
		if (!i) return;
		const month = c === cals.month, kindsId = month ? 'moKinds' : 'wkKinds';
		const once = i.seen.filter(isOnce).length;
		// Once shown, the switches stay, so the pane doesn't jump while scrolling.
		c.keepKinds = c.keepKinds || (once > 0 && once < i.seen.length);
		const kinds = `<div class="fv-kinds" id="${kindsId}" role="group" aria-label="${esc(_t('View'))}"></div>`;
		c.top.innerHTML = `
			<div class="wk-head">
				<div><h1>${esc(i.title)}</h1><p>${esc([i.name, doneOf(i)].filter(Boolean).join(' · '))}</p></div>
				<div class="wk-nav">
					<button type="button" data-cal-shift="-1" aria-label="${esc(_t(c.prev))}">‹</button>
					${c.off ? `<button type="button" data-cal-shift="0" class="txt">${esc(_t(c.now))}</button>` : ''}
					<button type="button" data-cal-shift="1" aria-label="${esc(_t(c.next))}">›</button>
				</div>
			</div>
			${month ? `<div class="mo-filters">${kinds}${todSwitch(i.seenKind)}</div>` : kinds}
			<div class="wk-legend"><span><i class="d"></i>${esc(_t('Done'))}</span><span><i class="s"></i>${esc(_t('Skipped'))}</span><span><i class="m"></i>${esc(_t('Missed'))}</span><span><i></i>${esc(_t('Planned'))}</span></div>`;
		renderKinds(i.seen, kindsId, c.keepKinds);
	}
	// The pane fills the screen below the heading, so the page itself stays still.
	function sizeCal(c) {
		const top = c.pane.getBoundingClientRect().top + window.scrollY;
		const bottom = parseFloat(getComputedStyle(document.querySelector('main')).paddingBottom) || 0;
		const h = Math.max(window.innerHeight - top - bottom, Math.min(320, window.innerHeight * 0.6));
		c.pane.style.height = Math.floor(h) + 'px';
	}
	// Add periods until both sides are covered, drop far ones, and keep `anchor`
	// where it is on screen (delta = scroll position relative to it).
	function fillCal(c, anchor, delta) {
		const { pane, list } = c;
		if (!pane.clientHeight) return;
		const pos = () => anchor.offsetTop + delta;
		for (let n = 0; n < 30 && pane.scrollHeight - pos() - pane.clientHeight < CAL_AHEAD; n++) list.append(calSection(c, list.lastElementChild.calOff + 1));
		for (let n = 0; n < 30 && pos() < CAL_AHEAD; n++) list.prepend(calSection(c, list.firstElementChild.calOff - 1));
		if (!document.body.classList.contains('cal-dragging')) {   // a dragged chip must stay in the page
			const first = () => list.firstElementChild, last = () => list.lastElementChild;
			while (first() !== anchor && first().offsetTop + first().offsetHeight < pos() - CAL_DROP) first().remove();
			while (last() !== anchor && last().offsetTop > pos() + pane.clientHeight + CAL_DROP) last().remove();
		}
		if (Math.abs(pane.scrollTop - pos()) >= 1) pane.scrollTop = pos();
	}
	const calStart = (c, el) => el.lastElementChild.offsetTop - el.offsetTop - (c.dows ? c.dows.offsetHeight : 0) - 6;
	function onCalScroll(c) {
		const { pane, list } = c;
		if (!pane.clientHeight || !list.children.length) return;   // hidden: keep the last position
		const line = pane.scrollTop + Math.min(140, pane.clientHeight * 0.4);
		const el = [...list.children].reverse().find(x => x.offsetTop <= line) || list.firstElementChild;
		const moved = el.calOff !== c.off;
		c.off = el.calOff;
		c.delta = pane.scrollTop - el.offsetTop;
		fillCal(c, el, c.delta);
		if (moved) renderCalTop(c);
	}
	function renderCal(c) {
		const box = document.getElementById(c.boxId);
		if (!box) return;
		renderBasket();
		if (!c.pane) {
			box.innerHTML = '<div class="cal-top"></div><div class="cal-pane" tabindex="0" role="region"><div class="cal-list"></div></div>';
			c.top = box.firstElementChild; c.pane = box.lastElementChild; c.list = c.pane.firstElementChild;
			c.pane.addEventListener('scroll', () => onCalScroll(c), { passive: true });
			// Phones with the basket open: the pane starts low, so bring all of it into view after a swipe.
			c.pane.addEventListener('touchend', () => {
				if (document.body.classList.contains('cal-dragging')) return;
				const below = c.pane.getBoundingClientRect().bottom - (window.innerHeight - parseFloat(getComputedStyle(document.querySelector('main')).paddingBottom));
				if (below > 4 && Math.abs(c.pane.scrollTop - c.touchTop) > 8) window.scrollBy({ top: below, behavior: 'smooth' });
			}, { passive: true });
			c.pane.addEventListener('touchstart', () => { c.touchTop = c.pane.scrollTop; }, { passive: true });
			// Resized window, opened basket or wrapped filters: fit again, keep the place.
			const refit = new ResizeObserver(() => { if (c.pane.offsetParent) sizeCal(c); });
			[c.top, document.getElementById('calSide'), document.documentElement].forEach(el => refit.observe(el));
			window.addEventListener('resize', () => { if (c.pane.offsetParent) renderCal(c); });
		}
		c.pane.setAttribute('aria-label', _t(c === cals.month ? 'Month' : 'Week'));
		if (c === cals.month) { c.dows?.remove(); c.pane.insertAdjacentHTML('afterbegin', dowRow()); c.dows = c.pane.firstElementChild; }
		const cur = calSection(c, c.off);
		c.list.replaceChildren(cur);
		renderCalTop(c);
		if (!c.pane.offsetParent) return;
		sizeCal(c);
		fillCal(c, cur, c.delta ?? calStart(c, cur));
	}
	function shiftCal(c, by) {
		c.off = by === '0' ? 0 : c.off + Number(by);
		c.delta = null;
		renderCal(c);
	}

	// All · Morning · Afternoon · Evening · Night switch for Month. Shown only when
	// some tile this month has a time of day (or a filter is on, so it can be turned off).
	const todShown = new Set();   // once shown a time stays, so the pane doesn't jump while scrolling
	function todSwitch(list) {
		const n = s => list.filter(t => slotOf(t) === s).length;
		const used = SLOTS.filter(s => n(s) || s === monthTod || todShown.has(s));
		used.forEach(s => todShown.add(s));
		if (!used.length) return '';
		const b = (s, label) => `<button type="button" class="${monthTod === s ? 'on' : ''}" data-mo-tod="${s}" aria-pressed="${monthTod === s}">${esc(label)}${s ? `<i>${n(s)}</i>` : ''}</button>`;
		return `<div class="fv-kinds" role="group" aria-label="${esc(_t('View'))}">${b('', _t('All'))}${used.map(s => b(s, `${SLOT_ICON[s]} ${_t(SLOT_LABEL[s])}`)).join('')}</div>`;
	}

	function setView(v) {
		view = ['tiles', 'week', 'month', 'dashboard'].includes(v) ? v : 'today';
		try { localStorage.setItem(VIEW_KEY, view); } catch (e) {}
		const fv = document.getElementById('focusView');
		const wk = document.getElementById('weekView');
		const mo = document.getElementById('monthView');
		const db = document.getElementById('dashView');
		const gallery = document.getElementById('gallery');
		if (!fv || !gallery) return;
		fv.classList.toggle('hidden', view !== 'today');
		document.getElementById('calWrap').classList.toggle('hidden', view !== 'week' && view !== 'month');
		wk.classList.toggle('hidden', view !== 'week');
		mo.classList.toggle('hidden', view !== 'month');
		db.classList.toggle('hidden', view !== 'dashboard');
		gallery.closest('section').classList.toggle('hidden', view !== 'tiles');
		document.querySelectorAll('#viewTabs [data-view]').forEach(b => b.classList.toggle('on', b.dataset.view === view));
		if (view === 'dashboard') dropGardenFilter();
		renderGreeting();
		if (view === 'today' || view === 'dashboard') render();
		if (view === 'week') renderWeek();
		if (view === 'month') renderMonth();
		if (view === 'tiles' && typeof applyFilters === 'function') applyFilters();
	}

	// Wide screens: greeting in the middle of the top bar, and the kind switch takes
	// its place beside the progress bar. Narrower: both stay above the list.
	const wideBar = window.matchMedia('(min-width:1100px)');
	function placeGreeting() {
		const greet = document.getElementById('fvGreet'), hello = document.getElementById('fvHello');
		const kinds = document.getElementById('fvKinds'), nav = document.getElementById('navMenu');
		if (wideBar.matches && nav) { nav.before(greet); hello.prepend(kinds); }
		else { hello.prepend(greet); hello.after(kinds); }
	}

	function mount() {
		const gallerySection = document.getElementById('gallery')?.closest('section');
		if (!gallerySection || document.getElementById('focusView')) return;
		const style = document.createElement('style');
		style.textContent = css;
		document.head.appendChild(style);
		gallerySection.insertAdjacentHTML('afterbegin', `<div class="fv-kinds" id="tlKinds" role="group" aria-label="${esc(_t('View'))}" style="display:none"></div>`);
		document.getElementById('tlKinds').addEventListener('click', e => { const b = e.target.closest('[data-fv-kind]'); if (b) setKind(b.dataset.fvKind); });
		document.getElementById('subBar').insertAdjacentHTML('beforeend', `
			<nav id="viewTabs" aria-label="${esc(_t('View'))}">
				<button type="button" data-view="dashboard">📊 <span>${esc(_t('Dashboard'))}</span></button>
				<button type="button" data-view="today">☀️ <span>${esc(_t('Today'))}</span></button>
				<button type="button" data-view="week">🗓️ <span>${esc(_t('Week'))}</span></button>
				<button type="button" data-view="month">📆 <span>${esc(_t('Month'))}</span></button>
				<button type="button" data-view="tiles">🪴 <span>${esc(_t('All tiles'))}</span></button>
			</nav>`);
		gallerySection.insertAdjacentHTML('beforebegin', `
			<div id="calWrap" class="flex-1 hidden">
				<div class="min-w-0"><section id="weekView" class="hidden"></section><section id="monthView" class="hidden"></section></div>
				<div id="calSide">
					<aside id="basket" data-drop-day="">
						<button type="button" id="bkHead" aria-controls="bkBody"></button>
						<div id="bkBody">
							<form id="bkForm"><input id="bkInput" type="text" maxlength="200" autocomplete="off"><button type="submit" id="bkAdd">+</button></form>
							<p id="bkHint"></p>
							<div id="bkList"></div>
						</div>
					</aside>
					<div id="calLists"></div>
				</div>
			</div>
			<section id="dashView" class="flex-1 hidden">
				<div class="fv-card fv-panel hidden" id="ltPanel"></div><!-- life tree: parked for now, remove "hidden" to bring it back -->

				<div class="fv-panel" id="fvGardenPanel">
					<h3 id="fvGardenHead"></h3>
					<div class="fv-garden" id="fvGarden"></div>
				</div>
			</section>
			<section id="focusView" class="flex-1 hidden">
				<div class="fv-strip" id="fvStrip"></div>
				<div class="fv-grid">
					<div>
						<div class="fv-hello" id="fvHello"><div class="fv-greet" id="fvGreet"><h1 id="fvHi"></h1><p id="fvSub"></p></div>
							<div class="fv-bar"><div class="t"><div class="f" id="fvFill"></div></div><small id="fvBarTxt"></small></div></div>
						<div class="fv-kinds" id="fvKinds" role="group" aria-label="${esc(_t('View'))}"></div>
						<div id="fvFocus"></div>
						<div class="fv-qhead" id="fvQHead"><h3 id="fvQTitle"></h3><small id="fvQCount"></small></div>
						<div id="fvQueue"></div>
					</div>
				</div>
			</section>`);

		document.getElementById('viewTabs').addEventListener('click', e => {
			const b = e.target.closest('[data-view]');
			if (b) { if (b.dataset.view === 'tiles' && view === 'dashboard') applyGardenFilter(); setView(b.dataset.view); window.track?.('view_switched', { view: b.dataset.view }); }
		});
		document.getElementById('focusView').addEventListener('click', e => {
			const el = e.target.closest('[data-fv-kind],[data-fv-done],[data-fv-skip],[data-fv-tick],[data-fv-open],[data-day],[data-fv-tag],[data-fv-add]');
			if (!el) return;
			const d = el.dataset;
			if (d.fvKind) setKind(d.fvKind);
			else if (d.fvDone) completeFocus(d.fvDone);
			else if (d.fvSkip) { e.stopPropagation(); logFromQueue(d.fvSkip, 'skipped'); }
			else if (d.fvTick) { e.stopPropagation(); logFromQueue(d.fvTick, statusOf(d.fvTick) === 'skipped' ? 'skipped' : 'done'); }
			else if (d.fvOpen) openTilePopup(d.fvOpen);
			else if (d.day) { selDay = d.day === todayLocal() ? null : d.day; render(true); }
			else if (d.fvTag) { if (window.openTagList) window.openTagList(d.fvTag); }
			else if (d.fvAdd !== undefined) addNewTile();
		});
		document.getElementById('dashView').addEventListener('click', e => {
			const chip = e.target.closest('[data-bal-days]');
			if (chip) {
				balDays = Number(chip.dataset.balDays);
				try { localStorage.setItem(BAL_KEY, String(balDays)); } catch (err) {}
				renderBalance();
				window.track?.('balance_period', { days: balDays });
				return;
			}
			const drill = e.target.closest('[data-fv-garden]');
			if (drill) { setGardenRoot(drill.dataset.fvGarden || null, drill.dataset.fvOwn !== undefined); return; }
			const tile = e.target.closest('[data-fv-open]');
			if (tile) { openTilePopup(tile.dataset.fvOpen); return; }
			const el = e.target.closest('[data-fv-tag]');
			if (el && window.openTagList) {   // an area's tasks live in All tiles, filtered to that area
				gardenFilter = el.dataset.fvTag;
				window.openTagList(gardenFilter);
				setView('tiles');
				window.scrollTo(0, 0);
			}
		});
		document.getElementById('weekView').addEventListener('click', async e => {
			const el = e.target.closest('[data-fv-kind],[data-wk-tick],[data-wk-skip],[data-cal-shift],[data-fv-open],[data-day-open]');
			if (!el) return;
			const d = el.dataset;
			if (d.fvKind) setKind(d.fvKind);
			else if (d.wkTick) { e.stopPropagation(); await logFromQueue(d.wkTick, statusOf(d.wkTick) === 'skipped' ? 'skipped' : 'done'); }
			else if (d.wkSkip) { e.stopPropagation(); await logFromQueue(d.wkSkip, 'skipped'); }
			else if (d.calShift !== undefined) shiftCal(cals.week, d.calShift);
			else if (d.fvOpen) openTilePopup(d.fvOpen);
			else if (d.dayOpen) { selDay = d.dayOpen === todayLocal() ? null : d.dayOpen; setView('today'); }   // a day heading opens it in Today
		});
		document.getElementById('bkForm').addEventListener('submit', e => { e.preventDefault(); addToBasket(); });
		document.getElementById('basket').addEventListener('click', async e => {
			if (e.target.closest('#bkHead')) {
				basketClosed = !basketClosed;
				try { localStorage.setItem(BASKET_KEY, basketClosed ? '1' : '0'); } catch (err) {}
				renderBasket();
				return;
			}
			const el = e.target.closest('[data-wk-tick],[data-fv-open]');
			if (!el) return;
			if (el.dataset.wkTick) await logFromQueue(el.dataset.wkTick, 'done');
			else openTilePopup(el.dataset.fvOpen);
		});
		document.getElementById('calLists').addEventListener('click', e => {
			const toggle = e.target.closest('[data-list-toggle]');
			if (toggle) {
				const key = toggle.dataset.listToggle;
				listsClosed = listsClosed.includes(key) ? listsClosed.filter(k => k !== key) : [...listsClosed, key];
				try { localStorage.setItem(LISTS_KEY, JSON.stringify(listsClosed)); } catch (err) {}
				renderLists();
				return;
			}
			const add = e.target.closest('[data-list-add]');
			if (add) { openListItem(add.dataset.listAdd, null); return; }
			const el = e.target.closest('[data-list-item]');
			if (el) openListItem(el.closest('[data-list]')?.dataset.list, el.dataset.listItem);
		});
		document.getElementById('monthView').addEventListener('click', e => {
			const el = e.target.closest('[data-fv-kind],[data-mo-tod],[data-cal-shift],[data-fv-open],[data-day-open]');
			if (!el || el.classList.contains('blank')) return;
			const d = el.dataset;
			if (d.fvKind) setKind(d.fvKind);
			else if (d.moTod !== undefined) {
				monthTod = SLOTS.includes(d.moTod) ? d.moTod : '';
				try { localStorage.setItem(TOD_KEY, monthTod); } catch (err) {}
				window.track?.('month_tod', { tod: monthTod || 'all' });
				renderMonth();
			}
			else if (d.calShift !== undefined) shiftCal(cals.month, d.calShift);
			else if (d.fvOpen) openTilePopup(d.fvOpen);
			else if (d.dayOpen) { selDay = d.dayOpen === todayLocal() ? null : d.dayOpen; setView('today'); }   // a day opens it in Today
		});
		// Searching only filters the tile grid, so typing switches to it.
		document.getElementById('searchBox')?.addEventListener('input', e => { if (e.target.value.trim() && view !== 'tiles') setView('tiles'); });
		window.addEventListener('i18n-change', () => {
			document.querySelector('#viewTabs [data-view="dashboard"] span').textContent = _t('Dashboard');
			document.querySelector('#viewTabs [data-view="today"] span').textContent = _t('Today');
			document.querySelector('#viewTabs [data-view="week"] span').textContent = _t('Week');
			document.querySelector('#viewTabs [data-view="month"] span').textContent = _t('Month');
			document.querySelector('#viewTabs [data-view="tiles"] span').textContent = _t('All tiles');
			window.refreshFocusView();
		});
		placeGreeting();
		wideBar.addEventListener('change', placeGreeting);
		setView(view);
	}

	window.refreshFocusView = () => { renderGreeting(); if (view === 'today' || view === 'dashboard') render(); else if (view === 'week') renderWeek(); else if (view === 'month') renderMonth(); };
	// The area on screen, used to tag a new tile: the garden's, or All tiles' tag filter.
	window.lwCurrentArea = () => {
		const id = view === 'dashboard' ? gardenRoot : view === 'tiles' ? activeTagFilter : null;
		return id && TAGS_BY_ID[id] ? id : null;
	};
	window.setLwView = v => { if (v === 'today') selDay = null; setView(v); };
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();

// Drag a one-time task to another day on the Week and Month boards; this
// changes its date (end_date). The basket (focus.js) is a drop place too: its
// data-drop-day is empty, meaning "no date". Routines follow their schedule, so they
// can't be moved one day at a time. Mouse: drag after a few pixels.
// Touch: hold ~0.45s, then drag. An item of a list under the basket (places, reading…) is
// not moved: dropping it makes a new one-time tile for that day (or the basket)
// and the item stays in its list. Uses app.js globals: rawTiles, tiles, supa, _t,
// applyFilters, scheduleReminders, createTileByName.
(function () {
	const HOLD_MS = 450;
	const MOVE_SLOP = 8;
	const CHIP = '#weekView .wk-chip[data-fv-open], #monthView .mo-chip[data-fv-open], #basket .wk-chip[data-fv-open], #calLists .wk-chip[data-list-item]';
	let pending = null; // { chip, x, y, timer, touch }
	let drag = null;    // { chip, id, fromDay, ghost, offX, offY, target } (day null = no date; target undefined = nowhere)
	let swallowClick = false;
	let toastTimer = null;

	const todayStr = () => (typeof todayLocal === 'function' ? todayLocal() : new Date().toISOString().slice(0, 10));
	const dayOf = el => el?.closest('[data-drop-day]')?.dataset.dropDay || null;
	const fmtDay = s => new Date(s + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

	function toast(text, onUndo) {
		document.getElementById('calDragToast')?.remove();
		clearTimeout(toastTimer);
		const t = document.createElement('div');
		t.id = 'calDragToast';
		t.className = 'fixed left-1/2 -translate-x-1/2 bottom-24 sm:bottom-8 z-[9999] flex items-center gap-3 max-w-[calc(100vw-2rem)] bg-white text-slate-700 border border-slate-200 text-sm font-semibold rounded-full shadow-lg shadow-slate-900/10 pl-4 pr-2 py-2';
		const label = document.createElement('span');
		label.className = 'truncate' + (onUndo ? '' : ' pr-2');
		label.textContent = text;
		t.appendChild(label);
		if (onUndo) {
			const b = document.createElement('button');
			b.type = 'button';
			b.className = 'shrink-0 px-3 py-1 rounded-full font-bold text-indigo-600 bg-indigo-50 hover:bg-indigo-100';
			b.textContent = _t('Undo');
			b.addEventListener('click', () => { t.remove(); clearTimeout(toastTimer); onUndo(); });
			t.appendChild(b);
		}
		document.body.appendChild(t);
		toastTimer = setTimeout(() => t.remove(), 5000);
	}

	// Can this chip be dragged? Says why not, if not.
	function check(chip) {
		if (chip.dataset.listItem) return !!rawTiles[chip.dataset.listItem];
		const raw = rawTiles[chip.dataset.fvOpen];
		if (!raw) return false;
		if ((raw.frequency_mode || 'daily') !== 'once') { toast(_t('Routines follow their schedule. Open the tile to change it.')); return false; }
		if (chip.classList.contains('done') || chip.classList.contains('skipped')) { toast(_t('Already handled on that day.')); return false; }
		return true;
	}

	function startDrag(chip, x, y, touch) {
		if (!check(chip)) return;
		const rect = chip.getBoundingClientRect();
		const ghost = chip.cloneNode(true);
		Object.assign(ghost.style, { position: 'fixed', left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', margin: '0', zIndex: '9999', pointerEvents: 'none', transform: 'scale(1.05) rotate(-1.5deg)', opacity: '0.95', boxShadow: '0 12px 28px rgba(76,62,140,.22)', transition: 'none' });
		document.body.appendChild(ghost);
		chip.classList.add('cal-drag-src');
		document.body.classList.add('cal-dragging');
		const fromList = !!chip.dataset.listItem;
		// A list item has no day of its own, so every day and the basket take it.
		drag = { chip, fromList, id: fromList ? chip.dataset.listItem : chip.dataset.fvOpen, fromDay: fromList ? undefined : dayOf(chip), ghost, offX: x - rect.left, offY: y - rect.top, target: undefined };
		if (touch && navigator.vibrate) try { navigator.vibrate(15); } catch {}
	}

	function clearHighlight() {
		document.querySelectorAll('.cal-drop-ok,.cal-drop-no').forEach(el => el.classList.remove('cal-drop-ok', 'cal-drop-no'));
	}

	function moveDrag(x, y) {
		drag.ghost.style.left = (x - drag.offX) + 'px';
		drag.ghost.style.top = (y - drag.offY) + 'px';
		clearHighlight();
		drag.target = undefined;
		const cell = document.elementFromPoint(x, y)?.closest('[data-drop-day]');
		if (!cell) return;
		const day = dayOf(cell);
		if (day === drag.fromDay) return;
		const ok = !day || day >= todayStr();
		cell.classList.add(ok ? 'cal-drop-ok' : 'cal-drop-no');
		if (ok) drag.target = day;
	}

	let scrollRaf = 0, lastX = 0, lastY = 0;
	function autoScroll() {
		if (!drag) { scrollRaf = 0; return; }
		const edge = 70;
		const speed = (top, bottom) => lastY < top + edge ? -Math.min(edge, top + edge - lastY) / 4 : lastY > bottom - edge ? Math.min(edge, lastY - bottom + edge) / 4 : 0;
		// Over the board: scroll its pane, on to the next or previous week / month.
		// The page scrolls only where the pane doesn't fit on screen.
		const r = document.elementFromPoint(lastX, lastY)?.closest('.cal-pane')?.getBoundingClientRect();
		const page = speed(0, window.innerHeight);
		if (page && !(r && (page < 0 ? r.top >= 0 : r.bottom <= window.innerHeight))) window.scrollBy(0, page);
		if (r) {
			const dy = speed(Math.max(0, r.top), Math.min(window.innerHeight, r.bottom));
			if (dy) { document.elementFromPoint(lastX, lastY)?.closest('.cal-pane')?.scrollBy(0, dy); moveDrag(lastX, lastY); }
		}
		scrollRaf = requestAnimationFrame(autoScroll);
	}

	function endDrag(cancelled) {
		if (!drag) return;
		const d = drag;
		drag = null;
		d.ghost.remove();
		d.chip.classList.remove('cal-drag-src');
		document.body.classList.remove('cal-dragging');
		const wasPast = document.querySelector('.cal-drop-no');
		clearHighlight();
		swallowClick = true;
		setTimeout(() => { swallowClick = false; }, 350);
		if (cancelled) return;
		if (d.target !== undefined) (d.fromList ? planListItem : moveTo)(d.id, d.target);
		else if (wasPast) toast(_t("Can't move to a past day."));
	}

	// A new one-time tile named after the list item, with its other tags
	// (not the list tag itself, or it would land back in the list).
	async function planListItem(id, day) {
		const raw = rawTiles[id];
		if (!raw) return;
		const skip = window.listTagIds ? window.listTagIds() : new Set();
		const tagIds = (raw.tag_ids || []).filter(t => !skip.has(t));
		window.track?.('list_item_planned', { to: day ? 'day' : 'basket' });
		const created = await createTileByName(raw.name, 'once', { endDate: day, tagIds, open: false });
		if (!created) { toast(_t("That didn't save. Please try again.")); return; }
		// The description comes along, so the plan keeps the address or link.
		if (raw.notes) {
			const { error } = await supa.from('tasks').update({ notes: raw.notes }).eq('id', created.id);
			if (!error) created.notes = raw.notes;
		}
		window.refreshFocusView?.();
		toast(day ? _t('Planned for {date}', { date: fmtDay(day) }) : _t('Added to the basket'), async () => {
			window.track?.('list_item_plan_undone');
			const { error } = await supa.from('tasks').delete().eq('id', created.id);
			if (error) { toast(_t("Couldn't undo")); return; }
			delete rawTiles[created.id];
			const i = tiles.findIndex(t => t.id === created.id);
			if (i >= 0) tiles.splice(i, 1);
			if (typeof applyFilters === 'function') applyFilters();
			if (typeof scheduleReminders === 'function') scheduleReminders();
			window.refreshFocusView?.();
		});
	}

	async function save(id, day) {
		const raw = rawTiles[id];
		raw.end_date = day;
		window.refreshFocusView?.();
		const { error } = await supa.from('tasks').update({ end_date: day }).eq('id', id);
		if (typeof applyFilters === 'function') applyFilters();
		if (typeof scheduleReminders === 'function') scheduleReminders();
		return !error;
	}

	async function moveTo(id, day) {
		const raw = rawTiles[id];
		if (!raw) return;
		const before = raw.end_date || null;
		window.track?.('calendar_task_moved', { view: document.getElementById('monthView')?.classList.contains('hidden') ? 'week' : 'month', from: before ? 'day' : 'basket', to: day ? 'day' : 'basket' });
		if (!(await save(id, day))) {
			await save(id, before);
			toast(_t("Couldn't move the task"));
			return;
		}
		toast(day ? _t('Moved to {date}', { date: fmtDay(day) }) : _t('Moved to the basket'), async () => {
			window.track?.('calendar_task_move_undone');
			await save(id, before);
		});
	}

	const isControl = el => el.closest('button, a, input, textarea, select');

	// ---- Mouse ----
	document.addEventListener('mousedown', e => {
		if (e.button !== 0) return;
		const chip = e.target.closest(CHIP);
		if (!chip || isControl(e.target)) return;
		e.preventDefault();   // no text selection while dragging
		pending = { chip, x: e.clientX, y: e.clientY, touch: false };
	});
	document.addEventListener('mousemove', e => {
		if (drag) { lastX = e.clientX; lastY = e.clientY; moveDrag(e.clientX, e.clientY); e.preventDefault(); return; }
		if (pending && !pending.touch && Math.hypot(e.clientX - pending.x, e.clientY - pending.y) > MOVE_SLOP) {
			const p = pending; pending = null;
			startDrag(p.chip, p.x, p.y);
			if (drag) { lastX = e.clientX; lastY = e.clientY; moveDrag(e.clientX, e.clientY); if (!scrollRaf) scrollRaf = requestAnimationFrame(autoScroll); }
			else { swallowClick = true; setTimeout(() => { swallowClick = false; }, 350); }
		}
	});
	document.addEventListener('mouseup', () => { if (pending) clearTimeout(pending.timer); pending = null; endDrag(false); });

	// ---- Touch (long-press) ----
	document.addEventListener('touchstart', e => {
		if (e.touches.length !== 1) { if (pending) clearTimeout(pending.timer); pending = null; return; }
		const chip = e.target.closest(CHIP);
		if (!chip || isControl(e.target)) return;
		const t = e.touches[0];
		pending = { chip, x: t.clientX, y: t.clientY, touch: true };
		pending.timer = setTimeout(() => {
			const p = pending; pending = null;
			if (!p) return;
			startDrag(p.chip, p.x, p.y, true);
			if (drag) { lastX = p.x; lastY = p.y; moveDrag(p.x, p.y); if (!scrollRaf) scrollRaf = requestAnimationFrame(autoScroll); }
			else { swallowClick = true; setTimeout(() => { swallowClick = false; }, 600); }
		}, HOLD_MS);
	}, { passive: true });
	document.addEventListener('touchmove', e => {
		const t = e.touches[0];
		if (drag) { if (e.cancelable) e.preventDefault(); lastX = t.clientX; lastY = t.clientY; moveDrag(t.clientX, t.clientY); return; }
		if (pending && Math.hypot(t.clientX - pending.x, t.clientY - pending.y) > MOVE_SLOP) { clearTimeout(pending.timer); pending = null; }
	}, { passive: false });
	document.addEventListener('touchend', e => { if (pending) clearTimeout(pending.timer); pending = null; if (drag) { if (e.cancelable) e.preventDefault(); endDrag(false); } });
	document.addEventListener('touchcancel', () => { if (pending) clearTimeout(pending.timer); pending = null; endDrag(true); });

	document.addEventListener('contextmenu', e => { if (drag || e.target.closest(CHIP)) e.preventDefault(); });
	document.addEventListener('click', e => { if (swallowClick && e.target.closest?.('#weekView, #monthView, #basket, #calLists')) { e.preventDefault(); e.stopPropagation(); swallowClick = false; } }, true);
	document.addEventListener('keydown', e => { if (e.key === 'Escape' && drag) endDrag(true); });

	const style = document.createElement('style');
	style.textContent = `
		.wk-chip, .mo-chip { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
		.cal-drag-src { opacity: .3 !important; }
		body.cal-dragging, body.cal-dragging * { cursor: grabbing !important; }
		.cal-drop-ok { outline: 2px dashed var(--lw-brand, #7c6cf0); outline-offset: 2px; background: var(--lw-brand-bg, #f1eeff) !important; }
		.cal-drop-no { outline: 2px dashed var(--lw-late-line, #f3b7a8); outline-offset: 2px; }
	`;
	document.head.appendChild(style);
})();

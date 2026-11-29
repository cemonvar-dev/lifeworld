// Life tree on the Dashboard: each top-level tag is a branch, each sub-tag a
// sub-branch, and every check-in marked done in the chosen period is a leaf on
// the branch of the tile's tag. Optional: skipped check-ins as buds, missed ones
// as fallen leaves on the ground. Hand-drawn SVG, no libraries.
// Uses app.js globals: rawTiles, tiles, TAGS, TAGS_BY_ID, logDay, todayLocal,
// isTaskScheduledOnDate, escapeHtml, tagPath, _t; tagpanel.js: window.tagColor;
// quicklist.js: window.openTagList (via the Dashboard's [data-fv-tag] handler).
(function () {
	const DAYS_KEY = 'lw_tree_days', EXTRA_KEY = 'lw_tree_extra';
	const LEAF_CAP = 40, BUD_CAP = 14, FALLEN_CAP = 60;
	const FINISHED = ['completed', 'cancelled', 'failed'];
	let days = 30, extra = false;
	try {
		const n = parseInt(localStorage.getItem(DAYS_KEY), 10); if ([7, 30, 90].includes(n)) days = n;
		extra = localStorage.getItem(EXTRA_KEY) === '1';
	} catch (e) {}
	let seen = null;        // leaf keys drawn last time (new ones grow in)
	let lastW = 0;
	let leafInfo = [];      // index -> { name, day, tag } for the caption

	const css = `
	#ltPanel h3{flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:2px}
	.lt-sub{font-size:12.5px;color:var(--fv-ink3);margin-bottom:6px}
	.lt-chips{display:inline-flex;gap:4px;flex-wrap:wrap}
	.lt-wrap{position:relative;width:100%}
	.lt-wrap svg{display:block;width:100%;height:auto;overflow:visible}
	.lt-bark{stroke:color-mix(in srgb,#a7825f 60%,var(--lw-surface));fill:none;stroke-linecap:round}
	.lt-bark.bare{stroke:color-mix(in srgb,#a7825f 32%,var(--lw-surface))}
	.lt-hit{stroke:transparent;fill:none;stroke-linecap:round;cursor:pointer}
	.lt-hit:hover+.lt-bark,.lt-br:hover .lt-bark{stroke:color-mix(in srgb,#a7825f 80%,var(--lw-surface))}
	.lt-label{font-size:12.5px;font-weight:800;fill:var(--lw-ink2);paint-order:stroke;stroke:var(--lw-surface);stroke-width:4px;stroke-linejoin:round;cursor:pointer}
	.lt-label.sub{font-size:11px;font-weight:700;fill:var(--fv-ink3)}
	.lt-label:hover{fill:var(--lw-brand)}
	.narrow .lt-label{font-size:16px}.narrow .lt-label.sub{font-size:14px}.narrow .lt-count{font-size:13px}
	.lt-count{font-size:10.5px;font-weight:800;fill:var(--lw-ink2)}
	.lt-leaf{cursor:pointer}
	.lt-leaf path{transform-box:fill-box;transform-origin:0% 50%;transition:transform .15s}
	.lt-leaf:hover path{transform:scale(1.35)}
	.lt-leaf.grow path{animation:ltGrow .6s cubic-bezier(.3,1.5,.5,1) backwards}
	@keyframes ltGrow{from{transform:scale(0)}}
	.lt-ground{fill:color-mix(in srgb,#a8dfc4 35%,var(--lw-surface))}
	.lt-cap{min-height:20px;margin-top:6px;text-align:center;font-size:13px;color:var(--fv-ink2)}
	.lt-cap b{color:var(--lw-ink)}
	.lt-legend{display:flex;justify-content:center;flex-wrap:wrap;gap:14px;font-size:12px;font-weight:600;color:var(--fv-ink3);margin-top:2px}
	.lt-legend i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:5px;vertical-align:-1px}
	@media (prefers-reduced-motion:reduce){.lt-leaf.grow path{animation:none}}`;

	const esc = s => escapeHtml(String(s ?? ''));
	const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	const rad = a => a * Math.PI / 180;
	function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
	function rng(seed) { let a = hash(seed); return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
	const shortDay = s => new Date(s + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

	// Leaves, buds and fallen leaves for the window, grouped by the tile's first tag.
	function collect() {
		const today = new Date(todayLocal() + 'T00:00:00');
		const from = new Date(today); from.setDate(today.getDate() - (days - 1));
		const fromS = iso(from), toS = iso(today);
		const leaves = {}, buds = {}, fallen = [];
		const activeTags = new Set();
		const push = (map, k, v) => (map[k] = map[k] || []).push(v);
		Object.values(rawTiles || {}).forEach(raw => {
			const tile = (tiles || []).find(t => t.id === raw.id);
			const tagId = ((tile && tile.tags) || raw.tag_ids || []).find(id => TAGS_BY_ID[id]) || '__root__';
			const name = (tile && tile.name) || raw.title || raw.name || '';
			if (tile && !FINISHED.includes(tile.taskStatus)) activeTags.add(tagId);
			const logged = new Set();
			(raw.task_logs || []).forEach(l => {
				const day = logDay(l);
				if (!day) return;
				logged.add(day);
				if (day < fromS || day > toS) return;
				const item = { key: `${raw.id}|${day}|${l.id || ''}`, name, day, tag: tagId };
				if (l.status === 'done' || l.status === 'completed') push(leaves, tagId, item);
				else if (l.status === 'skipped') push(buds, tagId, item);
			});
			if (!extra || !tile || FINISHED.includes(tile.taskStatus)) return;
			const created = String(raw.created_at || '').slice(0, 10);
			for (let d = new Date(from); d < today; d.setDate(d.getDate() + 1)) {
				const s = iso(d);
				if ((created && s < created) || logged.has(s)) continue;
				if (isTaskScheduledOnDate(raw, d)) fallen.push({ key: `${raw.id}|${s}|m`, name, day: s, tag: tagId });
			}
		});
		Object.values(leaves).forEach(a => a.sort((x, y) => x.day < y.day ? -1 : 1));
		return { leaves, buds, fallen, activeTags };
	}

	// Tag tree with leaf totals; keeps only branches with leaves or active tiles.
	function buildTree(data) {
		const kids = {};
		(TAGS || []).forEach(t => (kids[t.parent_id || '__top__'] = kids[t.parent_id || '__top__'] || []).push(t));
		Object.values(kids).forEach(a => a.sort((x, y) => (x.sort_order ?? 0) - (y.sort_order ?? 0)));
		const make = (tag, depth) => {
			const children = (kids[tag.id] || []).map(t => make(t, depth + 1)).filter(Boolean);
			const own = (data.leaves[tag.id] || []).length;
			const total = own + children.reduce((s, c) => s + c.total, 0);
			const live = data.activeTags.has(tag.id) || children.length > 0 || own > 0 || (data.buds[tag.id] || []).length > 0;
			if (!live) return null;
			const size = 1 + children.reduce((s, c) => s + c.size, 0);
			return { tag, depth, children, own, total, size, color: (window.tagColor && window.tagColor(tag.id)) || '' };
		};
		return (kids.__top__ || []).map(t => make(t, 0)).filter(Boolean);
	}

	function point(p0, c, p1, t) {
		const u = 1 - t;
		return { x: u * u * p0.x + 2 * u * t * c.x + t * t * p1.x, y: u * u * p0.y + 2 * u * t * c.y + t * t * p1.y };
	}
	function tangent(p0, c, p1, t) {
		const dx = 2 * (1 - t) * (c.x - p0.x) + 2 * t * (p1.x - c.x), dy = 2 * (1 - t) * (c.y - p0.y) + 2 * t * (p1.y - c.y);
		return Math.atan2(dy, dx) * 180 / Math.PI;
	}

	const LEAF = 'M0,0C2.6,-3.8 8.2,-4.4 11,0C8.2,4.4 2.6,3.8 0,0Z';

	function render() {
		const panel = document.getElementById('ltPanel');
		if (!panel || panel.closest('.hidden')) return;
		const data = collect();
		const top = buildTree(data);
		const rootLeaves = data.leaves.__root__ || [];
		const totalLeaves = Object.values(data.leaves).reduce((s, a) => s + a.length, 0);
		const chips = [7, 30, 90].map(n => `<button type="button" class="bal-chip ${n === days ? 'on' : ''}" data-lt-days="${n}">${esc(_t('{n} days', { n }))}</button>`).join('')
			+ `<button type="button" class="bal-chip ${extra ? 'on' : ''}" data-lt-extra aria-pressed="${extra}">${esc(_t('Skipped & missed'))}</button>`;
		const head = `<h3>${esc(_t('Your life tree'))} <span class="lt-chips">${chips}</span></h3>
			<p class="lt-sub">${esc(_t('Each leaf is a check-in you did · {n} leaves', { n: totalLeaves }))}</p>`;
		if (!top.length && !totalLeaves) {
			panel.innerHTML = head + `<div class="fv-empty">${esc(_t('Check something off and your tree starts growing.'))}</div>`;
			return;
		}

		const box = panel.querySelector('.lt-wrap');
		const W = Math.max(300, Math.min(900, Math.round((box || panel).clientWidth || 600)));
		const narrow = W < 560;
		const H = Math.round(narrow ? W * 1.08 : Math.max(380, W * .56));
		lastW = W;
		const groundY = H - 26;
		const trunkLen = H * (narrow ? .24 : .27);
		const base = { x: W / 2, y: groundY }, crown = { x: W / 2, y: groundY - trunkLen };
		const maxTop = Math.max(1, ...top.map(n => n.total));
		const reach = Math.min(W * (narrow ? .52 : .40), H * (narrow ? .72 : .62));
		const fz = narrow ? 1.3 : 1;   // label scale: phones shrink the drawing, so labels start bigger
		const labels = [];
		const parts = { bark: [], leaves: [], labels: [], buds: [], fallen: [] };
		const keys = new Set();
		// drawing extent, so the viewBox can fit whatever the tree grew into
		const box2 = { x0: base.x - 40, x1: base.x + 40, y0: crown.y, y1: groundY + 18 };
		const ext = (x, y, r = 8) => { box2.x0 = Math.min(box2.x0, x - r); box2.x1 = Math.max(box2.x1, x + r); box2.y0 = Math.min(box2.y0, y - r); box2.y1 = Math.max(box2.y1, y + r); };
		leafInfo = [];
		const firstRun = seen === null;
		let li = 0;

		const drawLeaf = (item, x, y, ang, color, size) => {
			keys.add(item.key);
			ext(x, y, 14 * size);
			const grow = firstRun || !seen.has(item.key);
			const delay = firstRun ? Math.min(900, li * 6) : 0;
			leafInfo.push(item);
			parts.leaves.push(`<g class="lt-leaf ${grow ? 'grow' : ''}" data-lt-leaf="${leafInfo.length - 1}" transform="translate(${x.toFixed(1)},${y.toFixed(1)}) rotate(${ang.toFixed(0)}) scale(${size.toFixed(2)})"><path d="${LEAF}" fill="${color}" fill-opacity=".88" style="${delay ? `animation-delay:${delay}ms` : ''}"/></g>`);
			li++;
		};
		// Leaves along a curve from t0 to 1, alternating sides, the rest as a "+n" at the tip.
		const leafAlong = (list, p0, c, p1, color, seed, t0 = .22) => {
			const r = rng(seed), n = Math.min(list.length, LEAF_CAP);
			const shown = list.slice(-n);   // newest leaves stay on the tree
			shown.forEach((item, i) => {
				const t = t0 + (1 - t0) * ((i + .5 + (r() - .5) * .6) / n);
				const p = point(p0, c, p1, Math.min(1, t)), a = tangent(p0, c, p1, Math.min(1, t));
				const side = i % 2 ? 1 : -1, off = 3 + r() * 7;
				const x = p.x + Math.cos(rad(a + 90 * side)) * off, y = p.y + Math.sin(rad(a + 90 * side)) * off;
				drawLeaf(item, x, y, a + side * (35 + r() * 30), color, .9 + r() * .45);
			});
			if (list.length > n) parts.labels.push(`<text class="lt-count" x="${p1.x.toFixed(1)}" y="${(p1.y - 10).toFixed(1)}" text-anchor="middle">+${list.length - n}</text>`);
		};
		const budAlong = (list, p0, c, p1, seed) => {
			const r = rng(seed + 'b'), n = Math.min(list.length, BUD_CAP);
			list.slice(-n).forEach((item, i) => {
				const p = point(p0, c, p1, .3 + .7 * ((i + .5) / n)), a = tangent(p0, c, p1, .5);
				const side = i % 2 ? -1 : 1, off = 4 + r() * 4;
				leafInfo.push({ ...item, bud: true });
				parts.buds.push(`<circle class="lt-leaf" data-lt-leaf="${leafInfo.length - 1}" cx="${(p.x + Math.cos(rad(a + 90 * side)) * off).toFixed(1)}" cy="${(p.y + Math.sin(rad(a + 90 * side)) * off).toFixed(1)}" r="2.8" fill="#f3d79c" stroke="#e3b968" stroke-width=".8"/>`);
			});
		};

		const branch = (node, start, a0, a1, parentLen, flip) => {
			const mid = (a0 + a1) / 2;
			const dir = node.depth === 0 ? mid * .92 + -90 * .08 : mid;
			const rel = node.total / maxTop;
			const len = node.depth === 0 ? reach * (node.children.length ? .55 : .7) * (.86 + .14 * Math.sqrt(rel)) : parentLen * (node.children.length ? .7 : .85) * (.8 + .2 * Math.min(1, node.total / Math.max(1, maxTop * .5)));
			const end = { x: start.x + Math.cos(rad(dir)) * len, y: start.y + Math.sin(rad(dir)) * len };
			const bend = len * .14 * flip;
			const c = { x: (start.x + end.x) / 2 + Math.cos(rad(dir + 90)) * bend, y: (start.y + end.y) / 2 + Math.sin(rad(dir + 90)) * bend };
			const width = Math.max(1.6, Math.min(node.depth === 0 ? 13 : 8, (node.depth === 0 ? 3.2 : 1.8) + Math.sqrt(node.total) * (node.depth === 0 ? 1 : .7)));
			const d = `M${start.x.toFixed(1)},${start.y.toFixed(1)}Q${c.x.toFixed(1)},${c.y.toFixed(1)} ${end.x.toFixed(1)},${end.y.toFixed(1)}`;
			const tid = esc(node.tag.id);
			ext(end.x, end.y); ext(c.x, c.y, 0);
			parts.bark.push(`<g class="lt-br" data-fv-tag="${tid}"><path class="lt-hit" d="${d}" stroke-width="${width + 12}"/><path class="lt-bark ${node.total ? '' : 'bare'}" d="${d}" stroke-width="${width.toFixed(1)}"><title>${esc(tagPath(node.tag.id))}</title></path></g>`);
			// children share this branch's sector (narrowed), sized by how much they hold
			if (node.children.length) {
				const span = node.depth === 0 ? Math.max(narrow ? 60 : 75, Math.min(a1 - a0, 115)) : Math.max(narrow ? 45 : 55, Math.min(a1 - a0, 85));
				const weights = node.children.map(ch => 1.5 + Math.sqrt(ch.total) * .5 + ch.size * .5);
				const sum = weights.reduce((s, w) => s + w, 0);
				let cur = dir - span / 2;
				node.children.forEach((ch, i) => {
					const w = span * weights[i] / sum;
					const at = node.children.length > 1 ? .55 + .45 * (i % 2 ? 1 : .8) : 1;
					branch(ch, point(start, c, end, at), cur, cur + w, len, -flip * (i % 2 ? 1 : -1));
					cur += w;
				});
			}
			const color = node.color || '#8fd6b4';
			leafAlong(data.leaves[node.tag.id] || [], start, c, end, color, node.tag.id);
			if (extra) budAlong(data.buds[node.tag.id] || [], start, c, end, node.tag.id);
			// Label: past the tip for a twig; beside the middle of a branch that splits
			// (its tip is where the sub-branches start).
			if (node.depth <= 1 || node.total) {
				const text = `${node.tag.name}${node.total ? ` · ${node.total}` : ''}`;
				let lx, ly, anchor;
				if (node.children.length) {
					const p = point(start, c, end, .5);
					const out = Math.cos(rad(dir)) < 0 ? -1 : 1;   // the side facing away from the trunk
					lx = p.x + out * (width / 2 + 7); ly = p.y + 4;
					anchor = out < 0 ? 'end' : 'start';
				} else {
					const cos = Math.cos(rad(dir));
					anchor = cos < -.35 ? 'end' : cos > .35 ? 'start' : 'middle';
					lx = end.x + Math.cos(rad(dir)) * 10; ly = end.y + Math.sin(rad(dir)) * 10 + (anchor === 'middle' ? -2 : 4);
				}
				const tw = text.length * (node.depth ? 6 : 7) * fz;
				labels.push({ text, tid, sub: node.depth > 0, x: lx, y: ly, anchor, tw, prio: node.depth });
			}
		};

		// Top-level branches fan out over the crown, wider for busier areas.
		const A0 = narrow ? -136 : -172, A1 = narrow ? -44 : -8;
		const weights = top.map(n => 3 + Math.sqrt(n.total) * .5 + n.size * .5);
		const wsum = weights.reduce((s, w) => s + w, 0) || 1;
		let cur = A0;
		top.forEach((n, i) => {
			const w = (A1 - A0) * weights[i] / wsum;
			const at = top.length > 1 ? { x: crown.x, y: crown.y + (i % 3) * trunkLen * .12 } : crown;
			branch(n, at, cur, cur + w, reach, i % 2 ? 1 : -1);
			cur += w;
		});

		// Place labels, top-level first; one that would overlap a placed label steps down a line.
		// Labels stay inside the width the branches use (at least the panel), sliding inward
		// rather than widening the picture, which would shrink everything on a phone.
		const placed = [];
		const minX = Math.min(box2.x0, base.x - W / 2) + 2, maxX = Math.max(box2.x1, base.x + W / 2) - 2;
		labels.sort((a, b) => a.prio - b.prio).forEach(l => {
			let x0 = l.anchor === 'end' ? l.x - l.tw : l.anchor === 'start' ? l.x : l.x - l.tw / 2;
			const shift = x0 < minX ? minX - x0 : x0 + l.tw > maxX ? maxX - (x0 + l.tw) : 0;
			x0 += shift; l.x += shift;
			const lh = 13 * fz;
			const hit = y => placed.some(q => x0 < q.x1 && x0 + l.tw > q.x0 && y - lh + 2 < q.y1 && y + 3 > q.y0);
			let y = l.y;
			for (let k = 1; k <= 6 && hit(y); k++) y = l.y + Math.ceil(k / 2) * lh * (k % 2 ? 1 : -1);
			placed.push({ x0, x1: x0 + l.tw, y0: y - lh + 2, y1: y + 3 });
			ext(x0, y - lh, 4); ext(x0 + l.tw, y + 4, 4);
			parts.labels.push(`<text class="lt-label ${l.sub ? 'sub' : ''}" data-fv-tag="${l.tid}" x="${l.x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${l.anchor}" translate="no">${esc(l.text)}</text>`);
		});

		// trunk (drawn under the branches); untagged check-ins grow on it
		const trunkW = Math.max(12, Math.min(26, 10 + Math.sqrt(totalLeaves) * .9));
		const tc = { x: W / 2 + 6, y: (base.y + crown.y) / 2 };
		const trunk = `<path class="lt-bark" d="M${base.x},${base.y}Q${tc.x},${tc.y} ${crown.x},${crown.y}" stroke-width="${trunkW.toFixed(1)}"/>`;
		if (rootLeaves.length) leafAlong(rootLeaves, base, tc, crown, '#9fd8b5', '__root__', .35);
		if (extra) budAlong(data.buds.__root__ || [], base, tc, crown, '__root__');

		// missed: fallen leaves scattered on the ground
		if (extra && data.fallen.length) {
			const r = rng('ground' + days), list = data.fallen.slice(-FALLEN_CAP);
			list.forEach(item => {
				const x = W / 2 + (r() - .5) * W * (narrow ? .8 : .55), y = groundY - 2 + r() * 12;
				ext(x, y);
				leafInfo.push({ ...item, missed: true });
				parts.fallen.push(`<g class="lt-leaf" data-lt-leaf="${leafInfo.length - 1}" transform="translate(${x.toFixed(1)},${y.toFixed(1)}) rotate(${(r() * 360).toFixed(0)}) scale(.9)"><path d="${LEAF}" fill="#d6bc9c" fill-opacity=".75"/></g>`);
			});
		}

		const ground = `<ellipse class="lt-ground" cx="${W / 2}" cy="${groundY + 6}" rx="${W * (narrow ? .44 : .32)}" ry="12"/>`;
		// Fit the viewBox to the drawing, centred on the trunk, never smaller than the panel.
		const half = Math.max(W / 2, base.x - box2.x0, box2.x1 - base.x) + 6;
		const vy0 = box2.y0 - 6, vh = box2.y1 + 4 - vy0;
		const viewBox = `${(base.x - half).toFixed(0)} ${vy0.toFixed(0)} ${(half * 2).toFixed(0)} ${vh.toFixed(0)}`;
		const legend = extra ? `<div class="lt-legend"><span><i style="background:#8fd6b4"></i>${esc(_t('Done'))}</span><span><i style="background:#f3d79c"></i>${esc(_t('Skipped'))}</span><span><i style="background:#d6bc9c"></i>${esc(_t('Missed'))}</span></div>` : '';
		panel.innerHTML = head + `<div class="lt-wrap"><svg viewBox="${viewBox}" class="${narrow ? 'narrow' : ''}" role="img" aria-label="${esc(_t('Your life tree'))}">
			${ground}${parts.fallen.join('')}${trunk}${parts.bark.join('')}${parts.buds.join('')}${parts.leaves.join('')}${parts.labels.join('')}
			</svg></div><div class="lt-cap" id="ltCap">${esc(_t('Tap a leaf to see what it was, or a branch to open that area.'))}</div>${legend}`;
		seen = keys;
	}

	function caption(i) {
		const item = leafInfo[i], cap = document.getElementById('ltCap');
		if (!item || !cap) return;
		const icon = item.missed ? '🍂' : item.bud ? '⏭️' : '🍃';
		const what = item.missed ? _t('Missed') : item.bud ? _t('Skipped') : _t('Done');
		const where = item.tag !== '__root__' && TAGS_BY_ID[item.tag] ? ` · ${tagPath(item.tag)}` : '';
		cap.innerHTML = `${icon} <b translate="no">${esc(item.name)}</b> · ${esc(what)} ${esc(shortDay(item.day))}<span translate="no">${esc(where)}</span>`;
	}

	function mount() {
		const panel = document.getElementById('ltPanel');
		if (!panel || panel.dataset.ready) return;
		panel.dataset.ready = '1';
		const style = document.createElement('style');
		style.textContent = css;
		document.head.appendChild(style);
		panel.addEventListener('click', e => {
			const chip = e.target.closest('[data-lt-days],[data-lt-extra]');
			if (chip) {
				e.stopPropagation();
				if (chip.dataset.ltDays) { days = Number(chip.dataset.ltDays); try { localStorage.setItem(DAYS_KEY, String(days)); } catch (err) {} }
				else { extra = !extra; try { localStorage.setItem(EXTRA_KEY, extra ? '1' : '0'); } catch (err) {} }
				seen = null;
				render();
				window.track?.('tree_option', { days, extra });
				return;
			}
			const leaf = e.target.closest('[data-lt-leaf]');
			if (leaf) { e.stopPropagation(); caption(Number(leaf.dataset.ltLeaf)); }
		});
		panel.addEventListener('mouseover', e => {
			const leaf = e.target.closest('[data-lt-leaf]');
			if (leaf) caption(Number(leaf.dataset.ltLeaf));
		});
		let t = null;
		new ResizeObserver(() => {
			clearTimeout(t);
			t = setTimeout(() => { const w = panel.clientWidth; if (w && Math.abs(Math.max(300, Math.min(900, w)) - lastW) > 24) render(); }, 150);
		}).observe(panel);
	}

	window.renderLifeTree = () => { mount(); render(); };
})();

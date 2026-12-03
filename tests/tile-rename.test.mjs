// Runs wireTileName with a fake DOM and Supabase client.
import { readFileSync } from 'node:fs';
import assert from 'node:assert';
const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r/g, '');
const i = src.indexOf('function wireTileName'), code = src.slice(i, src.indexOf('function wireTileNotes', i));
function setup(fail = false) {
  const handlers = {}, board = [], updates = [];
  const raw = { name: 'Old' }, tiles = [{ id: 't1', name: 'Old' }, { id: 't2', name: 'Other' }];
  const input = { value: 'Old', addEventListener: (e, f) => handlers[e] = f };
  const supa = { from: () => ({ update: patch => ({ eq: async (k, id) => { updates.push({ patch, id }); return { error: fail ? { message: 'x' } : null }; } }) }) };
  const document = { getElementById: () => input };
  new Function('document', 'supa', 'tiles', 'applyFilters', 'console', code + ';return wireTileName')(
    document, supa, tiles, () => board.push(tiles.map(t => t.name).join()), { error() {} })(raw, 't1');
  return { raw, input, handlers, board, updates };
}
let t = setup();
await t.handlers.blur(); t.input.value = '  '; await t.handlers.blur();
assert.deepStrictEqual([t.board, t.updates], [[], []]); console.log('ok unchanged or empty name does nothing');
t.input.value = ' New '; const saving = t.handlers.blur();
assert.deepStrictEqual(t.board, ['New,Other']); console.log('ok board redrawn at once with the new name');
await saving; assert.deepStrictEqual(t.updates, [{ patch: { name: 'New' }, id: 't1' }]); assert.strictEqual(t.raw.name, 'New'); console.log('ok name saved');
t = setup(true); t.input.value = 'New'; await t.handlers.blur();
assert.deepStrictEqual(t.board, ['New,Other', 'Old,Other']); assert.strictEqual(t.raw.name, 'Old'); console.log('ok failed save puts the old name back');

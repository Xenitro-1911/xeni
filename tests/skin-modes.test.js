// Tests for the skin modes rules (src/shared/skin-modes.js): which mascot skin and tint show for
// the current state, and how a saved skinModes value is validated and repaired. Plain node, no
// dependencies:  node tests/skin-modes.test.js
// Not packaged (the build takes src/** and package.json only).

const assert = require('assert');
const path = require('path');
const { resolveSkin, validateSkinModes } = require(path.join(__dirname, '../src/shared/skin-modes.js'));

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

const SKINS = ['classic', 'bunny', 'ghost', 'robot'];
const SINGLE = { mode: 'single', single: 'bunny', default: 'classic', zip: 'ghost', holding: 'robot' };
const PER_MODE = { mode: 'perMode', single: 'bunny', default: 'classic', zip: 'ghost', holding: 'robot' };

// A value that validateSkinModes returns must always be usable as it is.
function assertUsable(value, available) {
  assert.ok(value && typeof value === 'object', 'value is an object');
  assert.ok(['single', 'perMode'].includes(value.mode), `mode is valid: ${value.mode}`);
  assert.ok(available.includes(value.single), `single is available: ${value.single}`);
  if (value.mode === 'perMode') {
    const picks = [value.default, value.zip, value.holding];
    picks.forEach((id) => assert.ok(available.includes(id), `${id} is available`));
    assert.strictEqual(new Set(picks).size, 3, `perMode skins are unique: ${picks}`);
  }
}

// --- resolveSkin: single mode --------------------------------------------------------------------

test('single: always the single skin', () => {
  for (const zipMode of [false, true]) {
    for (const holdingItems of [false, true]) {
      assert.strictEqual(resolveSkin(SINGLE, { zipMode, holdingItems }).skinId, 'bunny');
    }
  }
});

test('single: tint is none when idle', () => {
  assert.deepStrictEqual(resolveSkin(SINGLE, { zipMode: false, holdingItems: false }), { skinId: 'bunny', tint: 'none' });
});

test('single: tint is blue when holding items', () => {
  assert.deepStrictEqual(resolveSkin(SINGLE, { zipMode: false, holdingItems: true }), { skinId: 'bunny', tint: 'blue' });
});

test('single: tint is pink in zip mode', () => {
  assert.deepStrictEqual(resolveSkin(SINGLE, { zipMode: true, holdingItems: false }), { skinId: 'bunny', tint: 'pink' });
});

test('single: tint is pink when zip mode and holding items', () => {
  assert.deepStrictEqual(resolveSkin(SINGLE, { zipMode: true, holdingItems: true }), { skinId: 'bunny', tint: 'pink' });
});

// --- resolveSkin: perMode ------------------------------------------------------------------------

test('perMode: the default skin when idle', () => {
  assert.deepStrictEqual(resolveSkin(PER_MODE, { zipMode: false, holdingItems: false }), { skinId: 'classic', tint: 'none' });
});

test('perMode: the zip skin in zip mode', () => {
  assert.deepStrictEqual(resolveSkin(PER_MODE, { zipMode: true, holdingItems: false }), { skinId: 'ghost', tint: 'none' });
});

test('perMode: the holding skin when holding items', () => {
  assert.deepStrictEqual(resolveSkin(PER_MODE, { zipMode: false, holdingItems: true }), { skinId: 'robot', tint: 'none' });
});

test('perMode: zip wins over holding', () => {
  assert.deepStrictEqual(resolveSkin(PER_MODE, { zipMode: true, holdingItems: true }), { skinId: 'ghost', tint: 'none' });
});

test('perMode: the tint is always none', () => {
  for (const zipMode of [false, true]) {
    for (const holdingItems of [false, true]) {
      assert.strictEqual(resolveSkin(PER_MODE, { zipMode, holdingItems }).tint, 'none');
    }
  }
});

// --- validateSkinModes ---------------------------------------------------------------------------

test('validate: a good single value passes unchanged', () => {
  const result = validateSkinModes(SINGLE, SKINS);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.errors, []);
  assert.deepStrictEqual(result.value, SINGLE);
});

test('validate: a good perMode value passes unchanged', () => {
  const result = validateSkinModes(PER_MODE, SKINS);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.errors, []);
  assert.deepStrictEqual(result.value, PER_MODE);
});

test('validate: duplicate skins in perMode are rejected and repaired to unique ones', () => {
  const result = validateSkinModes({ ...PER_MODE, default: 'classic', zip: 'classic', holding: 'robot' }, SKINS);
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.length > 0);
  assertUsable(result.value, SKINS);
  assert.strictEqual(result.value.mode, 'perMode');
});

test('validate: all three the same is repaired to three different skins', () => {
  const result = validateSkinModes({ ...PER_MODE, default: 'ghost', zip: 'ghost', holding: 'ghost' }, SKINS);
  assert.strictEqual(result.ok, false);
  assertUsable(result.value, SKINS);
});

test('validate: a missing skin id is repaired to a valid unique one', () => {
  const broken = { mode: 'perMode', single: 'bunny', default: 'classic', holding: 'robot' };
  const result = validateSkinModes(broken, SKINS);
  assertUsable(result.value, SKINS);
  assert.strictEqual(result.value.default, 'classic'); // the good ones are kept
  assert.strictEqual(result.value.holding, 'robot');
});

test('validate: an unknown skin id is repaired to a valid unique one', () => {
  const result = validateSkinModes({ ...PER_MODE, zip: 'no-such-skin' }, SKINS);
  assertUsable(result.value, SKINS);
  assert.strictEqual(result.value.default, 'classic');
  assert.strictEqual(result.value.holding, 'robot');
  assert.notStrictEqual(result.value.zip, 'no-such-skin');
});

test('validate: a missing or unknown single skin is repaired', () => {
  assertUsable(validateSkinModes({ mode: 'single' }, SKINS).value, SKINS);
  assertUsable(validateSkinModes({ mode: 'single', single: 'nope' }, SKINS).value, SKINS);
});

test('validate: perMode with fewer than 3 available skins falls back to single', () => {
  for (const available of [['classic', 'bunny'], ['classic']]) {
    const result = validateSkinModes(PER_MODE, available);
    assert.strictEqual(result.value.mode, 'single');
    assertUsable(result.value, available);
  }
});

test('validate: perMode with exactly 3 available skins stays perMode and uses all three', () => {
  const available = ['classic', 'bunny', 'ghost'];
  const result = validateSkinModes({ ...PER_MODE, holding: 'robot' }, available);
  assert.strictEqual(result.value.mode, 'perMode');
  assertUsable(result.value, available);
  assert.deepStrictEqual([result.value.default, result.value.zip, result.value.holding].sort(), [...available].sort());
});

test('validate: a bad mode value falls back to single', () => {
  for (const mode of ['both', '', 'PERMODE', 7, null, undefined, {}]) {
    const result = validateSkinModes({ ...PER_MODE, mode }, SKINS);
    assert.strictEqual(result.value.mode, 'single', `mode ${String(mode)}`);
    assertUsable(result.value, SKINS);
  }
});

test('validate: garbage input still gives a usable value', () => {
  for (const input of [null, undefined, 42, 'x', [], {}]) {
    const result = validateSkinModes(input, SKINS);
    assert.strictEqual(result.ok, false);
    assertUsable(result.value, SKINS);
  }
});

test('validate: the repaired value always resolves to an available skin', () => {
  const inputs = [PER_MODE, { ...PER_MODE, zip: 'classic' }, { mode: 'x' }, {}, { mode: 'perMode', default: 'zzz', zip: 'zzz', holding: 'zzz' }];
  for (const input of inputs) {
    const { value } = validateSkinModes(input, SKINS);
    for (const zipMode of [false, true]) {
      for (const holdingItems of [false, true]) {
        assert.ok(SKINS.includes(resolveSkin(value, { zipMode, holdingItems }).skinId));
      }
    }
  }
});

test('validate: the input object is not changed', () => {
  const input = { ...PER_MODE, zip: 'classic' };
  const copy = { ...input };
  validateSkinModes(input, SKINS);
  assert.deepStrictEqual(input, copy);
});

console.log(`skin modes: ${passed} tests passed`);

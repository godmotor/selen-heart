import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NATIVE_OPERATOR_IDS,
  alike,
  same,
  amount,
  order,
  together,
  replace,
  relate,
  space,
  good,
} from './operators.mjs';

test('the primitive vocabulary is exactly eight, with together/replace as one family', () => {
  assert.deepEqual(NATIVE_OPERATOR_IDS, [
    'alike', 'same', 'amount', 'order', 'together_replace', 'relate', 'space', 'good',
  ]);
});

test('alike measures resemblance without asserting identity', () => {
  assert.equal(alike(0.8, 1), 0.8);
  assert.equal(alike('same words', 'same words'), 1);
  assert.equal(alike(null, 'same words'), 0);
  assert.equal(same('term:a', 'term:b'), false);
});

test('same uses exact stable identity rather than fuzzy or case-folded labels', () => {
  assert.equal(same('term:tea-1', 'term:tea-1'), true);
  assert.equal(same('term:tea-1', 'term:Tea-1'), false);
  assert.equal(same({ id: 'node:1', label: 'tea' }, { id: 'node:1', label: '喝茶' }), true);
  assert.equal(same({ id: 'node:1' }, { id: 'node:2' }), false);
  assert.equal(same({ value: 'a' }, { value: 'a' }), false);
});

test('custom identity keys must exist on both objects before same or replace can match', () => {
  assert.equal(same({ label: 'tea' }, { label: 'juice' }, 'id'), false);
  const original = [{ label: 'tea' }];
  assert.deepEqual(replace(original, { label: 'tea' }, { id: 'term:juice' }, { key: 'id' }), original);
});

test('amount reads numeric magnitude, Unicode code points, and collection size', () => {
  assert.equal(amount(3.5), 3.5);
  assert.equal(amount('猫🙂'), 2);
  assert.equal(amount(['a', 'b', 'c']), 3);
  assert.equal(amount({ a: 1, b: 2 }), 2);
  assert.equal(amount(null), 0);
  assert.equal(amount(Number.NaN), 0);
});

test('order compares timestamps and preserves missing time as unknown', () => {
  assert.equal(order(1, 2), null);
  assert.equal(order({ at: 10 }, { at: 20 }), -1);
  assert.equal(order({ time: 20 }, { t: 20 }), 0);
  assert.equal(order({ at: 30 }, { at: 20 }), 1);
  assert.equal(order({}, { at: 20 }), null);
  assert.equal(order({ at: 'not-a-time' }, { at: 20 }), null);
});

test('together counts all co-occurrence pairs, not adjacency', () => {
  assert.equal(together(['铃', '按', '铃', '按'], '铃', '按'), 4);
  assert.equal(together(['a', 'b', 'b'], 'a', 'b'), 2);
  assert.equal(together(['a', 'x'], 'a', 'b'), 0);
});

test('replace returns a new sequence and substitutes by identity', () => {
  const original = [{ id: 'term:tea' }, { id: 'term:water' }, { id: 'term:tea' }];
  const result = replace(original, { id: 'term:tea' }, { id: 'term:juice' });
  assert.deepEqual(result, [{ id: 'term:juice' }, { id: 'term:water' }, { id: 'term:juice' }]);
  assert.deepEqual(original, [{ id: 'term:tea' }, { id: 'term:water' }, { id: 'term:tea' }]);
});

test('relate constructs a typed weighted edge without adjudicating it', () => {
  assert.deepEqual(relate('word:a', 'word:b', 'contains', 0.7), {
    a: 'word:a', b: 'word:b', kind: 'contains', w: 0.7,
  });
});

test('space computes geometry in a supplied coordinate frame', () => {
  const line = space(3, 8);
  assert.equal(line.dist, 5);
  assert.equal(line.dir, 'left');
  assert.equal(line.near, 1 / 6);
  const plane = space([0, 0], [3, 4], { dims: 2 });
  assert.equal(plane.dist, 5);
  assert.equal(plane.near, 1 / 6);
});

test('good reads explicit numeric evidence and does not ship a birth sentiment lexicon', () => {
  assert.equal(good(1.4), 1);
  assert.equal(good(-0.4), -0.4);
  assert.equal(good({ pos: 8, neg: 2 }), 0.6);
  assert.equal(good({ pos: 0, neg: 0 }), null);
  assert.equal(good('谢谢'), null);
});

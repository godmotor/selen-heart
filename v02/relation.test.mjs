import test from 'node:test';
import assert from 'node:assert/strict';
import { inferRelation } from './relation.mjs';

const scope = { profile_id: 'p', account_id: 'a', conversation_id: 'c' };
const rule = { rule_id: 'inside-v1', relation_id: 'inside', direction: 'contained_to_container', transitive: true, asymmetric: true };
const edge = (from_id, to_id, record_id, overrides = {}) => ({
  record_id, scope, status: 'verified', valid_from_utc_ms: 100, valid_to_utc_ms: null,
  conclusion: { relation_id: rule.relation_id, direction: rule.direction, from_id, to_id,
    polarity: 'positive', evidence_refs: [`src:${record_id}`], ...overrides.conclusion },
  ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'conclusion')),
});
const minor = edge('钥匙-4', '箱子-17', 'M2');
const major = edge('箱子-17', '厨房-2', 'M1');
const query = { relation_id: rule.relation_id, direction: rule.direction, from_id: '钥匙-4', to_id: '厨房-2' };
const run = (records, overrides = {}) => inferRelation({ scope, as_of_utc_ms: 200, query, records, relation_rules: [rule], ...overrides });

test('relation alone yields the complete ordered path and per-edge provenance', () => {
  const input = [major, minor];
  const before = structuredClone(input);
  const result = run(input);
  assert.equal(result.status, 'derived');
  assert.deepEqual(result.claim, query);
  assert.deepEqual(result.entity_path, ['钥匙-4', '箱子-17', '厨房-2']);
  assert.deepEqual(result.premise_record_ids, ['M2', 'M1']);
  assert.deepEqual(result.steps.map(x => [x.from_id, x.to_id, x.evidence_refs]), [
    ['钥匙-4', '箱子-17', ['src:M2']], ['箱子-17', '厨房-2', ['src:M1']],
  ]);
  assert.deepEqual(result, run([minor, major]));
  assert.deepEqual(input, before);
});

test('same label or nonidentical ID does not join the middle term', () => {
  const result = run([minor, edge('箱子-18', '厨房-2', 'different')]);
  assert.equal(result.status, 'unresolved');
  assert.equal(result.claim, null);
  assert.deepEqual(result.entity_path, []);
});

test('only simultaneous, same-scope, verified and sourced premises can join', () => {
  for (const invalid of [
    { valid_to_utc_ms: 200 }, { valid_from_utc_ms: 201 },
    { status: 'candidate' }, { conclusion: { evidence_refs: [] } },
    { scope: { ...scope, conversation_id: 'other' } },
    { conclusion: { direction: 'container_to_contained' } },
    { conclusion: { relation_id: 'near' } },
  ]) {
    const result = run([minor, edge('箱子-17', '厨房-2', 'bad', invalid)]);
    assert.equal(result.status, 'unresolved', JSON.stringify(invalid));
    assert.deepEqual(result.evidence_refs, []);
  }
  assert.equal(run([minor, major], { relation_rules: [{ ...rule, transitive: false }] }).status, 'not_representable');
});

test('strict cycles and explicit negation of the derived relation are conflicts, not proofs', () => {
  const reverse = edge('箱子-17', '钥匙-4', 'reverse');
  const denial = edge('钥匙-4', '厨房-2', 'denial', { conclusion: { polarity: 'negative' } });
  for (const [bad, conflictKind] of [[reverse, 'strict_cycle'], [denial, 'polarity_conflict']]) {
    const result = run([minor, major, bad]);
    assert.equal(result.status, 'conflict');
    assert.equal(result.claim, null);
    assert(result.conflicts.some(c => c.kind === conflictKind && c.premise_record_ids.includes(bad.record_id)));
  }
  assert.equal(run([minor, major, reverse], { relation_rules: [{ ...rule, asymmetric: false }] }).status, 'derived');
});

test('a contradicted transitive segment within the path cannot authorize the whole claim', () => {
  const end = edge('厨房-2', '房子-1', 'M3');
  const denial = edge('钥匙-4', '厨房-2', 'N1', { conclusion: { polarity: 'negative' } });
  const result = run([minor, major, end, denial], { query: { ...query, to_id: '房子-1' } });
  assert.equal(result.status, 'conflict');
  assert.equal(result.claim, null);
  assert.deepEqual(result.conflicts[0].steps.map(s => [s.record_id, s.polarity]), [
    ['M2', 'positive'], ['M1', 'positive'], ['N1', 'negative'],
  ]);
});

test('direct evidence does not replace a requested transitive proof with an intermediate', () => {
  const direct = edge('钥匙-4', '厨房-2', 'direct');
  assert.equal(run([direct]).status, 'unresolved');
  assert.deepEqual(run([direct, minor, major]).premise_record_ids, ['M2', 'M1']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { selectFocus } from './attention.mjs';
import { buildRecallBroker, mergeRecallBatches } from './recall.mjs';

const scope = { profile_id: 'p', account_id: 'a', conversation_id: 'c' };
const keys = Array.from({ length: 25 }, (_, i) => `f${i.toString().padStart(2, '0')}`);
const candidates = keys.map((sa_id, i) => ({ sa_id, features: [i === 24 ? 'loner' : 'shared'], global_idf: i === 24 ? 200 : i > 1 ? 1 : 2, touched_ms: i }));
const policy = { version: 'eval-attention', aggregate: 'mean', time_order: 'newest', tie_break: 'sa_id_asc' };

test('strict focus ordering uses all candidates and exactly 24 without padding', () => {
  const result = selectFocus(candidates, policy);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.focal.map(x => x.sa_id), [keys[1], keys[0], ...keys.slice(2, 24).reverse()]);
  assert.equal(selectFocus(candidates.slice(0, 23), policy).reason, 'insufficient_focus_candidates');
  assert.equal(selectFocus(candidates, { ...policy, active_capacity: 20 }).reason, 'focus_capacity_unresolved');
  assert.equal(selectFocus(candidates).reason, 'attention_policy_unset');
});

const at = 1_000_000;
const request = (i, term = 'shared') => ({
  scope, beat_id: 'b', turn_id: 't', focus_id: keys[i], sa_id: keys[i], as_of_utc_ms: at, memory_version: 'mem1',
  window_ids: ['W1', 'W2', 'W3'], terms: [term], vector: { [keys[i]]: 1 }, new_chunks: [{ chunk_id: `chunk:${i}`, class: 'R', amount_u: 1 }],
});
const common = { scope, version: 'mem1', window_edges_s: [0, 10, null], stm_origin_ids: ['origA'], scene_mode: 'normalized_strength' };
const moments = [
  { scope, moment_id: 'mA', origin_id: 'origA', occurred_utc_ms: at - 11_000, terms: ['shared', 'shared'], evidence_refs: ['src:A'],
    vector: { f00: 1, f01: 1 }, cred: 1, retention: 1 },
  { scope, moment_id: 'mB', origin_id: 'origB', occurred_utc_ms: at - 10_000, terms: ['shared'], evidence_refs: ['src:B'],
    vector: { f00: 1 }, cred: 1, retention: 1 },
];

test('per-focus broker uses global IDF, half-open windows and original-source dedupe', () => {
  const broker = buildRecallBroker({ ...common, moments });
  const calls = Array.from({ length: 24 }, (_, i) => request(i));
  const batches = calls.map(broker);
  assert.equal(batches.length, 24);
  assert.deepEqual(batches[0].windows.map(w => w.window_id), ['W1', 'W2', 'W3']);
  const first = batches[0].hits.find(x => x.origin_id === 'origA');
  const term = first.recall_path.find(x => x.channel === 'idf');
  assert.equal(term.score, Math.log(2) / Math.sqrt(2));
  assert.deepEqual(term.window_ids, ['W1', 'W3']);
  assert.equal(first.recall_path.filter(x => x.channel === 'scene').length, 1);
  assert.equal(first.contributions[0].chunk_id, 'chunk:0');
  assert.deepEqual(batches[0].hits.find(x => x.origin_id === 'origB').recall_path[0].window_ids, ['W3']);
  const result = mergeRecallBatches(calls, batches);
  assert.equal(result.status, 'ready');
  assert.equal(result.origins.length, 2);
  assert.equal(result.origins.find(x => x.origin_id === 'origA').hits.length, 24);
});

test('missing focus/window and late snapshots are unavailable, never no_evidence', () => {
  const query = request(0, 'absent');
  const emptySnapshot = { ...common, stm_origin_ids: [], moments: [] };
  const missingWindow = buildRecallBroker({ ...emptySnapshot, unavailable_window_ids: ['W3'] })(query);
  assert.equal(missingWindow.status, 'memory_unavailable');
  assert.equal(missingWindow.reason, 'window_incomplete');
  assert.deepEqual(missingWindow.windows.map(w => w.status), ['complete', 'complete', 'unavailable']);
  assert.equal(buildRecallBroker({ ...emptySnapshot, stm_origin_ids: ['stale'] })(query).reason, 'stm_reference_missing');
  assert.equal(mergeRecallBatches([query], [missingWindow]).status, 'memory_unavailable');
  assert.equal(mergeRecallBatches([query], []).status, 'memory_unavailable');
  const empty = buildRecallBroker(emptySnapshot)(query);
  assert.equal(mergeRecallBatches([query], [{ ...empty, beat_id: 'stale' }]).status, 'memory_unavailable');
  assert.equal(mergeRecallBatches([query], [empty]).status, 'no_evidence');
  assert.equal(buildRecallBroker({ ...common, scene_mode: null, moments })(query).status, 'memory_unavailable');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { advancePool, addCues, settleExpectations, expandAssociations } from './pool.mjs';
const R = { chunk_id: 'r', sa_id: 's', class: 'R', amount_u: 1, origin_ref: { raw_ref: 'src' }, touched_ms: 0, eligible_beat: 'b0' };

test('deferred V moves eligibility, does not add inventory twice; caps apply per SA', () => {
  const old = [{ ...R, class: 'V', eligible_beat: null, deferred: true }];
  const one = advancePool(old, 4_000, 4, 'b1');
  assert.equal(one[0].amount_u, .5);
  assert.equal(one[0].eligible_beat, 'b1');
  const two = advancePool(one, 8_000, 4, 'b2');
  assert.deepEqual(two.map(c => [c.amount_u, c.eligible_beat]), [[.25, null]]);
  const huge = Array.from({ length: 20 }, (_, i) => ({ ...R, amount_u: 2, chunk_id: `c${i}` }));
  assert.equal(addCues([], huge).length, 16);
  assert.equal(addCues([], huge).reduce((n, c) => n + c.amount_u, 0), 4);
});

test('recall expands only versioned same-origin shares, next beat V and later observations stay separate', () => {
  const refs = { scope: { profile_id: 'p', account_id: 'a', conversation_id: 'c' }, turn_id: 't', beat_id: 'b', now_ms: 100 };
  const hit = { origin_id: 'm', evidence_refs: ['src:m'], contributions: [{ chunk_id: 'r', class: 'R', amount_u: .5 }], next_edges: [
    { edge_id: 'a', purpose: 'association', target_sa_id: 'r2', lag_ms: 500, share: .5 },
    { edge_id: 'b', purpose: 'expectation', match_key: 'ack', channel: 'operation', lag_ms: 500, share: .5 },
  ] };
  const out = expandAssociations(refs, [{ hits: [hit] }], [R]);
  assert.equal(out.chunks.length, 1);
  assert.equal(out.chunks[0].class, 'V');
  assert.equal(out.chunks[0].deferred, true);
  assert.equal(out.expects.length, 1);
  assert.equal(out.expects[0].target_ms, 600);
  assert.equal(expandAssociations(refs, [{ hits: [hit, hit] }], [R]).chunks[0].amount_u, out.chunks[0].amount_u);
});

test('settles only the named chunk after correlated, verified observation; no debit on missing watermark', () => {
  const scope = { profile_id: 'p', account_id: 'a', conversation_id: 'c' };
  const expect = { expect_id: 'x', scope, turn_id: 't', match_key: 'a', channel: 'v', target_ms: 900, window_ms: 100,
    remaining_v: .45, principal_u: 1, rho: 1, shares: [{ chunk_id: 'r', share: 1 }] };
  const obs = { event_id: 'o', kind: 'observation', trust: 'host', scope, turn_id: 't', received_ms: 1000,
    payload: { match_key: 'a', channel: 'v', amount_u: .9, evidence_ref: 'obs:1' } };
  const args = { chunks: [R, { ...R, chunk_id: 'later' }], expects: [expect], events: [obs], now_ms: 1001 };
  const matched = settleExpectations(args);
  assert.equal(matched.resolutions[0].status, 'matched');
  assert.deepEqual(matched.chunks.map(c => c.amount_u), [0, 1]);
  const waiting = settleExpectations({ ...args, events: [] });
  assert.equal(waiting.expects.length, 1);
  assert.equal(waiting.chunks[0].amount_u, 1);
  const dropped = settleExpectations({ ...args, events: [], watermark: { disconnected_channels: ['v'] } });
  assert.equal(dropped.resolutions[0].status, 'unobserved');
  assert.equal(dropped.chunks[0].amount_u, 1);
});

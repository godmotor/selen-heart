import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NATIVE_FEELINGS,
  createFeelingState,
  advanceFeelingState,
  exportFeelingState,
  importFeelingState,
} from './feelings.mjs';

const body = (overrides = {}, sampled_at_ms = 1_000, fresh_until_ms = 10_000) => ({
  version: 1,
  sampled_at_ms,
  fresh_until_ms,
  fields: {
    arousal: { status: 'unavailable' },
    energy: { status: 'unavailable' },
    hunger: { status: 'unavailable' },
    stamina: { status: 'unavailable' },
    sleep_pressure: { status: 'unavailable' },
    sleep_stage: { status: 'unavailable' },
    ...overrides,
  },
});

test('cold start has exactly nine labels and no fabricated body measurements', () => {
  const state = createFeelingState({ at_ms: 1_000 });
  assert.deepEqual(NATIVE_FEELINGS, ['惊', '违和', '合理', '低把握', '期待', '压力', '未闭合', '逻辑通顺', '逻辑不痛']);
  assert.equal(state.valence, 0);
  for (const label of NATIVE_FEELINGS) assert.equal(state.feelings[label].status, 'unresolved');
  for (const field of Object.values(state.body.fields)) assert.equal(field.status, 'unavailable');
});

test('body readings preserve valid zero and categorical stage without coercion', () => {
  const state = advanceFeelingState(createFeelingState({ at_ms: 0 }), {
    now_ms: 1_000,
    body_snapshot: body({
      arousal: { status: 'available', value: 0, source_ref: 'sensor:arousal' },
      sleep_stage: { status: 'available', value: 'N2', source_ref: 'sensor:sleep-stage' },
    }),
  });
  assert.deepEqual(state.body.fields.arousal, { status: 'available', value: 0, source_ref: 'sensor:arousal' });
  assert.deepEqual(state.body.fields.sleep_stage, { status: 'available', value: 'N2', source_ref: 'sensor:sleep-stage' });
});

test('awake and sleep pressure follow the authored half-life updates', () => {
  const initial = createFeelingState({ at_ms: 0, sleep_pressure: { status: 'available', value: 0.5, source_ref: 'scheduler:1', sampled_at_ms: 0, fresh_until_ms: 10_000_000 } });
  const awake = advanceFeelingState(initial, { now_ms: 3_600_000, body_snapshot: body({ sleep_stage: { status: 'available', value: 'awake', source_ref: 'sensor:sleep-stage' } }, 3_600_000, 3_610_000) });
  assert.ok(Math.abs(awake.sleep.pressure.value - (1 - 0.5 * 2 ** (-1 / 16))) < 1e-12);
  const asleep = advanceFeelingState(awake, { now_ms: 7_200_000, body_snapshot: body({ sleep_stage: { status: 'available', value: 'N2', source_ref: 'sensor:sleep-stage' } }, 7_200_000, 7_210_000) });
  assert.ok(Math.abs(asleep.sleep.pressure.value - awake.sleep.pressure.value * 2 ** (-1 / 4)) < 1e-12);
});

test('mood decays toward neutral and a sourced event applies at most once', () => {
  const initial = { ...createFeelingState({ at_ms: 0 }), valence: -0.6 };
  const event = { event_id: 'appraisal:1', at_ms: 600_000, signed_delta: 0.2, direction: 'positive', scope: 'private:u1', source_ref: 'input:1', evidence_refs: ['span:1'] };
  const next = advanceFeelingState(initial, { now_ms: 600_000, body_snapshot: body(), valuation_events: [event] });
  assert.ok(Math.abs(next.valence + 0.1) < 1e-12);
  const duplicate = advanceFeelingState(next, { now_ms: 600_000, body_snapshot: body(), valuation_events: [event] });
  assert.ok(Math.abs(duplicate.valence + 0.1) < 1e-12);
  assert.equal(duplicate.seen_event_ids.length, 1);
});

test('unsourced and ambiguous valuation events do not change mood', () => {
  const initial = { ...createFeelingState({ at_ms: 0 }), valence: 0.2 };
  const next = advanceFeelingState(initial, {
    now_ms: 1_000,
    body_snapshot: body(),
    valuation_events: [
      { event_id: 'e1', at_ms: 1_000, signed_delta: -0.2, direction: 'negative', scope: 's1', evidence_refs: [] },
      { event_id: 'e2', at_ms: 1_000, signed_delta: -0.2, direction: 'uncertain', scope: 's1', source_ref: 'input:2', evidence_refs: ['span:2'] },
    ],
  });
  assert.ok(Math.abs(next.valence - 0.2 * 2 ** (-1_000 / 600_000)) < 1e-12);
  assert.equal(next.seen_event_ids.length, 0);
});

test('surprise is an observed readout, not a danger verdict', () => {
  const state = createFeelingState({ at_ms: 0 });
  const next = advanceFeelingState(state, {
    now_ms: 1_000,
    body_snapshot: body(),
    novelty: { dR: 0.4, confidence: 0.25, source_ref: 'input:3', evidence_refs: ['span:3'] },
  });
  assert.equal(next.feelings['惊'].status, 'observed');
  assert.ok(Math.abs(next.feelings['惊'].value - 0.3) < 1e-12);
  assert.equal(next.feelings['违和'].status, 'unresolved');
});

test('only an evidenced relation conflict can produce discord', () => {
  const state = createFeelingState({ at_ms: 0 });
  const next = advanceFeelingState(state, {
    now_ms: 1_000,
    body_snapshot: body(),
    scope: 's1',
    relation_conflicts: [{ status: 'verified_conflict', scope: 's1', valid_at_ms: 500, rule_ref: 'rule:1', evidence_refs: ['edge:1', 'edge:2'] }],
  }, { verifyConflict: (conflict, context) => conflict.rule_ref === 'rule:1' && conflict.scope === context.scope });
  assert.equal(next.feelings['违和'].status, 'observed');
  assert.deepEqual(next.feelings['违和'].evidence_refs, ['edge:1', 'edge:2']);
  const unsupported = advanceFeelingState(state, {
    now_ms: 1_000,
    body_snapshot: body(),
    relation_conflicts: [{ status: 'conflict', scope: 's1', valid_at_ms: 500, evidence_refs: ['edge:1'] }],
  });
  assert.equal(unsupported.feelings['违和'].status, 'unresolved');
});

test('a conflict requires a registered-rule verifier and matching scope', () => {
  const state = createFeelingState({ at_ms: 0 });
  const conflict = { status: 'verified_conflict', scope: 's2', valid_at_ms: 500, rule_ref: 'rule:invented', evidence_refs: ['edge:1', 'edge:2'] };
  const next = advanceFeelingState(state, {
    now_ms: 1_000, body_snapshot: body(), scope: 's1', relation_conflicts: [conflict],
  }, { verifyConflict: () => true });
  assert.equal(next.feelings['违和'].status, 'unresolved');
  const withoutVerifier = advanceFeelingState(state, {
    now_ms: 1_000, body_snapshot: body(), scope: 's2', relation_conflicts: [conflict],
  });
  assert.equal(withoutVerifier.feelings['违和'].status, 'unresolved');
});

test('logical coherence requires an evidenced adjudication and closed slots', () => {
  const state = createFeelingState({ at_ms: 0 });
  const next = advanceFeelingState(state, {
    now_ms: 1_000,
    body_snapshot: body(),
    adjudication: { status: 'resolved', remaining_relations_verified: true, unresolved_slots: [], source_ref: 'review:1', evidence_refs: ['edge:3'] },
  });
  assert.equal(next.feelings['逻辑通顺'].status, 'observed');
  const open = advanceFeelingState(state, {
    now_ms: 1_000,
    body_snapshot: body(),
    adjudication: { status: 'resolved', remaining_relations_verified: true, unresolved_slots: ['slot:x'], source_ref: 'review:1', evidence_refs: ['edge:3'] },
  });
  assert.equal(open.feelings['逻辑通顺'].status, 'unresolved');
});

test('pressure only passes through a fresh sourced body or scheduler reading', () => {
  const state = createFeelingState({ at_ms: 0 });
  const next = advanceFeelingState(state, {
    now_ms: 2_000,
    body_snapshot: body(),
    pressure_reading: { status: 'available', value: 0.7, sampled_at_ms: 1_000, fresh_until_ms: 10_000, source_ref: 'sensor:pressure' },
  });
  assert.equal(next.feelings['压力'].status, 'observed');
  assert.equal(next.feelings['压力'].value, 0.7);
  const stale = advanceFeelingState(state, {
    now_ms: 20_000,
    body_snapshot: body({}, 1_000, 10_000),
    pressure_reading: { status: 'available', value: 0.7, sampled_at_ms: 1_000, fresh_until_ms: 10_000, source_ref: 'sensor:pressure' },
  });
  assert.equal(stale.feelings['压力'].status, 'unresolved');
});

test('sleep entry requires schedule, threshold, wake hold completion, and no pending turn', () => {
  const seed = createFeelingState({ at_ms: 0, sleep_pressure: { status: 'available', value: 0.8, source_ref: 'scheduler:1', sampled_at_ms: 0, fresh_until_ms: 100_000 } });
  const blocked = advanceFeelingState(seed, { now_ms: 30_000, body_snapshot: body({ sleep_stage: { status: 'available', value: 'awake', source_ref: 'sensor:sleep-stage' } }, 30_000, 40_000), sleep_window_open: true, direct_turn_pending: true });
  assert.equal(blocked.sleep.mode, 'awake');
  const noWindow = advanceFeelingState(seed, { now_ms: 30_000, body_snapshot: body({}, 30_000, 40_000), sleep_window_open: false, direct_turn_pending: false });
  assert.equal(noWindow.sleep.mode, 'awake');
  const entered = advanceFeelingState(seed, { now_ms: 30_000, body_snapshot: body({ sleep_stage: { status: 'available', value: 'awake', source_ref: 'sensor:sleep-stage' } }, 30_000, 40_000), sleep_window_open: true, direct_turn_pending: false });
  assert.equal(entered.sleep.mode, 'asleep');
});

test('explicit wake holds awake for sixty seconds and missing schedule never self-sleeps', () => {
  const seed = createFeelingState({ at_ms: 0, sleep_pressure: { status: 'available', value: 0.9, source_ref: 'scheduler:1', sampled_at_ms: 0, fresh_until_ms: 200_000 } });
  const noSchedule = advanceFeelingState(seed, { now_ms: 1_000, body_snapshot: body(), direct_turn_pending: false });
  assert.equal(noSchedule.sleep.mode, 'awake');
  const woke = advanceFeelingState({ ...seed, sleep: { ...seed.sleep, mode: 'asleep', awake_until_ms: null } }, { now_ms: 10_000, body_snapshot: body({}, 10_000, 80_000), explicit_wake: true, sleep_window_open: true });
  assert.equal(woke.sleep.mode, 'awake');
  assert.equal(woke.sleep.awake_until_ms, 70_000);
  const held = advanceFeelingState(woke, { now_ms: 20_000, body_snapshot: body({ sleep_stage: { status: 'available', value: 'awake', source_ref: 'sensor:sleep-stage' } }, 20_000, 80_000), sleep_window_open: true, direct_turn_pending: false });
  assert.equal(held.sleep.mode, 'awake');
});

test('freshness states remain distinct and only this beat observations are exposed', () => {
  const state = createFeelingState({ at_ms: 0 });
  const observed = advanceFeelingState(state, {
    now_ms: 2_000,
    body_snapshot: body(),
    novelty: { dR: 0.4, confidence: 0.25, source_ref: 'input:1', evidence_refs: ['span:1'] },
  });
  const next = advanceFeelingState(observed, { now_ms: 3_000, body_snapshot: body({}, 3_000, 10_000) });
  assert.equal(next.feelings['惊'].status, 'unresolved');
  assert.equal(next.body.fields.arousal.status, 'unavailable');
  const stale = advanceFeelingState(state, { now_ms: 20_000, body_snapshot: body({ arousal: { status: 'available', value: 0.5, source_ref: 'sensor:arousal' } }, 1_000, 10_000) });
  assert.equal(stale.body.fields.arousal.status, 'stale');
  assert.equal(stale.feelings['压力'].status, 'unresolved');
});

test('fresh categorical sleep stage drives sleep-pressure updates without coercion', () => {
  const initial = createFeelingState({ at_ms: 0, sleep_pressure: { status: 'available', value: 0.5, source_ref: 'scheduler:1', sampled_at_ms: 0, fresh_until_ms: 10_000_000 } });
  const next = advanceFeelingState(initial, {
    now_ms: 3_600_000,
    body_snapshot: body({ sleep_stage: { status: 'available', value: 'N2', source_ref: 'sensor:sleep-stage' } }, 3_600_000, 3_610_000),
  });
  assert.ok(Math.abs(next.sleep.pressure.value - 0.5 * 2 ** (-1 / 4)) < 1e-12);
  assert.equal(next.sleep.pressure.update_stage, 'asleep');
});

test('repeated stale sleep-pressure samples do not reset elapsed model updates', () => {
  const initial = createFeelingState({ at_ms: 0, sleep_pressure: { status: 'available', value: 0.5, source_ref: 'sensor:sleep-pressure', sampled_at_ms: 0, fresh_until_ms: 10_000_000 } });
  const first = advanceFeelingState(initial, {
    now_ms: 3_600_000,
    body_snapshot: body({ sleep_stage: { status: 'available', value: 'awake', source_ref: 'sensor:sleep-stage' } }, 3_600_000, 3_610_000),
    sleep_pressure_reading: { status: 'available', value: 0.5, source_ref: 'sensor:sleep-pressure', sampled_at_ms: 0, fresh_until_ms: 10_000_000 },
  });
  const second = advanceFeelingState(first, {
    now_ms: 7_200_000,
    body_snapshot: body({ sleep_stage: { status: 'available', value: 'awake', source_ref: 'sensor:sleep-stage' } }, 7_200_000, 7_210_000),
    sleep_pressure_reading: { status: 'available', value: 0.5, source_ref: 'sensor:sleep-pressure', sampled_at_ms: 0, fresh_until_ms: 10_000_000 },
  });
  const once = 1 - 0.5 * 2 ** (-1 / 16);
  const twice = 1 - (1 - once) * 2 ** (-1 / 16);
  assert.ok(Math.abs(second.sleep.pressure.value - twice) < 1e-12);
});

test('state export/import preserves exact deterministic state', () => {
  const state = advanceFeelingState(createFeelingState({ at_ms: 0 }), {
    now_ms: 1_000,
    body_snapshot: body(),
    novelty: { dR: 0.3, confidence: 0.5, source_ref: 'input:4', evidence_refs: ['span:4'] },
  });
  assert.deepEqual(importFeelingState(exportFeelingState(state)), state);
});

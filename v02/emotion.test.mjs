import test from 'node:test';
import assert from 'node:assert/strict';
import { EMOTION_VERSION, createEmotionLedger, advanceEmotionLedger } from './emotion.mjs';
import { VERSION, createState, createOfflineHeart } from './index.mjs';

const profile_id = 'selen-test';
const baseLedger = ({ goals = ['repair-old-record'] } = {}) => createEmotionLedger({
  profile_id, as_of_utc_ms: 1_000, goal_ids: goals,
});
const appraisal = (overrides = {}) => ({
  appraisal_id: 'app:e01:own-success',
  event_id: 'event:e01:own-success',
  event_kind: 'goal_outcome',
  status: 'verified',
  target_profile_id: profile_id,
  source_actor_id: 'actor:friend-a',
  goal_id: 'repair-old-record',
  goal_relation: 'supports',
  direction: 'positive',
  occurred_utc_ms: 1_100,
  evidence_refs: ['fixture:e01:source'],
  ...overrides,
});

test('E01: own-goal progress records a positive direction; unrelated success does not', () => {
  const before = baseLedger();
  const own = advanceEmotionLedger(before, { as_of_utc_ms: 1_200, appraisals: [appraisal()] });
  assert.equal(own.status, 'committed');
  assert.deepEqual(own.trace.positive_updates, ['app:e01:own-success']);
  assert.deepEqual(own.trace.negative_updates, []);

  const unrelated = advanceEmotionLedger(before, { as_of_utc_ms: 1_200, appraisals: [appraisal({
    appraisal_id: 'app:e01:other-success',
    event_id: 'event:e01:other-success',
    goal_id: 'other-person-goal',
    goal_relation: 'unrelated',
    evidence_refs: ['fixture:e01:other-source'],
  })] });
  assert.deepEqual(unrelated.trace.positive_updates, []);
  assert.equal(unrelated.next_state.appraisal_ledger.length, 0);
  assert.equal(unrelated.trace.ignored[0].reason, 'goal_not_self_relevant');
});

test('the heart derives goal-outcome direction from the verified goal relation, not a teacher-supplied sign', () => {
  const supported = appraisal();
  delete supported.direction;
  const blocked = {
    ...supported, appraisal_id: 'app:blocked', event_id: 'event:blocked',
    goal_relation: 'blocks', evidence_refs: ['fixture:block'],
  };
  const opposite = {
    ...supported, appraisal_id: 'app:conflict', event_id: 'event:conflict', direction: 'negative',
  };
  const result = advanceEmotionLedger(baseLedger(), {
    as_of_utc_ms: 1_200, appraisals: [supported, blocked, opposite],
  });
  assert.deepEqual(result.trace.positive_updates, [supported.appraisal_id]);
  assert.deepEqual(result.trace.negative_updates, [blocked.appraisal_id]);
  assert.deepEqual(result.trace.ignored, [{ appraisal_id: opposite.appraisal_id, reason: 'goal_direction_conflict' }]);
  assert.deepEqual(result.next_state.appraisal_ledger.map(x => [x.goal_id, x.goal_relation, x.evidence_refs]), [
    [supported.goal_id, 'supports', supported.evidence_refs],
    [blocked.goal_id, 'blocks', blocked.evidence_refs],
  ]);
});

test('E03: trigger provenance is profile-scoped and not reassigned to a later recipient', () => {
  const first = advanceEmotionLedger(baseLedger({ goals: [] }), { as_of_utc_ms: 1_200, appraisals: [appraisal({
    appraisal_id: 'app:e03:anger', event_id: 'event:e03:mockery', event_kind: 'interaction',
    goal_id: null, goal_relation: null, direction: 'negative', source_actor_id: 'actor:offender-a',
    evidence_refs: ['fixture:e03:mockery'],
  })] });
  assert.equal(first.status, 'committed');
  assert.deepEqual(first.trace.negative_updates, ['app:e03:anger']);

  const laterConversation = advanceEmotionLedger(first.next_state, { as_of_utc_ms: 2_000, appraisals: [] });
  assert.equal(laterConversation.next_state.profile_id, profile_id);
  assert.equal(laterConversation.next_state.appraisal_ledger.length, 1);
  assert.equal(laterConversation.next_state.appraisal_ledger[0].source_actor_id, 'actor:offender-a');
  assert.equal(Object.hasOwn(laterConversation.next_state, 'conversation_id'), false);
  assert.equal(Object.hasOwn(laterConversation.next_state, 'recipient_id'), false);
});

test('E04: apology appraisal and verified goal-repair receipt are separate', () => {
  const before = baseLedger();
  const apologyOnly = advanceEmotionLedger(before, { as_of_utc_ms: 1_300, appraisals: [appraisal({
    appraisal_id: 'app:e04:apology', event_id: 'event:e04:apology', event_kind: 'apology',
    goal_relation: null, evidence_refs: ['fixture:e04:apology-turn'],
  })] });
  assert.equal(apologyOnly.next_state.goals[0].status, 'open');
  assert.equal(apologyOnly.next_state.repair_ledger.length, 0);
  assert.deepEqual(apologyOnly.trace.positive_updates, ['app:e04:apology']);

  const repaired = advanceEmotionLedger(apologyOnly.next_state, { as_of_utc_ms: 1_500, appraisals: [], repair_receipts: [{
    receipt_id: 'receipt:e04:restore', goal_id: 'repair-old-record', status: 'verified',
    received_utc_ms: 1_400, evidence_refs: ['fixture:e04:restore-receipt'],
  }] });
  assert.equal(repaired.next_state.goals[0].status, 'repaired');
  assert.equal(repaired.next_state.appraisal_ledger.length, 1);
  assert.deepEqual(repaired.trace.repair_updates, ['repair-old-record']);
});

test('E02: time-only advancement does not invent an intensity decay or half-life', () => {
  const first = advanceEmotionLedger(baseLedger({ goals: [] }), { as_of_utc_ms: 1_200, appraisals: [appraisal({
    appraisal_id: 'app:e02:negative', event_id: 'event:e02:negative', event_kind: 'interaction',
    goal_id: null, goal_relation: null, direction: 'negative', evidence_refs: ['fixture:e02:source'],
  })] });
  let current = first.next_state;
  for (let i = 1; i <= 20; i += 1) {
    const result = advanceEmotionLedger(current, { as_of_utc_ms: 1_200 + i * 200, appraisals: [] });
    assert.equal(result.status, 'committed');
    assert.equal(result.trace.time_course_status, 'not_configured');
    assert.equal(result.trace.intensity_status, 'not_configured');
    current = result.next_state;
  }
  assert.equal(current.appraisal_ledger.length, 1);
});

test('replaying the same event is idempotent', () => {
  const first = advanceEmotionLedger(baseLedger(), { as_of_utc_ms: 1_200, appraisals: [appraisal()] });
  const second = advanceEmotionLedger(first.next_state, { as_of_utc_ms: 1_400, appraisals: [appraisal({
    occurred_utc_ms: 1_300,
  })] });
  assert.equal(second.next_state.appraisal_ledger.length, 1);
  assert.deepEqual(second.trace.positive_updates, []);
  assert.equal(second.trace.ignored[0].reason, 'duplicate_event');
});

test('the optional profile-level ledger flows through the offline heart without entering conversation state', async () => {
  const scope = { profile_id, account_id: 'offline', conversation_id: 'thread-a' };
  const previous = createState({ scope, clock_epoch: 'epoch-1', now_ms: 0 });
  const result = await createOfflineHeart({ version: 'emotion-test' }).step(previous, {
    schema_version: VERSION,
    scope,
    clock_epoch: 'epoch-1',
    beat_id: 'beat-1',
    now_ms: 200,
    as_of_utc_ms: 1_200,
    queue_watermark: { complete: true },
    events: [],
    profile_emotion: {
      state: baseLedger(),
      appraisals: [appraisal()],
      repair_receipts: [],
    },
  });
  assert.equal(result.status, 'committed', result.reason);
  assert.equal(result.trace.feel.emotion.status, 'direction_only');
  assert.equal(result.next_profile_emotion.schema_version, EMOTION_VERSION);
  assert.deepEqual(result.next_profile_emotion.appraisal_ledger.map(x => x.appraisal_id), ['app:e01:own-success']);
  assert.equal(Object.hasOwn(result.next_state, 'profile_emotion'), false);

  const withoutEmotion = await createOfflineHeart({ version: 'emotion-test' }).step(previous, {
    schema_version: VERSION, scope, clock_epoch: 'epoch-1', beat_id: 'beat-1', now_ms: 200,
    as_of_utc_ms: 1_200, queue_watermark: { complete: true }, events: [],
  });
  assert.deepEqual(result.next_state, withoutEmotion.next_state);
  assert.deepEqual(result.routes, withoutEmotion.routes);
});

test('an unverified or evidence-free appraisal cannot update the profile ledger', () => {
  const before = baseLedger();
  const result = advanceEmotionLedger(before, { as_of_utc_ms: 1_200, appraisals: [
    appraisal({ status: 'unverified' }),
    appraisal({ appraisal_id: 'app:no-evidence', event_id: 'event:no-evidence', evidence_refs: [] }),
  ] });
  assert.equal(result.next_state.appraisal_ledger.length, 0);
  assert.deepEqual(result.trace.positive_updates, []);
  assert.deepEqual(result.trace.ignored.map(x => x.reason), ['appraisal_not_verified', 'appraisal_evidence_missing']);
});

test('a profile-scoped state for another character is rejected by the offline heart', async () => {
  const scope = { profile_id, account_id: 'offline', conversation_id: 'thread-a' };
  const previous = createState({ scope, clock_epoch: 'epoch-1', now_ms: 0 });
  const otherState = createEmotionLedger({ profile_id: 'other-profile', as_of_utc_ms: 1_000, goal_ids: ['repair-old-record'] });
  const result = await createOfflineHeart({ version: 'emotion-test' }).step(previous, {
    schema_version: VERSION, scope, clock_epoch: 'epoch-1', beat_id: 'beat-1', now_ms: 200,
    as_of_utc_ms: 1_200, queue_watermark: { complete: true }, events: [],
    profile_emotion: { state: otherState, appraisals: [appraisal({ target_profile_id: 'other-profile' })], repair_receipts: [] },
  });
  assert.equal(result.status, 'committed', result.reason);
  assert.equal(result.trace.feel.emotion.status, 'unavailable');
  assert.equal(result.trace.feel.emotion.reason, 'profile_scope_mismatch');
  assert.equal(Object.hasOwn(result, 'next_profile_emotion'), false);
});

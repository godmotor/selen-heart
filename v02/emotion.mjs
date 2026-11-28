import { id, ms, refs } from './contracts.mjs';

export const EMOTION_VERSION = 'selen-heart-emotion/0.1';
const DIRECTIONS = new Set(['positive', 'negative', 'neutral', 'unresolved']);
const EVENT_KINDS = new Set(['goal_outcome', 'apology', 'interaction', 'other']);
const GOAL_DIRECTIONS = new Map([['supports', 'positive'], ['blocks', 'negative']]);
const GOAL_RELATIONS = new Set([...GOAL_DIRECTIONS.keys(), 'unrelated', 'unknown']);
const emptyTrace = status => ({
  status,
  positive_updates: [],
  negative_updates: [],
  repair_updates: [],
  ignored: [],
  intensity_status: 'not_configured',
  time_course_status: 'not_configured',
});
const unavailable = reason => ({ status: 'unavailable', reason, trace: { ...emptyTrace('unavailable'), reason } });
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function validGoal(goal) {
  return plainObject(goal) && id(goal.goal_id) && ['open', 'repaired'].includes(goal.status) &&
    Array.isArray(goal.repair_receipt_ids) && goal.repair_receipt_ids.every(id);
}

function validStoredAppraisal(item, profile_id) {
  return plainObject(item) && id(item.appraisal_id) && id(item.event_id) && EVENT_KINDS.has(item.event_kind) &&
    DIRECTIONS.has(item.direction) && item.direction !== 'neutral' && item.direction !== 'unresolved' &&
    item.target_profile_id === profile_id && (item.source_actor_id === null || id(item.source_actor_id)) &&
    (item.goal_id === null || id(item.goal_id)) && (item.focus_id === null || id(item.focus_id)) &&
    (item.goal_relation == null || GOAL_RELATIONS.has(item.goal_relation)) &&
    ms(item.occurred_utc_ms) && refs(item.evidence_refs);
}

function validStoredReceipt(item) {
  return plainObject(item) && id(item.receipt_id) && id(item.goal_id) && ms(item.received_utc_ms) &&
    refs(item.evidence_refs);
}

function validLedger(state) {
  return plainObject(state) && state.schema_version === EMOTION_VERSION && id(state.profile_id) &&
    ms(state.updated_utc_ms) && Array.isArray(state.goals) && state.goals.every(validGoal) &&
    new Set(state.goals.map(x => x.goal_id)).size === state.goals.length &&
    Array.isArray(state.appraisal_ledger) && state.appraisal_ledger.every(x => validStoredAppraisal(x, state.profile_id)) &&
    new Set(state.appraisal_ledger.map(x => x.event_id)).size === state.appraisal_ledger.length &&
    Array.isArray(state.repair_ledger) && state.repair_ledger.every(validStoredReceipt) &&
    new Set(state.repair_ledger.map(x => x.receipt_id)).size === state.repair_ledger.length;
}

export function createEmotionLedger({ profile_id, as_of_utc_ms = 0, goal_ids = [] } = {}) {
  if (!id(profile_id) || !ms(as_of_utc_ms) || !Array.isArray(goal_ids) ||
      !goal_ids.every(id) || new Set(goal_ids).size !== goal_ids.length) {
    throw new TypeError('Invalid profile emotion ledger seed');
  }
  return {
    schema_version: EMOTION_VERSION,
    profile_id,
    updated_utc_ms: as_of_utc_ms,
    goals: goal_ids.map(goal_id => ({ goal_id, status: 'open', repair_receipt_ids: [] })),
    appraisal_ledger: [],
    repair_ledger: [],
  };
}

function appraisalProblem(item, state, as_of_utc_ms) {
  const goalOutcome = item?.event_kind === 'goal_outcome';
  if (!plainObject(item) || !id(item.appraisal_id) || !id(item.event_id) ||
      !id(item.target_profile_id) || !EVENT_KINDS.has(item.event_kind) ||
      (!DIRECTIONS.has(item.direction) && !(goalOutcome && item.direction === undefined)) ||
      !ms(item.occurred_utc_ms) || item.occurred_utc_ms > as_of_utc_ms ||
      (item.source_actor_id != null && !id(item.source_actor_id)) ||
      (item.focus_id != null && !id(item.focus_id)) ||
      (item.goal_id != null && !id(item.goal_id)) ||
      (item.goal_relation != null && !GOAL_RELATIONS.has(item.goal_relation)) ||
      !Array.isArray(item.evidence_refs) || !item.evidence_refs.every(id)) return 'invalid_appraisal';
  if (item.status !== 'verified') return 'appraisal_not_verified';
  if (item.target_profile_id !== state.profile_id) return 'not_this_profile';
  if (item.direction === 'neutral' || item.direction === 'unresolved') return 'no_directional_update';
  if (!refs(item.evidence_refs)) return 'appraisal_evidence_missing';
  if (item.goal_id != null && !state.goals.some(x => x.goal_id === item.goal_id)) return 'goal_not_self_relevant';
  if (item.goal_relation === 'unrelated' || item.goal_relation === 'unknown') return 'goal_not_self_relevant';
  if (goalOutcome) {
    const expected = GOAL_DIRECTIONS.get(item.goal_relation);
    if (item.goal_id == null || !expected) return 'goal_appraisal_unresolved';
    if (item.direction !== undefined && item.direction !== expected) return 'goal_direction_conflict';
  }
  if (state.appraisal_ledger.some(x => x.event_id === item.event_id)) return 'duplicate_event';
  return null;
}

function receiptProblem(receipt, state, as_of_utc_ms) {
  if (!plainObject(receipt) || !id(receipt.receipt_id) || !id(receipt.goal_id) ||
      !['verified', 'claimed', 'unverified'].includes(receipt.status) ||
      !ms(receipt.received_utc_ms) || receipt.received_utc_ms > as_of_utc_ms ||
      !Array.isArray(receipt.evidence_refs) || !receipt.evidence_refs.every(id)) return 'invalid_repair_receipt';
  if (receipt.status !== 'verified') return 'repair_not_verified';
  if (!refs(receipt.evidence_refs)) return 'repair_evidence_missing';
  if (!state.goals.some(x => x.goal_id === receipt.goal_id)) return 'goal_not_self_relevant';
  if (state.repair_ledger.some(x => x.receipt_id === receipt.receipt_id)) return 'duplicate_receipt';
  return null;
}

// This is a profile-level evidence ledger, not a calibrated intensity or decay model.
// The host must independently verify teacher appraisals and repair receipts before passing them.
export function advanceEmotionLedger(previous, { as_of_utc_ms, appraisals = [], repair_receipts = [] } = {}) {
  if (!validLedger(previous)) return unavailable('invalid_previous_emotion_state');
  if (!ms(as_of_utc_ms) || as_of_utc_ms < previous.updated_utc_ms) return unavailable('emotion_clock_regressed');
  if (!Array.isArray(appraisals) || !Array.isArray(repair_receipts)) return unavailable('invalid_emotion_inputs');

  let next;
  try {
    next = structuredClone(previous);
  } catch {
    return unavailable('emotion_state_not_json');
  }
  const trace = emptyTrace('direction_only');
  for (const item of appraisals) {
    const problem = appraisalProblem(item, next, as_of_utc_ms);
    if (problem) {
      trace.ignored.push({ appraisal_id: id(item?.appraisal_id) ? item.appraisal_id : null, reason: problem });
      continue;
    }
    const direction = item.event_kind === 'goal_outcome' ? GOAL_DIRECTIONS.get(item.goal_relation) : item.direction;
    const accepted = {
      appraisal_id: item.appraisal_id,
      event_id: item.event_id,
      event_kind: item.event_kind,
      direction,
      target_profile_id: item.target_profile_id,
      source_actor_id: item.source_actor_id ?? null,
      goal_id: item.goal_id ?? null,
      goal_relation: item.goal_relation ?? null,
      focus_id: item.focus_id ?? null,
      occurred_utc_ms: item.occurred_utc_ms,
      evidence_refs: [...item.evidence_refs],
    };
    next.appraisal_ledger.push(accepted);
    trace[`${direction}_updates`].push(item.appraisal_id);
  }

  for (const receipt of repair_receipts) {
    const problem = receiptProblem(receipt, next, as_of_utc_ms);
    if (problem) {
      trace.ignored.push({ receipt_id: id(receipt?.receipt_id) ? receipt.receipt_id : null, reason: problem });
      continue;
    }
    next.repair_ledger.push({
      receipt_id: receipt.receipt_id,
      goal_id: receipt.goal_id,
      received_utc_ms: receipt.received_utc_ms,
      evidence_refs: [...receipt.evidence_refs],
    });
    const goal = next.goals.find(x => x.goal_id === receipt.goal_id);
    goal.status = 'repaired';
    goal.repair_receipt_ids = [...new Set([...goal.repair_receipt_ids, receipt.receipt_id])];
    trace.repair_updates.push(receipt.goal_id);
  }

  next.updated_utc_ms = as_of_utc_ms;
  return { status: 'committed', next_state: next, trace };
}

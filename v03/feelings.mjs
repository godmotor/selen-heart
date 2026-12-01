export const NATIVE_FEELINGS = Object.freeze([
  '惊', '违和', '合理', '低把握', '期待', '压力', '未闭合', '逻辑通顺', '逻辑不痛',
]);

export const FEELING_STATE_VERSION = 1;
export const VALENCE_HALF_LIFE_MS = 10 * 60 * 1000;
export const MAX_EVENT_DELTA = 0.20;
export const SLEEP_ENTRY_THRESHOLD = 0.67;
export const SLEEP_EXIT_THRESHOLD = 0.25;
export const WAKE_HOLD_MS = 60_000;

const BODY_FIELD_NAMES = ['arousal', 'energy', 'hunger', 'stamina', 'sleep_pressure', 'sleep_stage'];
const CONTINUOUS_BODY_FIELDS = new Set(['arousal', 'energy', 'hunger', 'stamina', 'sleep_pressure']);
const SLEEP_STAGE_ENUM = ['awake', 'N1', 'N2', 'N3', 'REM'];
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const clone = (value) => JSON.parse(JSON.stringify(value));

function assertTime(value, name) {
  if (!finite(value) || value < 0) throw new TypeError(`${name} must be a finite non-negative millisecond timestamp`);
}

function unresolvedFeeling() {
  return { status: 'unresolved', value: null, source_ref: null, evidence_refs: [], observed_at_ms: null };
}

function unavailableFields() {
  return Object.fromEntries(BODY_FIELD_NAMES.map((name) => [name, { status: 'unavailable' }]));
}

function normalizeBodyField(field, name, snapshotIsStale) {
  if (field === null || typeof field !== 'object' || Array.isArray(field)) {
    throw new TypeError(`body field ${name} must be an object`);
  }
  const status = field.status;
  if (!['available', 'unavailable', 'unobserved', 'stale'].includes(status)) {
    throw new TypeError(`body field ${name} has an invalid status`);
  }
  const normalized = {};
  const knownKind = CONTINUOUS_BODY_FIELDS.has(name) ? 'continuous'
    : name === 'sleep_stage' ? 'categorical' : null;
  const kind = knownKind ?? field.kind;
  if (status === 'available' || status === 'stale') {
    if (kind === 'continuous') {
      if (!finite(field.value) || field.value < 0 || field.value > 1) {
        throw new RangeError(`${status} body field ${name} must have a value in [0,1]`);
      }
    } else if (kind === 'categorical') {
      const values = name === 'sleep_stage' ? SLEEP_STAGE_ENUM : field.enum;
      if (!Array.isArray(values) || values.length === 0 || values.some((value) => !nonEmpty(value))
          || !nonEmpty(field.value) || !values.includes(field.value)) {
        throw new TypeError(`${status} categorical body field ${name} must use a declared enum value`);
      }
      if (!knownKind) normalized.enum = [...values];
    } else {
      throw new TypeError(`body field ${name} must declare kind: continuous or categorical`);
    }
    if (status === 'available' && !nonEmpty(field.source_ref)) throw new TypeError(`available body field ${name} needs source_ref`);
    if (knownKind === null) normalized.kind = kind;
    normalized.value = field.value;
    if (nonEmpty(field.source_ref)) normalized.source_ref = field.source_ref;
    if (Array.isArray(field.evidence_refs)) normalized.evidence_refs = field.evidence_refs.filter(nonEmpty);
    normalized.status = snapshotIsStale && status === 'available' ? 'stale' : status;
    if (snapshotIsStale && status === 'available') normalized.raw_status = 'available';
    if (status === 'stale' && nonEmpty(field.raw_status)) normalized.raw_status = field.raw_status;
    return normalized;
  }
  if (own(field, 'value')) throw new TypeError(`${status} body field ${name} cannot carry a value`);
  normalized.status = status;
  if (knownKind === null && field.kind !== undefined) {
    if (!['continuous', 'categorical'].includes(field.kind)) throw new TypeError(`body field ${name} has an invalid kind`);
    normalized.kind = field.kind;
  }
  if (own(field, 'reason') && typeof field.reason === 'string') normalized.reason = field.reason;
  return normalized;
}

function normalizeBodySnapshot(snapshot, nowMs) {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new TypeError('body_snapshot must be an object');
  }
  if (!Number.isInteger(snapshot.version) || snapshot.version < 1) throw new TypeError('body_snapshot.version must be a positive integer');
  assertTime(snapshot.sampled_at_ms, 'body_snapshot.sampled_at_ms');
  assertTime(snapshot.fresh_until_ms, 'body_snapshot.fresh_until_ms');
  if (snapshot.fresh_until_ms < snapshot.sampled_at_ms) throw new RangeError('body_snapshot freshness window is inverted');
  if (snapshot.sampled_at_ms > nowMs) throw new RangeError('body snapshot is from the future');
  if (snapshot.fields === null || typeof snapshot.fields !== 'object' || Array.isArray(snapshot.fields)) {
    throw new TypeError('body_snapshot.fields must be an object');
  }
  const snapshotIsStale = nowMs > snapshot.fresh_until_ms;
  const fields = unavailableFields();
  for (const [name, field] of Object.entries(snapshot.fields)) {
    if (!nonEmpty(name)) throw new TypeError('body field names must be non-empty strings');
    fields[name] = normalizeBodyField(field, name, snapshotIsStale);
  }
  for (const name of BODY_FIELD_NAMES) {
    if (!own(snapshot.fields, name)) fields[name] = { status: 'unobserved' };
  }
  return {
    version: snapshot.version,
    sampled_at_ms: snapshot.sampled_at_ms,
    fresh_until_ms: snapshot.fresh_until_ms,
    fields,
  };
}

function normalizeInitialSleepPressure(reading, atMs) {
  if (reading === undefined || reading === null) return { status: 'unavailable', updated_at_ms: atMs };
  if (reading.status !== 'available') {
    if (!['unavailable', 'unobserved', 'stale'].includes(reading.status)) throw new TypeError('sleep pressure status is invalid');
    return { status: reading.status, updated_at_ms: atMs, ...(nonEmpty(reading.reason) ? { reason: reading.reason } : {}) };
  }
  if (!finite(reading.value) || reading.value < 0 || reading.value > 1) throw new RangeError('sleep pressure must be in [0,1]');
  if (!nonEmpty(reading.source_ref)) throw new TypeError('sleep pressure needs source_ref');
  return {
    status: 'available',
    value: reading.value,
    source_ref: reading.source_ref,
    source_sampled_at_ms: finite(reading.sampled_at_ms) ? reading.sampled_at_ms : atMs,
    updated_at_ms: atMs,
  };
}

function normalizeTimedReading(reading, nowMs, name) {
  if (reading === undefined || reading === null) return null;
  if (reading.status !== 'available') return null;
  if (!finite(reading.value) || reading.value < 0 || reading.value > 1) return null;
  if (!nonEmpty(reading.source_ref) || !finite(reading.sampled_at_ms) || !finite(reading.fresh_until_ms)) return null;
  if (reading.sampled_at_ms > nowMs || reading.fresh_until_ms < reading.sampled_at_ms || nowMs > reading.fresh_until_ms) return null;
  return {
    status: 'observed',
    value: reading.value,
    source_ref: reading.source_ref,
    evidence_refs: Array.isArray(reading.evidence_refs) ? reading.evidence_refs.filter(nonEmpty) : [],
    observed_at_ms: nowMs,
    reading_kind: name,
  };
}

function hasEvidence(refs, minimum = 1) {
  return Array.isArray(refs) && refs.filter(nonEmpty).length >= minimum;
}

function observe(value, sourceRef, evidenceRefs, nowMs) {
  return {
    status: 'observed',
    value,
    source_ref: sourceRef,
    evidence_refs: evidenceRefs.filter(nonEmpty),
    observed_at_ms: nowMs,
  };
}

function applyValenceEvents(state, events, nowMs) {
  const elapsed = nowMs - state.valence_updated_at_ms;
  let valence = state.valence * 2 ** (-elapsed / VALENCE_HALF_LIFE_MS);
  const seen = new Set(state.seen_event_ids);
  const seenEventIds = [...state.seen_event_ids];
  const applied = [...state.applied_valence_events];
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) continue;
    if (!nonEmpty(event.event_id) || seen.has(event.event_id)) continue;
    if (!finite(event.at_ms) || event.at_ms > nowMs || !nonEmpty(event.scope) || !nonEmpty(event.source_ref)) continue;
    if (!hasEvidence(event.evidence_refs)) continue;
    if (!finite(event.signed_delta) || event.signed_delta === 0) continue;
    const directionMatches = (event.direction === 'positive' && event.signed_delta > 0)
      || (event.direction === 'negative' && event.signed_delta < 0);
    if (!directionMatches) continue;
    const requestedDelta = clamp(event.signed_delta, -MAX_EVENT_DELTA, MAX_EVENT_DELTA);
    const before = valence;
    valence = clamp(valence + requestedDelta, -1, 1);
    seen.add(event.event_id);
    seenEventIds.push(event.event_id);
    applied.push({
      event_id: event.event_id,
      at_ms: event.at_ms,
      applied_at_ms: nowMs,
      scope: event.scope,
      source_ref: event.source_ref,
      evidence_refs: event.evidence_refs.filter(nonEmpty),
      direction: event.direction,
      requested_delta: event.signed_delta,
      applied_delta: valence - before,
    });
  }
  return { valence, seen_event_ids: seenEventIds, applied_valence_events: applied };
}

function advanceSleepPressure(previous, input, bodySnapshot, nowMs) {
  const bodyField = bodySnapshot.fields.sleep_pressure;
  const explicit = input.sleep_pressure_reading;
  const reading = explicit ?? (bodyField?.status === 'available' ? {
    status: 'available',
    value: bodyField.value,
    source_ref: bodyField.source_ref,
    sampled_at_ms: bodySnapshot.sampled_at_ms,
    fresh_until_ms: bodySnapshot.fresh_until_ms,
  } : null);
  const readingIsFresh = reading && reading.status === 'available'
    && finite(reading.value) && reading.value >= 0 && reading.value <= 1
    && nonEmpty(reading.source_ref) && finite(reading.sampled_at_ms)
    && finite(reading.fresh_until_ms) && reading.sampled_at_ms <= nowMs
    && reading.fresh_until_ms >= reading.sampled_at_ms && nowMs <= reading.fresh_until_ms;
  const isNewSample = readingIsFresh && (previous.status !== 'available'
    || (reading.sampled_at_ms > (previous.source_sampled_at_ms ?? -1)
      && reading.sampled_at_ms > previous.updated_at_ms));
  if (isNewSample) {
    return {
      status: 'available',
      value: reading.value,
      source_ref: reading.source_ref,
      source_sampled_at_ms: reading.sampled_at_ms,
      updated_at_ms: nowMs,
    };
  }
  if (previous.status !== 'available') return { ...previous };
  const elapsedMs = nowMs - previous.updated_at_ms;
  if (elapsedMs === 0) return { ...previous };
  const stage = bodySnapshot.fields.sleep_stage;
  const mode = stage.status === 'available' ? (stage.value === 'awake' ? 'awake' : 'asleep') : null;
  if (mode === null) {
    return { status: 'unavailable', updated_at_ms: nowMs, reason: 'sleep_stage_unavailable' };
  }
  const hours = elapsedMs / 3_600_000;
  const value = mode === 'awake'
    ? 1 - (1 - previous.value) * 2 ** (-hours / 16)
    : previous.value * 2 ** (-hours / 4);
  return {
    status: 'available',
    value: clamp(value, 0, 1),
    source_ref: previous.source_ref,
    source_sampled_at_ms: previous.source_sampled_at_ms,
    updated_at_ms: nowMs,
    update_stage: mode,
  };
}

function transitionSleep(previous, pressure, input, nowMs) {
  let mode = previous.mode;
  let awakeUntilMs = previous.awake_until_ms;
  if (input.explicit_wake === true) {
    mode = 'awake';
    awakeUntilMs = Math.max(awakeUntilMs ?? 0, nowMs + WAKE_HOLD_MS);
    return { mode, awake_until_ms: awakeUntilMs };
  }
  const wakeAtReached = finite(input.wake_at_ms) && nowMs >= input.wake_at_ms;
  const lowPressureInWindow = input.sleep_window_open === true
    && pressure.status === 'available' && pressure.value <= SLEEP_EXIT_THRESHOLD;
  if (mode === 'asleep' && (wakeAtReached || lowPressureInWindow)) {
    mode = 'awake';
    if (wakeAtReached) return { mode, awake_until_ms: awakeUntilMs };
  }
  if (mode !== 'asleep'
      && input.sleep_window_open === true
      && input.direct_turn_pending === false
      && pressure.status === 'available'
      && pressure.value >= SLEEP_ENTRY_THRESHOLD
      && nowMs >= (awakeUntilMs ?? 0)) {
    mode = 'asleep';
  }
  return { mode, awake_until_ms: awakeUntilMs };
}

function validNovelty(novelty) {
  if (novelty === null || typeof novelty !== 'object' || Array.isArray(novelty)) return false;
  return finite(novelty.dR) && novelty.dR >= 0
    && finite(novelty.confidence) && novelty.confidence >= 0 && novelty.confidence <= 1
    && nonEmpty(novelty.source_ref) && hasEvidence(novelty.evidence_refs);
}

function validConflict(conflict, nowMs) {
  return conflict !== null && typeof conflict === 'object' && !Array.isArray(conflict)
    && conflict.status === 'verified_conflict'
    && nonEmpty(conflict.scope)
    && finite(conflict.valid_at_ms) && conflict.valid_at_ms <= nowMs
    && (conflict.valid_until_ms === undefined || (finite(conflict.valid_until_ms) && conflict.valid_until_ms >= nowMs))
    && nonEmpty(conflict.rule_ref)
    && hasEvidence(conflict.evidence_refs, 2);
}

function registeredConflict(conflicts, scope, nowMs, verifyConflict) {
  if (!Array.isArray(conflicts) || !nonEmpty(scope) || typeof verifyConflict !== 'function') return null;
  return conflicts.find((item) => {
    if (item?.scope !== scope || !validConflict(item, nowMs)) return false;
    try {
      return verifyConflict(item, { scope, now_ms: nowMs }) === true;
    } catch {
      return false;
    }
  }) ?? null;
}

function validAdjudication(adjudication) {
  return adjudication !== null && typeof adjudication === 'object' && !Array.isArray(adjudication)
    && adjudication.status === 'resolved'
    && adjudication.remaining_relations_verified === true
    && Array.isArray(adjudication.unresolved_slots) && adjudication.unresolved_slots.length === 0
    && nonEmpty(adjudication.source_ref)
    && hasEvidence(adjudication.evidence_refs);
}

function validateState(state) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) throw new TypeError('state must be an object');
  if (state.schema_version !== FEELING_STATE_VERSION) throw new TypeError('unsupported feeling state version');
  assertTime(state.updated_at_ms, 'state.updated_at_ms');
  assertTime(state.valence_updated_at_ms, 'state.valence_updated_at_ms');
  if (state.valence_updated_at_ms > state.updated_at_ms) throw new RangeError('valence timestamp is in the future');
  if (!finite(state.valence) || state.valence < -1 || state.valence > 1) throw new RangeError('valence must be in [-1,1]');
  if (state.feelings === null || typeof state.feelings !== 'object' || Array.isArray(state.feelings)) throw new TypeError('state.feelings must be an object');
  if (JSON.stringify(Object.keys(state.feelings)) !== JSON.stringify(NATIVE_FEELINGS)) throw new TypeError('state must contain the fixed native feeling labels in order');
  for (const label of NATIVE_FEELINGS) {
    const feeling = state.feelings[label];
    if (feeling === null || typeof feeling !== 'object' || !['unresolved', 'observed'].includes(feeling.status)) throw new TypeError(`invalid feeling state for ${label}`);
    if (feeling.status === 'observed' && (!finite(feeling.observed_at_ms) || !nonEmpty(feeling.source_ref) || !Array.isArray(feeling.evidence_refs))) {
      throw new TypeError(`observed feeling ${label} requires provenance`);
    }
  }
  if (state.sleep === null || typeof state.sleep !== 'object' || !['awake', 'asleep'].includes(state.sleep.mode)) throw new TypeError('invalid sleep mode');
  if (state.sleep.awake_until_ms !== null) assertTime(state.sleep.awake_until_ms, 'sleep.awake_until_ms');
  const pressure = state.sleep.pressure;
  if (pressure === null || typeof pressure !== 'object' || !['available', 'unavailable', 'unobserved', 'stale'].includes(pressure.status)) throw new TypeError('invalid modelled sleep pressure');
  if (pressure.status === 'available' && (!finite(pressure.value) || pressure.value < 0 || pressure.value > 1 || !nonEmpty(pressure.source_ref) || !finite(pressure.source_sampled_at_ms))) throw new TypeError('available modelled sleep pressure is invalid');
  assertTime(pressure.updated_at_ms, 'sleep.pressure.updated_at_ms');
  if (pressure.updated_at_ms > state.updated_at_ms) throw new RangeError('sleep pressure timestamp is in the future');
  if (!Array.isArray(state.seen_event_ids) || state.seen_event_ids.some((id) => !nonEmpty(id)) || new Set(state.seen_event_ids).size !== state.seen_event_ids.length) throw new TypeError('seen_event_ids must be unique non-empty strings');
  if (!Array.isArray(state.applied_valence_events)) throw new TypeError('applied_valence_events must be an array');
  return state;
}

export function createFeelingState({ at_ms, sleep_pressure = null } = {}) {
  assertTime(at_ms, 'at_ms');
  const feelings = Object.fromEntries(NATIVE_FEELINGS.map((label) => [label, unresolvedFeeling()]));
  const state = {
    schema_version: FEELING_STATE_VERSION,
    updated_at_ms: at_ms,
    body: {
      version: 1,
      sampled_at_ms: at_ms,
      fresh_until_ms: at_ms,
      fields: unavailableFields(),
    },
    feelings,
    valence: 0,
    valence_updated_at_ms: at_ms,
    applied_valence_events: [],
    seen_event_ids: [],
    sleep: {
      mode: 'awake',
      awake_until_ms: null,
      pressure: normalizeInitialSleepPressure(sleep_pressure, at_ms),
    },
  };
  return validateState(state);
}

export function advanceFeelingState(previousState, input = {}, { verifyConflict } = {}) {
  validateState(previousState);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('input must be an object');
  assertTime(input.now_ms, 'input.now_ms');
  if (input.now_ms < previousState.updated_at_ms) throw new RangeError('state transitions must be monotonic');
  if (!own(input, 'body_snapshot')) throw new TypeError('body_snapshot is required; unavailable data must be explicit');

  const nowMs = input.now_ms;
  const bodySnapshot = normalizeBodySnapshot(input.body_snapshot, nowMs);
  const mood = applyValenceEvents(previousState, input.valuation_events, nowMs);
  const pressure = advanceSleepPressure(previousState.sleep.pressure, input, bodySnapshot, nowMs);
  const sleep = { ...transitionSleep(previousState.sleep, pressure, input, nowMs), pressure };
  const feelings = Object.fromEntries(NATIVE_FEELINGS.map((label) => [label, unresolvedFeeling()]));

  if (validNovelty(input.novelty)) {
    const novelty = input.novelty;
    feelings['惊'] = observe(novelty.dR * (1 - novelty.confidence), novelty.source_ref, novelty.evidence_refs, nowMs);
  }
  const conflict = registeredConflict(input.relation_conflicts, input.scope, nowMs, verifyConflict);
  if (conflict) feelings['违和'] = observe(null, conflict.rule_ref, conflict.evidence_refs, nowMs);

  if (validAdjudication(input.adjudication)) {
    feelings['逻辑通顺'] = observe(null, input.adjudication.source_ref, input.adjudication.evidence_refs, nowMs);
  }
  const pressureFeeling = normalizeTimedReading(input.pressure_reading, nowMs, 'pressure');
  if (pressureFeeling) feelings['压力'] = pressureFeeling;

  const next = {
    schema_version: FEELING_STATE_VERSION,
    updated_at_ms: nowMs,
    body: bodySnapshot,
    feelings,
    valence: mood.valence,
    valence_updated_at_ms: nowMs,
    applied_valence_events: mood.applied_valence_events,
    seen_event_ids: mood.seen_event_ids,
    sleep,
  };
  return validateState(next);
}

export function exportFeelingState(state) {
  validateState(state);
  return JSON.stringify(state);
}

export function importFeelingState(serialized) {
  if (typeof serialized !== 'string') throw new TypeError('serialized state must be JSON text');
  let state;
  try {
    state = JSON.parse(serialized);
  } catch (error) {
    throw new SyntaxError(`invalid feeling state JSON: ${error.message}`);
  }
  validateState(state);
  return clone(state);
}

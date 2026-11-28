import { VERSION, cmp, digest, id, ms, positiveFinite, sameScope, scopeKey, unit, unique } from './contracts.mjs';
import { scheduleBeat, SENTENCE_BEAT_MS } from './schedule.mjs';
import { hearSentence } from './hearing.mjs';
import { allocateGain, selectFocus } from './attention.mjs';
import { mergeRecallBatches } from './recall.mjs';
import { LIMITS, addCues, advancePool, expandAssociations, settleExpectations } from './pool.mjs';
import { routeDecision } from './decision.mjs';
import { applyFeedback } from './feedback.mjs';
import { advanceTeacher, resumeTeacher, stageTeacher } from './teacher-loop.mjs';
import { advanceEmotionLedger } from './emotion.mjs';

export function createState({ scope, clock_epoch, now_ms = 0 } = {}) {
  if (!scopeKey(scope) || !id(clock_epoch) || !ms(now_ms)) throw new TypeError('Invalid Heart scope or clock');
  return { schema_version: VERSION, scope: { ...scope }, clock_epoch, previous_ms: now_ms,
    revision: 0, last_beat_id: null, chunks: [], expects: [], fatigue: [],
    seen_events: [], heard_utterances: [], canceled_turns: [], action_records: [],
    teacher_pending: [], teacher_material: [], teacher_attempts: [] };
}
const rejected = reason => ({ status: 'rejected', reason });
const quiet = reason => ({ status: 'not_requested', reason, batches: [], origins: [], unique_origin_count: 0 });
const attentionIdle = { status: 'not_requested', reason: null, focal: [], ranked: [] };
const halfLives = { input: 1.5, attention: 2, recall: 8, action: 20 };
const fatigueKey = (purpose, target_id) => JSON.stringify([purpose, target_id]);
const retainedChunks = expects => new Set(expects.flatMap(x => x.shares.map(s => s.chunk_id)));
const capExpects = (old, fresh) => [...old, ...fresh.slice(0, Math.max(0, LIMITS.expects - old.length))];

function advanceFatigue(rows, dt) {
  return new Map(rows.map(({ purpose, target_id, value }) => [fatigueKey(purpose, target_id),
    { purpose, target_id, value: value * 2 ** (-dt / halfLives[purpose]) }]).filter(([,x]) => x.value >= .0001));
}
function useFatigue(rows, purpose, target_id, use) {
  if (!(use > 0)) return;
  const key = fatigueKey(purpose, target_id);
  const value = 1 - (1 - (rows.get(key)?.value ?? 0)) * Math.exp(-use);
  rows.set(key, { purpose, target_id, value });
}
function sums(chunks) {
  const amounts = new Map();
  for (const c of chunks) amounts.set(c.sa_id, (amounts.get(c.sa_id) ?? 0) + c.amount_u);
  return Object.fromEntries(amounts);
}

function currentEvidence(chunks, catalog, now_ms, attentionPolicy, additions) {
  const invalid = reason => ({ attention: { ...attentionIdle, status: 'unresolved', reason }, catalog: new Map() });
  if (additions.some(x => !chunks.some(c => c.chunk_id === x.chunk_id))) return invalid('cue_budget_exhausted');
  if (!Array.isArray(catalog) || catalog.some(c => !id(c?.sa_id)) || new Set(catalog.map(c => c.sa_id)).size !== catalog.length) return invalid('attention_catalog_unavailable');
  const bySA = new Map(catalog.map(c => [c.sa_id, c]));
  const times = new Map();
  const window = attentionPolicy?.window_ms;
  if (window != null && !ms(window)) return invalid('attention_policy_unset');
  for (const c of chunks) if (positiveFinite(c.amount_u) && (window == null || c.touched_ms >= now_ms - window)) {
    times.set(c.sa_id, Math.max(times.get(c.sa_id) ?? 0, c.touched_ms));
  }
  const candidates = [...times].map(([sa_id, touched_ms]) => ({ sa_id, touched_ms,
    features: bySA.get(sa_id)?.features, global_idf: bySA.get(sa_id)?.global_idf }));
  return { attention: selectFocus(candidates, attentionPolicy), catalog: bySA };
}
function validSnapshot(s) {
  return id(s?.version) && Array.isArray(s.window_ids) && s.window_ids.length >= 2 &&
    s.window_ids.every((x,i) => x === `W${i+1}`);
}
function freshBody(body, at) {
  return id(body?.version) && ms(body.sampled_at_ms) && ms(body.fresh_until_ms) && body.sampled_at_ms <= at &&
    at < body.fresh_until_ms && unit(body.arousal) ? { status: 'ready', version: body.version, arousal: body.arousal }
    : { status: 'unavailable', arousal_for_gain: .5 };
}

// The preparation token is local, transient JSON. It is not a public trace.
// The host retains the input queue, and owns the CAS on revision/control_revision.
export function prepareBeat(previous, input, config) {
  if (previous?.schema_version !== VERSION || input?.schema_version !== VERSION || !id(config?.version)) return rejected('version_mismatch');
  if (!sameScope(previous.scope, input.scope) || input.clock_epoch !== previous.clock_epoch) return rejected('scope_or_epoch_mismatch');
  if (!ms(input.now_ms) || !ms(input.as_of_utc_ms) || !id(input.beat_id) || !Array.isArray(input.events) ||
      !ms(input.control_revision ?? 0)) return rejected('invalid_beat_input');
  if (input.now_ms < previous.previous_ms) return rejected('clock_regressed');
  if (input.beat_id === previous.last_beat_id) return rejected('beat_already_committed');
  try {
    const dt = (input.now_ms - previous.previous_ms) / 1000;
    const scheduled = scheduleBeat(previous, input);
    const sentence = scheduled.sentence;
    const canceled = new Set(scheduled.canceled_turns);
    const waiting = previous.expects.filter(x => !canceled.has(x.turn_id));
    const decayed = advancePool(previous.chunks, input.now_ms, dt, input.beat_id, retainedChunks(waiting));
    const settled = settleExpectations({ chunks: decayed, expects: waiting, events: scheduled.receipts, now_ms: input.now_ms,
      watermark: { ...input.queue_watermark, complete: scheduled.complete } });
    const fatigue = advanceFatigue(previous.fatigue, dt);
    const registry = id(input.tool_registry_version) && input.tool_registry_version === config.tool_registry?.version
      ? config.tool_registry : null;
    const cue = sentence && hearSentence(sentence, { read_map: config.read_map, tool_registry: registry, context: input.context });
    const added = cue?.cues.map(c => ({ chunk_id: `r:${digest([input.scope, sentence.event_id, c.sa_id, c.binding_id])}`,
      sa_id: c.sa_id, class: 'R', amount_u: c.amount_u * (cue.address === 'ambient' ? 1 - (fatigue.get(fatigueKey('input',c.sa_id))?.value ?? 0) : 1),
      origin_ref: c.origin_ref, touched_ms: input.now_ms, eligible_beat: input.beat_id, deferred: false })) ?? [];
    const pool = addCues(settled.chunks, added, retainedChunks(settled.expects));
    const body = freshBody(input.body, input.now_ms);
    // Previous V may take one non-action hop. A canceled source cannot continue.
    const continuations = pool.filter(c => c.class === 'V' && c.eligible_beat === input.beat_id &&
      id(c.origin_ref?.turn_id) && !canceled.has(c.origin_ref.turn_id));
    const continuationTurns = unique(continuations.map(c => c.origin_ref.turn_id));
    const turn = sentence?.turn_id ?? (continuationTurns.length === 1 ? continuationTurns[0] : null);
    const { attention, catalog } = turn ? currentEvidence(pool, input.attention_catalog, input.now_ms, config.attention, added) :
      { attention: attentionIdle, catalog: new Map() };
    const gainPolicy = config.gain && { ...config.gain, by_sa: Object.fromEntries(pool.map(c => [c.sa_id, {
      bonus: Object.hasOwn(config.gain.by_sa ?? {}, c.sa_id) ? config.gain.by_sa[c.sa_id]?.bonus ?? 0 : 0,
      fatigue: fatigue.get(fatigueKey('attention', c.sa_id))?.value ?? 0,
    }])) };
    const activePool = pool.map(c => c.class === 'V' && c.eligible_beat === input.beat_id && c.origin_ref?.turn_id !== turn ?
      { ...c, eligible_beat: null } : c);
    const gain = allocateGain(activePool, dt, body.arousal ?? body.arousal_for_gain, gainPolicy, input.beat_id);
    const pending = new Map();
    for (const c of gain.chunks) if (c.eligible_beat === input.beat_id && c.amount_u > 0) {
      const list = pending.get(c.sa_id) ?? [];
      list.push({ chunk_id: c.chunk_id, class: c.class, amount_u: c.amount_u });
      pending.set(c.sa_id, list);
    }
    const vector = sums(gain.chunks.filter(c => attention.focal.some(f => f.sa_id === c.sa_id)));
    const snapshot = validSnapshot(input.recall_snapshot) ? input.recall_snapshot : null;
    const recall_requests = attention.status === 'ready' && snapshot ? attention.focal.map(({sa_id}) => ({
      scope: { ...input.scope }, beat_id: input.beat_id, turn_id: turn, focus_id: sa_id, sa_id,
      as_of_utc_ms: input.as_of_utc_ms, memory_version: snapshot.version, window_ids: [...snapshot.window_ids],
      terms: [...(catalog.get(sa_id).terms ?? catalog.get(sa_id).features)], vector, new_chunks: pending.get(sa_id) ?? [],
      ...(sentence ? { query_origin_id: sentence.event_id } : {}),
    })) : [];
    for (const c of added) if (pool.some(x => x.chunk_id === c.chunk_id)) useFatigue(fatigue, 'input', c.sa_id, .1*c.amount_u);
    for (const x of gain.allocations) useFatigue(fatigue, 'attention', x.sa_id, .2*x.gain_u);
    const available = [...scheduled.accepted].sort(cmp);
    const nextEvent = input.events.filter(e => sameScope(e?.scope,input.scope) && ms(e.received_ms) && e.received_ms > input.now_ms)
      .reduce((at,e) => Math.min(at,e.received_ms), input.now_ms + SENTENCE_BEAT_MS);
    const provisional = { ...previous, revision: previous.revision + 1, previous_ms: input.now_ms, last_beat_id: input.beat_id,
      chunks: gain.chunks, expects: settled.expects, fatigue: [...fatigue.values()],
      seen_events: scheduled.seen_events, heard_utterances: scheduled.heard_utterances, canceled_turns: scheduled.canceled_turns };
    const prepared = { status: 'prepared', previous_digest: digest(previous), config_digest: digest(config),
      beat_id: input.beat_id, now_ms: input.now_ms, as_of_utc_ms: input.as_of_utc_ms, control_revision: input.control_revision ?? 0,
      turn_id: turn, queue_complete: scheduled.complete, sentence, cue, registry, state: provisional, recall_requests,
      decision: input.decision ?? null, teacher_reviews: input.teacher_reviews ?? [],
      profile_emotion: input.profile_emotion ?? null,
      memory_reason: attention.status !== 'ready' ? attention.reason : snapshot ? null : 'recall_snapshot_unavailable',
      attention, body, gain: { status: gain.status, budget_u: gain.budget_u, allocations: gain.allocations },
      routes: scheduled.routes, receipts: scheduled.receipts, controls: scheduled.controls,
      accepted_event_ids: available, deferred_event_ids: scheduled.deferred, excluded: scheduled.excluded,
      settlements: settled.resolutions, next_wake_ms: nextEvent };
    return structuredClone({ ...prepared, token: digest(prepared) });
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return rejected('invalid_snapshot_data');
    throw error;
  }
}

const nextWake = (prepared, expects) => expects.reduce((at,x) => {
  const beyond = Math.floor(x.target_ms + x.window_ms) + 1;
  return beyond > prepared.now_ms ? Math.min(at,beyond) : at;
}, prepared.next_wake_ms);

function recallTrace(r) {
  return { status:r.status, reason:r.reason ?? null, unique_origin_count:r.unique_origin_count,
    batches:r.batches.map(b => ({ focus_id:b.focus_id, memory_version:b.memory_version, request_key:b.request_key,
      status:b.status, reason:b.reason ?? null, support:b.support, windows:b.windows,
      hits:b.hits.map(h => ({ moment_id:h.moment_id, origin_id:h.origin_id, evidence_refs:h.evidence_refs,
        recall_path:h.recall_path, contributions:h.contributions, b_R:h.b_R ?? null, b_V:h.b_V ?? null,
        relation_record_ids:(h.relation_records ?? []).map(x => x.record_id) })) })) };
}
function cueTrace(p) {
  return p.cue ? { status:p.cue.status, frame:p.cue.frame, address:p.cue.address,
    cues:p.cue.cues.map(({sa_id,binding_id,rule_ids,amount_u,origin_ref}) => ({sa_id,binding_id,rule_ids,amount_u,origin_ref})),
    node_bindings:p.cue.node_bindings.map(b => ({ binding_id:b.binding_id, status:b.status, node_id:b.node_id ?? null,
      node_version:b.node_version ?? null, map_version:b.map_version, map_ids:b.map_ids, span_refs:b.span_refs,
      missing_slots:b.missing_slots ?? [], source_refs:b.source_refs ?? [],
      slots:Object.fromEntries(Object.entries(b.slot_values).map(([k,v]) => [k, {span_refs:v.span_refs, context_ref:v.context_ref ?? null}])) })),
    capability:p.cue.binding?.capability ?? null,
    literal_refs:p.cue.binding ? Object.values(p.cue.binding.args).map(x=>x.literal_ref).filter(Boolean) : [] } : null;
}

// Directional emotion evidence is auditable; magnitude and time course stay unconfigured.
// These readouts cannot change a winner or authorize a call.
function beatFeel(p,recall,relation,teacherReceipts) {
  const native=[];
  if (relation?.proof.status==='conflict') native.push({kind:'违和',cause_id:p.turn_id,
    premise_record_ids:unique(relation.proof.conflicts.flatMap(c=>c.premise_record_ids))});
  for(const entry of teacherReceipts) if(entry.conflict_resolved) native.push({kind:'逻辑通顺',cause_id:entry.turn_id,
    request_id:entry.request_id,premise_record_ids:entry.proof.premise_record_ids});
  const surprise=p.recall_requests.flatMap((q,i)=>{
    const b=recall.batches[i];
    const r=q.new_chunks.filter(x=>x.class==='R').reduce((n,x)=>n+x.amount_u,0);
    if (!(r>0)) return [];
    const complete=['ready','no_evidence'].includes(b.status);
    return [{focus_id:q.focus_id,request_key:b.request_key,amount_u:complete?r*(1-b.support):null,
      status:complete?'observed':'unavailable'}];
  });
  const profileEmotionMatches = p.profile_emotion?.state?.profile_id === p.state.scope.profile_id;
  const affect = profileEmotionMatches ? advanceEmotionLedger(p.profile_emotion.state, {
    as_of_utc_ms:p.as_of_utc_ms,
    appraisals:p.profile_emotion.appraisals ?? [],
    repair_receipts:p.profile_emotion.repair_receipts ?? [],
  }) : null;
  const emotion = affect?.trace ?? (p.profile_emotion ? {
    status:'unavailable', reason:'profile_scope_mismatch', positive_updates:[], negative_updates:[],
    repair_updates:[], ignored:[], intensity_status:'not_configured', time_course_status:'not_configured',
  } : { status:'not_configured', reason:'profile_emotion_snapshot_missing',
    positive_updates:[], negative_updates:[], repair_updates:[], ignored:[],
    intensity_status:'not_configured', time_course_status:'not_configured' });
  return { native, surprise, emotion,
    next_profile_emotion:affect?.status === 'committed' ? affect.next_state : null };
}

export function finishBeat(previous, prepared, packet, config) {
  if (prepared?.status !== 'prepared' || !packet || !Array.isArray(packet.recall_batches)) return rejected('invalid_continuation');
  const { token, ...unsigned } = prepared;
  try {
    if (digest(previous) !== prepared.previous_digest || digest(config) !== prepared.config_digest ||
        digest(unsigned) !== token || (packet.control_revision ?? 0) !== prepared.control_revision) return rejected('stale_continuation');
    const p = prepared;
    const recall = p.recall_requests.length ? mergeRecallBatches(p.recall_requests, packet.recall_batches) :
      p.turn_id ? { ...quiet(p.memory_reason), status:'memory_unavailable' } : quiet(null);
    const expansion = recall.status === 'ready' ? expandAssociations({scope:previous.scope,turn_id:p.turn_id,beat_id:p.beat_id,now_ms:p.now_ms},
      recall.batches, p.state.chunks) : { chunks:[], expects:[], action_edges:[], excluded:[] };
    const expects = capExpects(p.state.expects, expansion.expects);
    const feedback=applyFeedback(previous.action_records ?? [],p.receipts,{scope:previous.scope,now_ms:p.now_ms,
      policy:config.feedback_policy,canceled_turns:p.state.canceled_turns});
    const teacher=advanceTeacher(p,config);
    const picked=routeDecision(p,recall,feedback.records,config,resumeTeacher(p,teacher,config));
    const query=stageTeacher(p,picked,teacher,config);
    const feelResult=beatFeel(p,recall,picked.relation,teacher.audit);
    const feel={native:feelResult.native,surprise:feelResult.surprise,emotion:feelResult.emotion};
    const action_records=picked.record ? [...feedback.records,picked.record] : feedback.records;
    const next_state = { ...p.state, expects, chunks: addCues(p.state.chunks, expansion.chunks, retainedChunks(expects)), action_records,
      teacher_pending:teacher.pending, teacher_material:teacher.material, teacher_attempts:teacher.memo };
    const routes = picked.route ? [...p.routes,picked.route] : p.routes;
    return structuredClone({ status:'committed', next_state,
      ...(feelResult.next_profile_emotion ? { next_profile_emotion:feelResult.next_profile_emotion } : {}),
      routes, deferred_event_ids:p.deferred_event_ids, moments_to_append:[], teacher_hints:query.hints,
      chord_updates:feedback.updates, style_candidates:feedback.style_candidates, teacher_updates:teacher.updates,
      trace: { schema_version:VERSION, config_version:config.version, beat_id:p.beat_id, trace_id:token,
        now_ms:p.now_ms, turn_id:picked.route?.turn_id ?? p.turn_id, accepted_event_ids:p.accepted_event_ids, heard_event_ids:p.sentence ? [p.sentence.event_id] : [],
        excluded:p.excluded, queue_complete:p.queue_complete, controls:p.controls, hearing:cueTrace(p), body:p.body,
        attention:p.attention, gain:p.gain, recall:recallTrace(recall), decision:picked.trace, feedback:feedback.audit, feel,
        teacher_request:query.status, teacher_receipts:teacher.audit,
        associations:{ proposed_chunks:expansion.chunks.map(x=>x.chunk_id), proposed_expects:expansion.expects.map(x=>x.expect_id),
          excluded:expansion.excluded, expectation_budget_dropped:p.state.expects.length+expansion.expects.length-expects.length }, settlements:p.settlements },
      next_wake_ms:nextWake(p, expects) });
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return rejected('invalid_continuation_data');
    throw error;
  }
}

export function step(previous, input, config) {
  const prepared = prepareBeat(previous, input, config);
  return prepared.status === 'prepared' ? finishBeat(previous, prepared, { recall_batches:input.memory_slices ?? [],
    control_revision:input.control_revision ?? 0 }, config) : prepared;
}

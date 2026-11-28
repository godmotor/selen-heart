import { cmp, digest, id, ms, sameScope } from './contracts.mjs';
import { LIMITS } from './pool.mjs';

export const SENTENCE_BEAT_MS = 200;
const CONTROL = new Set(['cancel','correct']);
const RECEIPT = new Set(['action_receipt','observation','teacher_result','feedback','teacher_failure']);
const known = new Set([...CONTROL,...RECEIPT,'sentence']);
const addressed = e => e.kind === 'sentence' && e.trust === 'user' && e.payload.address === 'direct';
const order = e => CONTROL.has(e.kind) ? 0 : RECEIPT.has(e.kind) ? 1 : addressed(e) ? 2 : 3;
const compare = (a,b) => order(a)-order(b) || a.received_ms-b.received_ms || a.seq-b.seq || cmp(a.event_id,b.event_id);
const route = (e, decision, reason) => ({turn_id:e.turn_id, owner_version:e.owner_version ?? null, decision, reason, missing_fields:[]});

export function scheduleBeat(state,input) {
  const seen = new Map(state.seen_events.map(x=>[x.event_id,x]));
  const heard = new Set(state.heard_utterances);
  const canceled = new Set(state.canceled_turns);
  const due = new Map(), excluded = [], deferred = [], routes = [], malformed = new Set();
  const controls = [], receipts = [], accepted = [];
  for (const e of input.events) {
    if (!sameScope(e?.scope,input.scope)) { excluded.push({reason:'scope_mismatch'}); continue; }
    if (!id(e.event_id) || !id(e.turn_id) || !id(e.actor_id) || !ms(e.received_ms) || !ms(e.seq) ||
        !known.has(e.kind) || !e.payload || typeof e.payload !== 'object' || Array.isArray(e.payload) ||
        !['user','host','ambient','untrusted'].includes(e.trust) || (e.utterance_id != null && !id(e.utterance_id))) {
      excluded.push({reason:'invalid_event'}); continue;
    }
    if (e.received_ms > input.now_ms) { deferred.push(e.event_id); continue; }
    const fingerprint = digest(e);
    const previous = seen.get(e.event_id);
    if (previous) {
      if (previous.fingerprint !== fingerprint) { malformed.add(e.event_id); excluded.push({event_id:e.event_id,reason:'event_id_conflict'}); }
      continue;
    }
    if (due.has(e.event_id)) {
      if (due.get(e.event_id).fingerprint !== fingerprint) { malformed.add(e.event_id); excluded.push({event_id:e.event_id,reason:'event_id_conflict'}); }
      continue;
    }
    due.set(e.event_id,{e,fingerprint});
  }
  const sorted = [...due.values()].filter(x=>!malformed.has(x.e.event_id)).sort((a,b)=>compare(a.e,b.e));
  const overBudget = sorted.length > LIMITS.events;
  const processed = sorted.slice(0,LIMITS.events);
  for (const {e} of sorted.slice(LIMITS.events)) {
    deferred.push(e.event_id);
    if (addressed(e)) routes.push(route(e,'escalate','budget_exhausted'));
  }
  let sentence = null;
  for (const entry of processed) {
    const {e,fingerprint} = entry;
    if (CONTROL.has(e.kind)) {
      if (e.trust === 'host' || e.trust === 'user') {
        const target = e.kind === 'cancel' ? e.turn_id : e.payload.supersedes_turn_id;
        if (id(target)) { canceled.add(target); controls.push({event_id:e.event_id,target_turn_id:target,kind:e.kind}); }
      }
    } else if (RECEIPT.has(e.kind)) {
      if (e.trust === 'host' || e.kind === 'feedback' && e.trust === 'user') receipts.push(e);
      else excluded.push({event_id:e.event_id,reason:'untrusted_receipt'});
    } else if (canceled.has(e.turn_id)) {
      routes.push(route(e,'canceled','turn_canceled'));
    } else if (overBudget && addressed(e)) {
      deferred.push(e.event_id); routes.push(route(e,'escalate','budget_exhausted')); continue;
    } else if (e.payload.final !== true) {
      routes.push(route(e,'observe','sentence_not_final'));
    } else {
      const key = e.utterance_id ?? e.event_id;
      if (heard.has(key)) { excluded.push({event_id:e.event_id,reason:'duplicate_utterance'}); }
      else if (sentence) { deferred.push(e.event_id); continue; }
      else { sentence = e; heard.add(key); }
    }
    accepted.push(e.event_id); seen.set(e.event_id,{event_id:e.event_id,fingerprint});
  }
  return { sentence, controls, receipts, accepted, deferred:[...new Set(deferred)], excluded, routes,
    complete:input.queue_watermark?.complete === true && !overBudget && !malformed.size,
    seen_events:[...seen.values()], heard_utterances:[...heard], canceled_turns:[...canceled] };
}

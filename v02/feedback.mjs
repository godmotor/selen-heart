import { digest, id, ms, refs, sameScope, scopeKey, unit, unique } from './contracts.mjs';
import { stageStyleFeedback } from './style-feedback.mjs';

const allowedKind = ['fc','answer'];
const statuses = ['verified','failed','unknown_commit','canceled','denied','stale_preflight'];
export function createActionRecord({scope,turn_id,owner_version,principal_id,proposal_id,action_kind,payload_digest,winner,decided_ms,answer_trace=null}) {
  if (!scopeKey(scope) || ![turn_id,principal_id,proposal_id,payload_digest,winner?.chord_id,winner?.score_version,winner?.scale_id].every(id) ||
      !ms(owner_version) || !ms(decided_ms) || !allowedKind.includes(action_kind) || !unit(winner.score_at_decision) ||
      !Array.isArray(winner.confidence_parts) || !winner.confidence_parts.length || winner.confidence_parts.some(p=>
        !id(p?.part_id)||!id(p.origin_id)||!unit(p.confidence)||!refs(p.evidence_refs)) ||
      unique(winner.confidence_parts.map(p=>p.part_id)).length!==winner.confidence_parts.length ||
      winner.confidence_parts.reduce((n,p)=>n*p.confidence,1)!==winner.score_at_decision) throw new TypeError('Invalid selected action');
  return structuredClone({scope,turn_id,owner_version,principal_id,proposal_id,action_kind,payload_digest,
    chord_id:winner.chord_id,score_at_decision:winner.score_at_decision,score_version:winner.score_version,scale_id:winner.scale_id,
    confidence_parts:winner.confidence_parts,decided_ms,receipt:null,applied_updates:[],answer_trace});
}

function receiptOf(record,event) {
  const b=event.payload, old=record.receipt;
  if(event.trust!=='host'||b.owner_version!==record.owner_version||b.payload_digest!==record.payload_digest||
     !id(b.receipt_id)||!id(b.action_key)||!statuses.includes(b.status)||old && (old.status!=='unknown_commit'||old.action_key!==b.action_key||
      !['verified','failed'].includes(b.status))) return null;
  if(b.status==='verified'&&(b.actually_executed!==true||!id(b.verified_evidence_ref))) return null;
  // Failed objective and verified execution are different receipts. Failure
  // alone (even with a stale success field) proves no attributable execution.
  const executionRef=b.status==='verified'?b.verified_evidence_ref:b.status==='failed'?b.execution_evidence_ref:null;
  const executed=b.actually_executed===true&&id(executionRef);
  return {status:b.status,receipt_id:b.receipt_id,action_key:b.action_key,received_ms:event.received_ms,
    actually_executed:executed,evidence_ref:executed?executionRef:null};
}

export function applyFeedback(ledger, events, {scope,now_ms,policy,canceled_turns=[]}) {
  const records=structuredClone(ledger), audit=[], updates=[], style_candidates=[];
  const canceled=new Set(canceled_turns);
  for(const event of events) {
    if(!['action_receipt','feedback'].includes(event?.kind)) continue;
    const p=event.payload;
    const seen=(status,reason)=>audit.push({event_id:event.event_id,status,reason});
    if(!p||!sameScope(event.scope,scope)||!ms(event.received_ms)||event.received_ms>now_ms||!id(event.event_id)) {seen('ignored','invalid_feedback_event');continue;}
    const matches=records.filter(r=>r.proposal_id===p.proposal_id && r.turn_id===event.turn_id && sameScope(r.scope,event.scope));
    const r=matches[0];
    if(matches.length!==1||event.received_ms<r.decided_ms) {seen('ignored','proposal_not_correlated');continue;}
    if(event.kind==='action_receipt') {
      const receipt=receiptOf(r,event);
      if(!receipt||records.some(x=>x!==r&&(x.receipt?.action_key===receipt.action_key||x.receipt?.receipt_id===receipt.receipt_id))) {
        seen('ignored','invalid_action_receipt');continue;
      }
      r.receipt=receipt; seen('recorded',receipt.status); continue;
    }
    if(event.trust!=='user'||event.actor_id!==r.principal_id||p.explicit!==true||r.receipt?.actually_executed!==true||
       r.receipt.action_key!==p.action_key||event.received_ms<r.receipt.received_ms||canceled.has(r.turn_id)) {
      seen('ignored','no_explicit_feedback_for_executed_action');continue;
    }
    const style=['word_replace','answer_order_first','shorter'].includes(p.type);
    const styleResult=style&&r.receipt.status==='verified'&&r.action_kind==='answer'&&r.answer_trace?stageStyleFeedback(r.answer_trace,event):null;
    if(style) {
      if(!styleResult||styleResult.status==='rejected') {seen('ignored','style_target_unavailable');continue;}
      const updateKey=digest([r.proposal_id,p.type,p.slot_index??null,p.surface??null]);
      if(r.applied_updates.includes(updateKey)) {seen('ignored','duplicate_feedback');continue;}
      r.applied_updates.push(updateKey); style_candidates.push(styleResult); seen('recorded',styleResult.status);continue;
    }
    if(!['chord_wrong','part_confirmed_correct'].includes(p.type)||p.chord_id!==r.chord_id||!id(p.source_ref)||
      !id(event.content_ref)||p.source_ref!==event.content_ref||!Array.isArray(p.part_ids)||!p.part_ids.every(id)||
      unique(p.part_ids).length!==p.part_ids.length || p.type==='part_confirmed_correct'&&!p.part_ids.length ||
      p.part_ids.some(x=>!r.confidence_parts.some(y=>y.part_id===x))) {seen('ignored','chord_or_part_unattributed');continue;}
    const wrong=p.type==='chord_wrong';
    const asPart=p_id=>digest([r.proposal_id,p.type,p_id]);
    const whole=asPart(null), newWhole=wrong&&!r.applied_updates.includes(whole);
    const interested=r.confidence_parts.filter(x=>p.part_ids.includes(x.part_id)&&!r.applied_updates.includes(asPart(x.part_id)));
    if(!newWhole&&!interested.length) {seen('ignored','duplicate_feedback');continue;}
    if(newWhole) r.applied_updates.push(whole);
    r.applied_updates.push(...interested.map(x=>asPart(x.part_id)));
    const calibrated=policy?.scale_id===r.scale_id && policy.score_version===r.score_version && id(policy.version) &&
      unit(policy.chord_gain) && unit(policy.part_gain);
    updates.push({type:p.type,scope:r.scope,proposal_id:r.proposal_id,action_key:r.receipt.action_key,chord_id:r.chord_id,
      score_at_decision:r.score_at_decision,score_version:r.score_version,scale_id:r.scale_id,source_ref:p.source_ref,
      update_policy_version:calibrated?policy.version:null,chord_delta:newWhole&&calibrated?-(r.score_at_decision*policy.chord_gain):null,
      parts:interested.map(x=>({part_id:x.part_id,confidence_at_decision:x.confidence,
        source_tier:wrong?x.source_tier:'user_confirmed_correct',evidence_refs:x.evidence_refs,
        delta:wrong&&calibrated?-(x.confidence*policy.part_gain):null}))});
    seen('recorded',calibrated||!wrong?'attributed_feedback':'update_policy_unset');
  }
  return {records,updates,style_candidates,audit};
}

import { digest, id, ms, sameScope, sha256, unique } from './contracts.mjs';
import { rankChords } from './competition.mjs';
import { encodeAnswer } from './answer.mjs';
import { encodeFc } from './fc.mjs';
import { createActionRecord } from './feedback.mjs';
import { approvedProofMatches, relationFromRecall, relationTrace } from './relation-material.mjs';

// This snapshot comes from the trusted host, not from sentence.payload. It
// carries fifth-ring candidates; there is no default confidence or authority.
export function routeDecision(p, recall, records, config, continuation) {
  const {cue, decision:d, now_ms, registry} = p;
  const resuming=d?.resume_teacher_request_id!=null;
  const sentence=p.sentence ?? continuation?.envelope;
  if (!sentence && !(resuming&&id(d.turn_id)&&sameScope(d.scope,p.state.scope))) return {route:null, trace:null, record:null,relation:null};
  const envelope=sentence??d;
  let ranking = null, answerTrace = null, relation = null;
  const result = (decision, reason, proposal = null, record = null) => ({
    route:{turn_id:envelope.turn_id,owner_version:envelope.owner_version ?? null,decision,reason,missing_fields:[],
      ...(proposal ? {proposal} : {})},
    trace:{status:decision,reason,competition:ranking,answer_trace:answerTrace,relation:relationTrace(relation)},record,relation,
  });
  if (resuming&&!continuation) return result('unknown','teacher_continuation_unavailable');
  if (!resuming&&cue?.address !== 'direct') return result('observe','background_sentence');
  if (records.some(r=>r.turn_id===sentence.turn_id)) return result('withhold','turn_already_proposed');
  if (!p.queue_complete) return result('escalate','queue_incomplete');
  if (!d) return result('escalate',recall.status==='memory_unavailable'?'memory_unavailable':'unsupported_route');
  if ((!resuming&&cue.status!=='ready') || !sameScope(d.scope,sentence.scope) || d.event_id!==sentence.event_id || d.turn_id!==sentence.turn_id ||
      !ms(d.owner_version) || d.owner_version!==sentence.owner_version || !ms(d.deadline_ms) || now_ms>=d.deadline_ms || !Array.isArray(d.chords)) {
    return result('escalate','decision_snapshot_unavailable');
  }
  relation=continuation?.material ?? relationFromRecall(p,recall,config);
  const conflict=relation?.proof.status==='conflict';
  const candidates=conflict?d.chords.map(c=>({...c,relation_status:'conflict'})):d.chords;
  ranking=rankChords(candidates,config.competition);
  if (ranking.status==='denied') return result('denied',ranking.reason);
  if (conflict) return result('unknown','conflicting_premises');
  if (relation && relation.proof.status!=='derived') {
    return result(relation.proof.reason==='memory_unavailable'?'escalate':'unknown',relation.proof.reason);
  }
  if (ranking.status!=='selected') return result('unknown',ranking.reason);
  const winner=ranking.ranking[0];
  const selected=d.chords.find(c=>c.chord_id===winner.chord_id);
  const {action}=selected;
  const focusIDs=selected.focus_ids ?? [];
  const available=resuming?new Set(relation.sources.flatMap(s=>s.focus_ids)):
    new Set(recall.batches.filter(b=>['ready','no_evidence'].includes(b.status)).map(b=>b.focus_id));
  if (!Array.isArray(focusIDs)||!focusIDs.every(id)||unique(focusIDs).length!==focusIDs.length || focusIDs.some(x=>
    !available.has(x))) return result('escalate','memory_unavailable');
  const evidence_refs=unique([...winner.confidence_parts.flatMap(c=>c.evidence_refs),...(relation?.proof.evidence_refs.flat()??[])]);
  if (resuming && (action?.kind!=='answer' || evidence_refs.some(x=>relation.rejected_evidence_refs.includes(x)) ||
    selected.premise_refs?.some?.(x=>relation.rejected_premise_ids.includes(x)))) return result('unknown','teacher_material_action_mismatch');
  const {scope,turn_id,event_id,actor_id:principal_id,owner_version}=sentence;
  let artifact, payload_digest;
  if (action?.kind==='fc') {
    if (!registry || !cue?.binding) return result('escalate','literal_binding_unavailable');
    const encoded=encodeFc({binding:cue.binding,event:sentence,registry,approval:action.approval});
    if (encoded.status!=='encoded') return result('escalate',encoded.reason);
    payload_digest=sha256(encoded.call.bytes);
    artifact={fc_call:encoded.call,literal_refs:Object.values(cue.binding.args).map(a=>a.literal_ref)};
  } else if (action?.kind==='answer') {
    if (action.plan?.turn_id!==turn_id || !sameScope(action.plan?.scope,scope)) return result('escalate','answer_plan_not_approved');
    if (!approvedProofMatches(action.plan,relation)) return result('escalate','answer_proof_mismatch');
    const encoded=encodeAnswer({plan:action.plan,approval:action.approval,surface:config.answer_surface,directions:d.directions});
    if (encoded.status!=='encoded') return result('escalate',encoded.reason);
    payload_digest=digest(encoded.payload);
    answerTrace=encoded.trace;
    artifact={answer_payload:encoded.payload};
  } else return result('escalate','unsupported_action_kind');
  const proposal_id=digest([scope,turn_id,event_id,owner_version,winner.chord_id,action.kind,payload_digest]);
  const proposal={proposal_id,scope,turn_id,action_kind:action.kind,payload_digest,evidence_refs,deadline_ms:d.deadline_ms,
    policy_version:ranking.policy_version,preconditions:{event_id,owner_version},...artifact};
  const record=createActionRecord({scope,turn_id,owner_version,principal_id,proposal_id,action_kind:action.kind,payload_digest,
    winner,decided_ms:now_ms,answer_trace:answerTrace});
  return result('propose',null,proposal,record);
}

import { cmp, digest, halfOpen, id, ms, sameScope, unique } from './contracts.mjs';
import { makeTeacherHint, TEACHER_TTL_MS, verifyTeacherResult } from './teacher.mjs';

const order=xs=>unique(xs).sort(cmp);
const policyKey=config=>digest([config.competition??null,config.teacher??null,config.relation_rules??null]);
const failureReasons=['teacher_egress_denied','teacher_adapter_unavailable','teacher_quota_exhausted','teacher_timeout',
  'teacher_schema_invalid','teacher_adapter_failure'];
const live=(p,t)=>p.now_ms<t.envelope.deadline_ms&&!p.state.canceled_turns.includes(t.request.turn_id)&&
  p.now_ms-t.issued_ms<TEACHER_TTL_MS;
const bag=p=>Array.isArray(p.teacher_reviews)?p.teacher_reviews:[];
const reviewFor=(p,id)=>{
  const rows=bag(p).filter(r=>r?.request_id===id);
  return rows.length===1?rows[0].review:null;
};
const verify=(p,h,result,config)=>verifyTeacherResult(h,result,{scope:p.state.scope,turn_id:h.request.turn_id,
  beat_id:p.beat_id,now_ms:p.now_ms,as_of_utc_ms:p.as_of_utc_ms,policy_version:config.teacher?.version,
  relation_rules:config.relation_rules,review:reviewFor(p,h.request.request_id)});

/** A receipt may be checked in this beat, but can only be used in a later one.
 * Local review and the original policy are required again at use time. */
export function advanceTeacher(p,config) {
  const pending=[], material=[], audit=[], updates=[];
  const memo=(p.state.teacher_attempts??[]).filter(x=>x.until_ms==null || p.now_ms<x.until_ms).map(x=>({...x}));
  const previous=p.state.teacher_pending??[];
  const previousMaterial=(p.state.teacher_material??[]).filter(row=>live(p,row.hint));
  const key=config.teacher?.enabled===true?policyKey(config):null;
  const close=(hint,at)=>{
    const row=memo.find(x=>x.request_id===hint.request.request_id);
    if (row) row.until_ms=at+TEACHER_TTL_MS;
  };
  const finished=new Set();
  for (const e of p.receipts) {
    if (!['teacher_result','teacher_failure'].includes(e.kind)) continue;
    const q=e.payload?.request_id;
    const h=previous.find(x=>x.request.request_id===q);
    const write=(status,reason,extra={})=>audit.push({event_id:e.event_id,request_id:id(q)?q:null,turn_id:e.turn_id,status,reason,...extra});
    if (!h||finished.has(q)||e.trust!=='host'||e.actor_id!=='teacher-broker'||e.turn_id!==h.request.turn_id||
        !sameScope(e.scope,h.request.scope)||e.received_ms<=h.issued_ms) {write('ignored','no_pending_teacher_request');continue;}
    if (!live(p,h)||key!==h.policy_key) {write('ignored','teacher_request_not_current');continue;}
    finished.add(q); close(h,p.now_ms);
    if (e.kind==='teacher_failure') {write('failed',failureReasons.includes(e.payload.reason)?e.payload.reason:'invalid_teacher_failure');continue;}
    const result=e.payload.result;
    const checked=verify(p,h,result,config);
    if (checked.status!=='verified') {write(checked.status,checked.reason);continue;}
    const proof=checked.material.proof;
    material.push({hint:h,result,verified_beat_id:p.beat_id,verified_ms:p.now_ms});
    write('verified',null,{review_version:checked.material.review_version,proof,conflict_resolved:h.request.conflict_ids.length>0});
    for(const a of checked.material.adjudications) updates.push({request_id:q,turn_id:e.turn_id,premise_id:a.premise_id,
      verdict:a.verdict,evidence_refs:a.evidence_refs,source_tier:a.verdict==='supported'?'teacher_taught':null,
      delta:null,applies_to:'current_turn_only'});
  }
  for (const h of previous) {
    if (finished.has(h.request.request_id)) continue;
    if (live(p,h)&&key===h.policy_key) pending.push(h);
    else {
      close(h,p.now_ms);
      audit.push({event_id:null,request_id:h.request.request_id,turn_id:h.request.turn_id,status:'closed',reason:'teacher_request_not_current'});
    }
  }
  material.unshift(...previousMaterial);
  return {pending,material,memo,audit,updates};
}

export function resumeTeacher(p,teacher,config) {
  const d=p.decision, request=d?.resume_teacher_request_id;
  if (!id(request)||p.sentence||d.relation!=null||config.teacher?.enabled!==true||!p.queue_complete) return null;
  const found=teacher.material.find(x=>x.hint.request.request_id===request&&x.verified_beat_id!==p.beat_id&&x.verified_ms<p.now_ms);
  const h=found?.hint, envelope=h?.envelope;
  if (!envelope||!live(p,h)||h.policy_key!==policyKey(config)||
      !sameScope(envelope.scope,d.scope)||envelope.turn_id!==d.turn_id||envelope.event_id!==d.event_id||
      envelope.owner_version!==d.owner_version||!ms(d.deadline_ms)||d.deadline_ms>envelope.deadline_ms) return null;
  const verified=verify(p,h,found.result,config);
  if (verified.status!=='verified') return null;
  const {proof,adjudications}=verified.material;
  const rejected=new Set(adjudications.filter(a=>a.verdict==='rejected').map(a=>a.premise_id));
  return {envelope, material:{source:'teacher_derived',request_id:request,proof,sources:h.sources,
    rejected_premise_ids:[...rejected],rejected_evidence_refs:order(h.request.premises.filter(m=>rejected.has(m.premise_id)).flatMap(m=>m.evidence_refs))}};
}

/** Only evidence in the checked request's witness may leave this module. The
 * host's reference allow-list narrows that set, never extends it. */
export function stageTeacher(p,picked,teacher,config) {
  const no=reason=>({hints:[],status:{status:'not_requested',reason}});
  const relation=picked.relation, ranking=picked.trace?.competition;
  if (!p.sentence||picked.route?.decision!=='unknown'||!relation) return no(null);
  const reason=picked.route.reason==='no_verified_path'?'evidence_unresolved':picked.route.reason;
  if (!['below_execution_line','no_scored_chords','evidence_unresolved','conflicting_premises','tied_chords','incomparable_chords'].includes(reason)) return no(reason);
  if (config.teacher?.enabled!==true) return no('teacher_disabled');
  const d=p.decision, {proof,query}=relation;
  const conflict_ids=order(proof.conflicts.flatMap(c=>c.premise_record_ids));
  const relevant=new Set([...conflict_ids,...proof.premise_record_ids]);
  const current=r=>halfOpen(p.as_of_utc_ms,r.valid_from_utc_ms,r.valid_to_utc_ms);
  const rows=relation.records.filter(r=>current(r)&&(relevant.size?relevant.has(r.record_id):
    r.conclusion.from_id===query?.from_id||r.conclusion.to_id===query?.to_id));
  const allow=new Set(Array.isArray(relation.teacher_evidence_refs)?relation.teacher_evidence_refs:[]);
  const records=rows.filter(r=>r.conclusion.evidence_refs.every(x=>allow.has(x)));
  // For a closed path or contradiction, an incomplete allow-list isn't enough
  // to send a faithful witness. Partial requests are only for an actual gap.
  if (relevant.size&&records.length!==relevant.size) return no('teacher_evidence_not_allowed');
  const ids=new Set(records.map(r=>r.record_id));
  const relevantRefs=new Set(records.flatMap(r=>r.conclusion.evidence_refs));
  const sources=relation.sources.filter(s=>ids.has(s.record_id));
  const related=(c)=>c?.confidence_parts?.some?.(x=>x?.evidence_refs?.some?.(e=>relevantRefs.has(e)))||
    c?.premise_refs?.some?.(x=>ids.has(x))||
    c?.action?.plan?.node_bindings?.some?.(n=>n?.slot_values?.edge_refs?.some?.(e=>ids.has(e)));
  const top=ranking?.ranking?.[0];
  const enrolled=reason==='conflicting_premises'?d.chords.filter(related):top ?
    d.chords.filter(c=>c?.chord_id===top.chord_id&&related(c)) : d.chords.filter(related);
  if (enrolled.some(c=>c.gates?.permission!=='pass'||c.gates?.safety!=='pass'||
      (c.action?.kind==='fc'&&(!p.registry||!p.cue?.binding)))) return no('teacher_hard_gate_unavailable');
  if (top && reason!=='conflicting_premises'&&!enrolled.length) return no('teacher_unrelated_candidate');
  const chordIDs=new Set(enrolled.map(c=>c.chord_id));
  const rule=(config.relation_rules??[]).find(r=>r?.relation_id===query?.relation_id&&r?.direction===query?.direction);
  const {scope,turn_id,event_id,owner_version,actor_id}=p.sentence;
  const hint=makeTeacherHint({scope,turn_id,beat_id:p.beat_id,owner_version,now_ms:p.now_ms,as_of_utc_ms:p.as_of_utc_ms,
    policy:config.teacher,query,rule,records,focus_ids:order(sources.flatMap(s=>s.focus_ids)),allowed_evidence_refs:[...relevantRefs],
    ranking:(ranking?.ranking??[]).filter(x=>chordIDs.has(x.chord_id)),
    reason,unresolved_slots:order([...enrolled.flatMap(c=>Array.isArray(c.unresolved_slots)?c.unresolved_slots:[]),
      ...(proof.reason==='no_verified_path'?['middle_term']:[])]),conflict_ids});
  if (!hint) return no('teacher_material_unavailable');
  const request_id=hint.request.request_id;
  if (teacher.memo.some(x=>x.request_id===request_id)) return no('teacher_duplicate_request');
  const saved={...hint,envelope:{scope,turn_id,event_id,owner_version,actor_id,deadline_ms:d.deadline_ms},policy_key:policyKey(config),sources};
  teacher.pending.push(saved);
  teacher.memo.push({request_id,until_ms:null});
  return {hints:[saved],status:{status:'scheduled',reason:null,request_id}};
}

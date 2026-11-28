import { cmp, digest, halfOpen, id, ms, refs, sameScope, scopeKey, unit, unique } from './contracts.mjs';
import { inferRelation } from './relation.mjs';

export const TEACHER_TTL_MS=600_000;
const HOUR_MS=3_600_000, MAX_IN_HOUR=3, DEADLINE_MS=15_000;
const QUERY_KEYS=['from_id','to_id','relation_id','direction'];
const RESULT_KEYS=['scope','turn_id','request_id','policy_version','status','major_premise','minor_premise','middle_term',
  'conclusion','euler_relations','premise_adjudications','unresolved_slots','conflicts'];
const WHY=['below_execution_line','no_scored_chords','evidence_unresolved','conflicting_premises','tied_chords','incomparable_chords'];
// Wire fields are identifiers, enums and time/score metadata only, never file bytes or prompts.
const wireID=x=>id(x)&&/^[\p{L}\p{N}_.:@-]{1,120}$/u.test(x);
const ids=x=>Array.isArray(x)&&x.every(wireID)&&unique(x).length===x.length;
const exact=(x,k)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===k.length&&k.every(y=>Object.hasOwn(x,y));
const eq=(a,b)=>digest(a)===digest(b);
const queryOK=q=>exact(q,QUERY_KEYS)&&QUERY_KEYS.every(k=>wireID(q[k]))&&q.from_id!==q.to_id;
const ruleOK=(r,q)=>wireID(r?.rule_id)&&r.relation_id===q.relation_id&&r.direction===q.direction&&r.euler_relation==='subset'&&r.transitive===true;
const order=xs=>unique(xs).sort(cmp);
const scopeOK=s=>scopeKey(s)&&Object.values(s).every(wireID);

function premiseFrom(r,scope,query,at) {
  const e=r?.conclusion;
  if(!sameScope(r?.scope,scope)||r.status!=='verified'||!wireID(r.record_id)||!halfOpen(at,r.valid_from_utc_ms,r.valid_to_utc_ms)||
     e?.relation_id!==query.relation_id||e.direction!==query.direction||![e.from_id,e.to_id].every(wireID)||
     !['positive','negative'].includes(e.polarity)||!refs(e.evidence_refs)||!e.evidence_refs.every(wireID)) return null;
  return {premise_id:r.record_id,proposition:{relation_id:e.relation_id,direction:e.direction,from_id:e.from_id,to_id:e.to_id,polarity:e.polarity},
    subject_term:e.from_id,predicate_term:e.to_id,relation:'subset',evidence_refs:order(e.evidence_refs),validity_scope:{...scope},
    valid_time:{from_utc_ms:r.valid_from_utc_ms,to_utc_ms:r.valid_to_utc_ms}};
}

export function makeTeacherHint({scope,turn_id,beat_id,owner_version,now_ms,as_of_utc_ms,policy,query,rule,records,allowed_evidence_refs,
  focus_ids=[],ranking=[],reason,unresolved_slots=[],conflict_ids=[]}={}) {
  if(policy?.enabled!==true||!wireID(policy.version)||!scopeOK(scope)||![turn_id,beat_id].every(wireID)||!ms(owner_version)||!ms(now_ms)||
     !ms(as_of_utc_ms)||!queryOK(query)||!ruleOK(rule,query)||!WHY.includes(reason)||!ids(allowed_evidence_refs)||!ids(focus_ids)||
     !ids(unresolved_slots)||!ids(conflict_ids)||!Array.isArray(records)||!Array.isArray(ranking)||
     reason==='conflicting_premises'&&!conflict_ids.length) return null;
  const admitted=new Set(allowed_evidence_refs);
  const candidates=records.map(r=>premiseFrom(r,scope,query,as_of_utc_ms)).filter(p=>p&&p.evidence_refs.every(ref=>admitted.has(ref)));
  const premises=candidates.filter(p=>conflict_ids.includes(p.premise_id)||p.subject_term===query.from_id||p.predicate_term===query.to_id)
    .sort((a,b)=>cmp(a.premise_id,b.premise_id));
  if(!premises.length||premises.length>16||unique(premises.map(p=>p.premise_id)).length!==premises.length||
     conflict_ids.some(x=>!premises.some(p=>p.premise_id===x))) return null;
  const decision_scores=ranking.flatMap(r=>wireID(r?.chord_id)&&unit(r.score_at_decision)&&wireID(r.score_version)?
    [{chord_id:r.chord_id,score_at_decision:r.score_at_decision,score_version:r.score_version}]:[]);
  const unresolved_fingerprint=digest([query,rule.rule_id,order(unresolved_slots),order(conflict_ids),
    premises.map(p=>[p.premise_id,p.proposition,p.evidence_refs])]);
  const request_id=digest([scope,turn_id,policy.version,unresolved_fingerprint]);
  return {issued_beat_id:beat_id,issued_ms:now_ms,owner_version,request:{request_id,turn_id,scope:{...scope},policy_version:policy.version,
    unresolved_fingerprint,query:{...query},rule_id:rule.rule_id,as_of_utc_ms,reason,focus_ids:order(focus_ids),
    unresolved_slots:order(unresolved_slots),conflict_ids:order(conflict_ids),decision_scores,premises}};
}

export function verifyTeacherResult(hint,result,{scope,turn_id,beat_id,now_ms,as_of_utc_ms,policy_version,review,relation_rules}={}) {
  const fail=reason=>({status:'rejected',reason,material:null});
  const q=hint?.request;
  try {
    if(!q||!sameScope(q.scope,scope)||turn_id!==q.turn_id||beat_id===hint.issued_beat_id||!ms(now_ms)||now_ms<=hint.issued_ms||
       now_ms-hint.issued_ms>=TEACHER_TTL_MS||q.policy_version!==policy_version) return fail('teacher_request_not_current');
    if(!exact(result,RESULT_KEYS)||result.request_id!==q.request_id||result.turn_id!==q.turn_id||!sameScope(result.scope,q.scope)||
       result.policy_version!==q.policy_version||!['grounded','partial','conflict','not_representable'].includes(result.status)||
       !ids(result.unresolved_slots)||!Array.isArray(result.conflicts)||!Array.isArray(result.premise_adjudications)||
       !Array.isArray(result.euler_relations)) return fail('invalid_teacher_result');
    if(result.status!=='grounded') return {status:'unresolved',reason:'teacher_not_grounded',material:null};
    if(result.unresolved_slots.length||result.conflicts.length||!ms(as_of_utc_ms)||!id(review?.version)||!Array.isArray(review.records)||
       !Array.isArray(review.adjudications)||!Array.isArray(relation_rules)) return fail('missing_teacher_review');
    const {query}=q;
    const rules=relation_rules.filter(r=>ruleOK(r,query)&&r.rule_id===q.rule_id);
    if(rules.length!==1) return fail('unknown_teacher_rule');
    const catalog=new Map();
    for(const r of review.records) {
      const p=premiseFrom(r,scope,query,as_of_utc_ms);
      if(!p) continue;
      if(catalog.has(p.premise_id)) return fail('duplicate_review_record');
      catalog.set(p.premise_id,{record:r,premise:p});
    }
    const checked=p=>p&&catalog.has(p.premise_id)&&eq(p,catalog.get(p.premise_id).premise)&&q.premises.some(x=>eq(x,p));
    const {minor_premise:minor,major_premise:major,middle_term:m,conclusion:c}=result;
    if(!checked(minor)||!checked(major)||minor.proposition.polarity!=='positive'||major.proposition.polarity!=='positive'||
       minor.subject_term!==query.from_id||major.predicate_term!==query.to_id||minor.predicate_term!==major.subject_term||
       !eq(m,{term_id:minor.predicate_term,major_term_ref:major.subject_term,minor_term_ref:minor.predicate_term})||
       !eq(c,{proposition:query,subject_term:query.from_id,predicate_term:query.to_id,relation:'subset',
          derived_from:[minor.premise_id,major.premise_id],rule_id:q.rule_id,status:'derived'})) return fail('teacher_premises_unverified');
    const edge=p=>({left_term:p.subject_term,right_term:p.predicate_term,relation:'subset',evidence_refs:p.evidence_refs});
    if(!eq(result.euler_relations,[edge(minor),edge(major)])) return fail('invalid_euler_edges');
    const adjudications=result.premise_adjudications;
    if(adjudications.length!==q.conflict_ids.length||!ids(adjudications.map(a=>a?.premise_id))||
       adjudications.some(a=>!exact(a,['premise_id','verdict','evidence_refs'])||!q.conflict_ids.includes(a.premise_id)||
         !['supported','rejected'].includes(a.verdict)||!refs(a.evidence_refs)||!ids(a.evidence_refs))) return fail('unresolved_teacher_conflict');
    const rejected=new Set();
    for(const a of adjudications) {
      const allowed=q.premises.find(p=>p.premise_id===a.premise_id)?.evidence_refs ?? [];
      const adjudicated=review.adjudications.filter(x=>x?.premise_id===a.premise_id&&sameScope(x.scope,scope)&&
        x.status==='verified'&&halfOpen(as_of_utc_ms,x.valid_from_utc_ms,x.valid_to_utc_ms));
      if(!a.evidence_refs.every(ref=>allowed.includes(ref))||adjudicated.length!==1||adjudicated[0].verdict!==a.verdict||
        !eq(adjudicated[0].evidence_refs,a.evidence_refs)) return fail('teacher_adjudication_unverified');
      if(a.verdict==='rejected') rejected.add(a.premise_id);
    }
    if(rejected.has(minor.premise_id)||rejected.has(major.premise_id)) return fail('teacher_conclusion_uses_rejected_premise');
    const records=[...catalog].filter(([key])=>!rejected.has(key)).map(([,r])=>r.record);
    const infer=rows=>inferRelation({scope,as_of_utc_ms,query,records:rows,relation_rules:rules});
    if(infer(records).status!=='derived') return fail('teacher_relation_not_closed');
    const proof=infer([catalog.get(minor.premise_id).record,catalog.get(major.premise_id).record]);
    if(proof.status!=='derived') return fail('teacher_relation_not_closed');
    return {status:'verified',reason:null,material:{request_id:q.request_id,scope:{...scope},turn_id,source_tier:'teacher_taught',
      mark:'teacher_derived',policy_version,review_version:review.version,proof,adjudications:structuredClone(adjudications),
      records:[minor,major].map(p=>structuredClone(catalog.get(p.premise_id).record))}};
  } catch(e) {
    if(e instanceof TypeError||e instanceof RangeError) return fail('invalid_teacher_result');
    throw e;
  }
}

// Called explicitly *after* the caller has committed the state via its own CAS.
// The offline adapter never discovers a provider or sends anything by default.
export function createTeacherBroker({clock,allow,ask,deadline_ms=DEADLINE_MS}={}) {
  if(typeof clock!=='function'||!ms(deadline_ms)||deadline_ms>DEADLINE_MS) throw new TypeError('Invalid teacher adapter clock/deadline');
  const attempts=new Map(), quota=new Map();
  function receipt(h,at,response,reason) {
    const {scope,turn_id,request_id}=h.request;
    return {scope:{...scope},turn_id,event_id:`teacher:${request_id}`,received_ms:Math.max(at,h.issued_ms+1),seq:0,
      actor_id:'teacher-broker',trust:'host',kind:reason?'teacher_failure':'teacher_result',
      payload:reason?{request_id,reason}:{request_id,result:response}};
  }
  async function once(h,state) {
    const q=h?.request;
    const now=clock();
    const turnDeadline = h?.envelope == null ? null : h.envelope.deadline_ms;
    if(!q||!id(q.request_id)||!sameScope(q.scope,state.scope)||!state.teacher_pending.some(p=>p.request.request_id===q.request_id&&eq(p,h))||
       state.canceled_turns.includes(q.turn_id)||!ms(now)||now<h.issued_ms||now-h.issued_ms>=TEACHER_TTL_MS||
       (h.envelope != null && (!ms(turnDeadline) || now >= turnDeadline))) return null;
    for(const [k,at] of attempts) if(now-at>=TEACHER_TTL_MS) attempts.delete(k);
    if(attempts.has(q.request_id)) return null;
    attempts.set(q.request_id,now);
    const failure=why=>receipt(h,ms(clock())?clock():now,null,why);
    try { if(typeof allow!=='function'||allow(structuredClone(q))!==true) return failure('teacher_egress_denied'); }
    catch { return failure('teacher_egress_denied'); }
    if(typeof ask!=='function') return failure('teacher_adapter_unavailable');
    for(const [account,at] of quota) {
      const fresh=at.filter(x=>now-x<HOUR_MS);
      if(fresh.length) quota.set(account,fresh); else quota.delete(account);
    }
    const key=q.scope.account_id, used=quota.get(key)??[];
    if(used.length>=MAX_IN_HOUR) return failure('teacher_quota_exhausted');
    quota.set(key,[...used,now]);
    if(deadline_ms===0) return failure('teacher_timeout');
    const abort=new AbortController(), timeout=Symbol('timeout');
    let handle;
    try {
      const deadline=new Promise(resolve=>{handle=setTimeout(()=>resolve(timeout),deadline_ms);});
      const response=await Promise.race([deadline,Promise.resolve().then(()=>ask(structuredClone(q),{signal:abort.signal}))]);
      if(response===timeout) return failure('teacher_timeout');
      if(!exact(response,RESULT_KEYS)||!eq(response.scope,q.scope)||response.turn_id!==q.turn_id||response.request_id!==q.request_id||
         response.policy_version!==q.policy_version) return failure('teacher_schema_invalid');
      return receipt(h,clock(),structuredClone(response),null);
    } catch { return failure('teacher_adapter_failure'); }
    finally {clearTimeout(handle);abort.abort();}
  }
  return Object.freeze({ async afterCommit(result,committed_state) {
    if(result?.status!=='committed'||!Array.isArray(result.teacher_hints)||!Array.isArray(committed_state?.teacher_pending)||
       !Array.isArray(committed_state.canceled_turns)||!sameScope(result.next_state?.scope,committed_state.scope)||
       committed_state.revision!==result.next_state.revision||committed_state.last_beat_id!==result.next_state.last_beat_id) return [];
    return (await Promise.all(result.teacher_hints.filter(h=>h.issued_beat_id===committed_state.last_beat_id).map(h=>once(h,committed_state)))).filter(Boolean);
  }});
}

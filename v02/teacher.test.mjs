import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTeacherHint, verifyTeacherResult, createTeacherBroker } from './teacher.mjs';

const scope={profile_id:'p',account_id:'a',conversation_id:'c'};
const query={from_id:'key',to_id:'room',relation_id:'inside',direction:'inner_to_outer'};
const rule={rule_id:'inside-v1',relation_id:'inside',direction:'inner_to_outer',transitive:true,asymmetric:true,euler_relation:'subset'};
const record=(record_id,from_id,to_id)=>({record_id,scope,status:'verified',valid_from_utc_ms:0,valid_to_utc_ms:500,
  conclusion:{from_id,to_id,relation_id:'inside',direction:'inner_to_outer',polarity:'positive',evidence_refs:[`src:${record_id}`]}});
const records=[record('minor','key','box'),record('major','box','room')];
const caseFor=(extra={})=>({scope,turn_id:'t',beat_id:'b1',owner_version:1,now_ms:100,as_of_utc_ms:100,
  policy:{version:'teach1',enabled:true},query,rule,records,allowed_evidence_refs:['src:minor','src:major'],focus_ids:['f1'],
  ranking:[{chord_id:'c1',score_at_decision:.4,score_version:'score1',arbitrary:'UNRELATED_24'}],reason:'below_execution_line',unresolved_slots:['middle_term'],...extra});
const hint=()=>makeTeacherHint(caseFor());
const review={version:'teacher-review1',records,adjudications:[]};
const resultFor=(h)=>{
  const {scope,turn_id,request_id}=h.request;
  const get=id=>h.request.premises.find(x=>x.premise_id===id);
  return {scope,turn_id,request_id,policy_version:h.request.policy_version,status:'grounded',minor_premise:get('minor'),major_premise:get('major'),
    middle_term:{term_id:'box',major_term_ref:'box',minor_term_ref:'box'},
    conclusion:{proposition:query,subject_term:'key',predicate_term:'room',relation:'subset',derived_from:['minor','major'],rule_id:'inside-v1',status:'derived'},
    euler_relations:[{left_term:'key',right_term:'box',relation:'subset',evidence_refs:['src:minor']},
      {left_term:'box',right_term:'room',relation:'subset',evidence_refs:['src:major']}],premise_adjudications:[],unresolved_slots:[],conflicts:[]};
};
const verifier=(h,result,over={})=>verifyTeacherResult(h,result,{scope,turn_id:'t',beat_id:'b2',now_ms:120,as_of_utc_ms:110,
  policy_version:'teach1',review,relation_rules:[rule],...over});

test('minimizes the request to approved same-scope structured evidence and an explicit question',()=>{
  const base=hint();
  const noisy=makeTeacherHint(caseFor({records:[{...records[0],raw:'DO_NOT_SEND'},{...records[1],full_file:'DO_NOT_SEND'},
    {...record('other','X','Z'),scope:{...scope,conversation_id:'other'}}],raw_file:'DO_NOT_SEND',credentials:'DO_NOT_SEND'}));
  assert.deepEqual(noisy.request,base.request);
  assert(!/DO_NOT_SEND|UNRELATED_24|src:other/.test(JSON.stringify(noisy)));
  assert.equal(makeTeacherHint(caseFor({reason:'permission_denied'})),null);
  assert.equal(makeTeacherHint(caseFor({allowed_evidence_refs:['src:major']})).request.premises.length,1);
});

test('the teacher conclusion must be locally re-derived from reviewed same-time edges; no action in the result',()=>{
  const h=hint(), r=resultFor(h), ok=verifier(h,r);
  assert.equal(ok.status,'verified'); assert.equal(ok.material.source_tier,'teacher_taught');
  assert.deepEqual(ok.material.proof.entity_path,['key','box','room']);
  assert.equal(verifier(h,r,{beat_id:'b1'}).status,'rejected');
  assert.equal(verifier(h,r,{as_of_utc_ms:501}).status,'rejected');
  assert.equal(verifier(h,r,{review:{...review,records:[]}}).status,'rejected');
  for(const bad of [{...r,answer:'fake'}, {...r,score:1}, {...r,middle_term:{...r.middle_term,minor_term_ref:'other'}},
    {...r,major_premise:{...r.major_premise,evidence_refs:['src:invented']}}, {...r,conclusion:{...r.conclusion,derived_from:['major','minor']}},
    {...r,scope:{...scope,conversation_id:'other'}}]) assert.equal(verifier(h,bad).status,'rejected');
});

test('broker is opt-in after commit, reserves before awaiting, and only yields a later receipt',async()=>{
  const h=hint(), seen=[];
  const committed={status:'committed',next_state:{scope,last_beat_id:'b1',revision:1,teacher_pending:[h],canceled_turns:[]},teacher_hints:[h]};
  let now=101;
  const b=createTeacherBroker({clock:()=>now,allow:()=>true,ask:async request=>{seen.push(request);now=121;return resultFor(h);}});
  assert.deepEqual(await b.afterCommit({...committed,status:'prepared'},committed.next_state),[]);
  assert.deepEqual(await b.afterCommit(committed,{...committed.next_state,canceled_turns:['t']}),[]);
  const [first,second]=await Promise.all([b.afterCommit(committed,committed.next_state),b.afterCommit(committed,committed.next_state)]);
  assert.equal(seen.length,1); assert.deepEqual(seen[0],h.request);
  assert.equal(second.length,0);
  assert.equal(first[0].kind,'teacher_result'); assert.equal(first[0].received_ms,121);
  assert.equal(first[0].payload.request_id,h.request.request_id);
  assert(!Object.hasOwn(first[0].payload,'fc_call'));
});

test('an expired turn cannot send a queued teacher request', async () => {
  const h = {...hint(), envelope:{deadline_ms:150}};
  const next_state = {scope,last_beat_id:'b1',revision:1,teacher_pending:[h],canceled_turns:[]};
  const committed = {status:'committed',next_state,teacher_hints:[h]};
  let calls = 0;
  const broker = createTeacherBroker({clock:()=>150,allow:()=>true,ask:q=>{calls++;return resultFor(h);}});
  const receipts = await broker.afterCommit(committed,next_state);
  assert.equal(calls,0);
  assert.deepEqual(receipts,[]);
});

test('timeout does not retry or return a partial success',async()=>{
  const h=hint(), committed={status:'committed',next_state:{scope,last_beat_id:'b1',revision:1,teacher_pending:[h],canceled_turns:[]},teacher_hints:[h]};
  let calls=0;
  const b=createTeacherBroker({clock:()=>101,allow:()=>true,deadline_ms:2,ask:(_, {signal})=>new Promise(resolve=>{
    calls++; signal.addEventListener('abort',()=>resolve(resultFor(h)),{once:true});
  })});
  const [receipt]=await b.afterCommit(committed,committed.next_state);
  assert.equal(receipt.kind,'teacher_failure'); assert.equal(receipt.payload.reason,'teacher_timeout');
  assert.deepEqual(await b.afterCommit(committed,committed.next_state),[]); assert.equal(calls,1);
});

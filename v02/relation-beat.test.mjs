import test from 'node:test';
import assert from 'node:assert/strict';
import { VERSION, createState, createOfflineHeart, step, buildRecallBroker } from './index.mjs';
import { createTeacherBroker } from './teacher.mjs';
import { digest } from './contracts.mjs';

const scope={profile_id:'p',account_id:'a',conversation_id:'c'};
const sa=i=>`topic:k${i}`;
const from_id='key', to_id='room', relation_id='inside', direction='inner_to_outer';
const query={from_id,to_id,relation_id,direction};
const rule={...{relation_id,direction},rule_id:'inside-v1',euler_relation:'subset',asymmetric:true,transitive:true};
const record=(record_id,from_id,to_id,polarity='positive')=>({record_id,scope,status:'verified',valid_from_utc_ms:0,valid_to_utc_ms:15_000,
  conclusion:{from_id,to_id,relation_id,direction,polarity,evidence_refs:[`src:${record_id}`]}});
const minor=record('minor','key','box'), major=record('major','box','room'), negative=record('no','key','room','negative');
const distracting=record('else','key','Z');
const mom=(r,i)=>({scope,moment_id:`m:${r.record_id}`,origin_id:`o:${r.record_id}`,occurred_utc_ms:500,terms:[],vector:{[sa(i)]:1},
  evidence_refs:r.conclusion.evidence_refs,cred:1,retention:1,relation_records:[r]});
const broker=rows=>buildRecallBroker({scope,version:'m1',window_edges_s:[0,null],scene_mode:'normalized_strength',moments:rows});
const memory=[mom(minor,24),mom(major,23),mom({...distracting,raw:'UNRELATED'},22)];
const snapshot={version:'m1',window_ids:['W1','W2']};
const competition={version:'line1',scale_id:'sc1',score_version:'s1',execution_line:.6};
const config={version:'offline1',competition,relation_rules:[rule],teacher:{enabled:true,version:'teacher1'},answer_surface:{structure_version:'zh1'},
  attention:{version:'attention1',aggregate:'mean',time_order:'newest',tie_break:'sa_id_asc'},
  read_map:{version:'map1',node_defs:[{node_id:'topic',node_version:'n1',slots:[{slot_id:'arg',type:'id',required:true}]}],
    entries:[{status:'approved',map_id:'topics',node_id:'topic',source_ref:'fixture:map',pattern:['物',{capture:'w',type:'word'}],slots:{arg:{capture:'w'}}}],
    cue_rules:[{status:'approved',rule_id:'topics',node_id:'topic',slot_id:'arg',sa_prefix:'topic:',amount_u:1}]}};
const sentence={scope,clock_epoch:'boot',kind:'sentence',turn_id:'t',event_id:'e',owner_version:1,received_ms:100,seq:0,trust:'user',actor_id:'u',
  content_ref:'src:e',payload:{text:Array.from({length:25},(_,i)=>`物k${i}`).join('，')+'？',final:true,address:'direct'}};
const catalog=Array.from({length:25},(_,i)=>({sa_id:sa(i),features:['topic'],global_idf:i}));
const initial=()=>createState({scope,clock_epoch:'boot'});
const beat=(n,events,extra={})=>({scope,schema_version:VERSION,clock_epoch:'boot',beat_id:`b${n}`,now_ms:n*200,as_of_utc_ms:10_000+n*200,
  events,queue_watermark:{complete:true},attention_catalog:catalog,recall_snapshot:snapshot,...extra});
const proofRefs=['src:minor','src:major'];
const plan={scope,turn_id:'t',context:{channel:'private',relation_scope:'peer'},act_ref:'act.inform',
  node_bindings:[{binding_id:'proof',node_id:'rel.containment_proof',slot_values:{path:[{entity_id:'key',label:'钥匙'},
    {entity_id:'box',label:'箱子'},{entity_id:'room',label:'厨房'}],edge_refs:['minor','major']},source_refs:proofRefs}],
  edges:[],must_express:['proof'],optional_allowed:[],unresolved:[],source_refs:proofRefs};
const chord=(confidence=.9, p=plan, extra={})=>({chord_id:'answer',scale_id:'sc1',gates:{permission:'pass',safety:'pass',evidence:'pass'},
  unresolved_slots:[],confidence_parts:[{part_id:'predicate',origin_id:'o:minor',evidence_refs:['src:minor'],confidence,source_tier:'self_composed'}],
  action:{kind:'answer',plan:p,approval:{status:'approved',scope,turn_id:'t',plan_digest:digest(p)}},...extra});
const proposal=(chords,extra={})=>({scope,turn_id:'t',event_id:'e',owner_version:1,deadline_ms:3000,chords,
  relation:{query,focus_ids:[sa(24),sa(23)],teacher_evidence_refs:proofRefs},...extra});
const first=(d,recall=broker(memory),settings=config)=>createOfflineHeart(settings).step(initial(),beat(1,[sentence],{decision:d}),{recall});

test('a full beat derives the same canonical path from two named foci and cannot mix in an unselected hit',async()=>{
  const result=await first(proposal([chord()]));
  assert.equal(result.routes[0].decision,'propose',result.routes[0].reason);
  assert.equal(result.routes[0].proposal.answer_payload.text,'钥匙在厨房的箱子里。');
  const r=result.trace.decision.relation;
  assert.deepEqual(r.proof.entity_path,['key','box','room']);
  assert.deepEqual(r.proof.steps.map(s=>[s.record_id,s.evidence_refs]),[['minor',['src:minor']],['major',['src:major']]]);
  assert.deepEqual(r.sources.map(s=>[s.record_id,s.focus_ids]),[['major',[sa(23)]],['minor',[sa(24)]]]);
  assert(result.trace.recall.batches.find(x=>x.focus_id===sa(22)).hits.some(x=>x.relation_record_ids.includes('else')));
});

test('a complete foreign focus cannot replace an unavailable named focus, and plan bytes cannot relabel a different ID',async()=>{
  const recall=broker(memory);
  const missing=await first(proposal([chord()]),q=>q.focus_id===sa(23)?null:recall(q));
  assert.equal(missing.routes[0].reason,'memory_unavailable');
  assert.equal(missing.trace.decision.relation.proof.status,'unresolved');
  assert.deepEqual(missing.teacher_hints,[]);
  const mismatch=structuredClone(plan);
  mismatch.node_bindings[0].slot_values.path[1].entity_id='same-label-different-box';
  const result=await first(proposal([chord(.9,mismatch)]));
  assert.equal(result.routes[0].reason,'answer_proof_mismatch');
  assert.deepEqual(result.next_state.action_records,[]);
});

test('unresolved contradiction blocks an above-line answer and hard denial does not ask the teacher',async()=>{
  const recall=broker([...memory,mom(negative,23)]);
  const d=proposal([chord()],{relation:{query,focus_ids:[sa(24),sa(23)],teacher_evidence_refs:[...proofRefs,'src:no']}});
  const result=await first(d,recall);
  assert.equal(result.routes[0].decision,'unknown');
  assert.equal(result.routes[0].reason,'conflicting_premises');
  assert.equal(result.trace.decision.relation.proof.status,'conflict');
  assert.deepEqual(result.trace.feel.native.map(x=>x.kind),['违和']);
  assert.deepEqual(result.teacher_hints[0].request.conflict_ids,['major','minor','no']);
  assert.deepEqual(result.next_state.action_records,[]);
  const denied=await first({...d,chords:[chord(.9,plan,{gates:{permission:'denied',safety:'pass',evidence:'pass'}})]},recall);
  assert.equal(denied.routes[0].decision,'denied');
  assert.deepEqual(denied.teacher_hints,[]);
});

function teacherAnswer(q) {
  const get=id=>q.premises.find(x=>x.premise_id===id);
  return {scope:q.scope,turn_id:q.turn_id,request_id:q.request_id,policy_version:q.policy_version,status:'grounded',minor_premise:get('minor'),major_premise:get('major'),
    middle_term:{term_id:'box',major_term_ref:'box',minor_term_ref:'box'},
    conclusion:{proposition:query,subject_term:'key',predicate_term:'room',relation:'subset',derived_from:['minor','major'],rule_id:rule.rule_id,status:'derived'},
    euler_relations:[{left_term:'key',right_term:'box',relation:'subset',evidence_refs:['src:minor']},
      {left_term:'box',right_term:'room',relation:'subset',evidence_refs:['src:major']}],premise_adjudications:[],unresolved_slots:[],conflicts:[]};
}
const reviewFor=(request_id,records=[minor,major])=>[{request_id,review:{version:'review1',records,adjudications:[]}}];
const resume=(request_id,confidence)=>proposal([chord(confidence)],{relation:null,resume_teacher_request_id:request_id});

test('the teacher is called only off-beat; a later verified result does not execute or change the configured line',async()=>{
  const start=await first(proposal([chord(.4)]));
  assert.equal(start.routes[0].decision,'unknown');
  assert.equal(start.routes[0].reason,'below_execution_line');
  assert.equal(start.teacher_hints.length,1);
  assert.deepEqual(start.next_state.action_records,[]);
  const [{request}]=start.teacher_hints;
  assert.deepEqual(request.focus_ids,[sa(23),sa(24)]);
  assert.deepEqual(request.premises.map(x=>x.premise_id),['major','minor']);
  assert(!JSON.stringify(request).includes('UNRELATED'));
  let calls=0;
  const adapter=createTeacherBroker({clock:()=>250,allow:()=>true,ask:q=>{calls++;return teacherAnswer(q);}});
  const [answer]=await adapter.afterCommit(start,start.next_state);
  assert.equal(answer.kind,'teacher_result');
  assert.equal(calls,1);
  assert.deepEqual(await adapter.afterCommit(start,start.next_state),[]);
  const teacher_reviews=reviewFor(request.request_id);
  const checked=step(start.next_state,beat(2,[answer],{teacher_reviews}),config);
  assert.deepEqual(checked.routes,[]);
  assert.equal(checked.trace.teacher_receipts[0].status,'verified');
  assert.deepEqual(checked.moments_to_append,[]);
  const low=step(checked.next_state,beat(3,[],{teacher_reviews,decision:resume(request.request_id,.4)}),config);
  assert.equal(low.routes[0].reason,'below_execution_line');
  assert.deepEqual(low.teacher_hints,[]);
  const absent=step(checked.next_state,beat(3,[],{decision:resume(request.request_id,.8)}),config);
  assert.equal(absent.routes[0].reason,'teacher_continuation_unavailable');
  const altered=step(checked.next_state,beat(3,[],{teacher_reviews,decision:resume(request.request_id,.4)},),
    {...config,competition:{...competition,execution_line:.1}});
  assert.equal(altered.routes[0].reason,'teacher_continuation_unavailable');
  const success=step(low.next_state,beat(4,[],{teacher_reviews,decision:resume(request.request_id,.8)}),config);
  assert.equal(success.routes[0].decision,'propose');
  assert.equal(success.routes[0].proposal.answer_payload.text,'钥匙在厨房的箱子里。');
  assert.equal(success.trace.decision.relation.source,'teacher_derived');
});

test('cancel wins over a late teacher receipt and a failed response never retries',async()=>{
  const start=await first(proposal([chord(.4)]));
  assert.equal(start.teacher_hints.length,1);
  const {request}=start.teacher_hints[0];
  const teacher=createTeacherBroker({clock:()=>220,allow:()=>false});
  const [failed]=await teacher.afterCommit(start,start.next_state);
  const done=step(start.next_state,beat(2,[failed]),config);
  assert.equal(done.trace.teacher_receipts[0].reason,'teacher_egress_denied');
  assert.deepEqual(done.next_state.teacher_pending,[]);
  const fresh={...sentence,event_id:'e2',received_ms:450};
  const retry=await createOfflineHeart(config).step(done.next_state,beat(3,[fresh],{decision:proposal([chord(.4)],{event_id:'e2'})}),{recall:broker(memory)});
  assert.deepEqual(retry.teacher_hints,[]);
  const good=createTeacherBroker({clock:()=>250,allow:()=>true,ask:teacherAnswer});
  const [answer]=await good.afterCommit(start,start.next_state);
  const cancel={scope,turn_id:'t',event_id:'cancel',received_ms:300,seq:0,trust:'user',actor_id:'u',kind:'cancel',payload:{}};
  const stopped=step(start.next_state,beat(2,[cancel,answer],{teacher_reviews:reviewFor(request.request_id),decision:resume(request.request_id,.9)}),config);
  assert.equal(stopped.trace.teacher_receipts[0].status,'ignored');
  assert(!stopped.routes.some(x=>x.decision==='propose'));
  assert.deepEqual(stopped.next_state.teacher_pending,[]);
  assert.deepEqual(stopped.next_state.action_records,[]);
});

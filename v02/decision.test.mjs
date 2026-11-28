import test from 'node:test';
import assert from 'node:assert/strict';
import { VERSION, createState, step } from './index.mjs';
import { digest } from './contracts.mjs';
import { READ_LINES } from './fc.mjs';
import { bindReadLines } from './literals.mjs';

const scope={profile_id:'spec',account_id:'a',conversation_id:'c',workspace_id:'w'};
const clock_epoch='offline';
const principal='requester';
const registry={version:'tools1',capabilities:[READ_LINES]};
const competition={version:'fixture-line',scale_id:'fixture-scale',score_version:'fixture-score',execution_line:.6};
const bare={version:'spec1',competition,tool_registry:registry,answer_surface:{structure_version:'zh1'},
  feedback_policy:{version:'charge1',scale_id:competition.scale_id,score_version:competition.score_version,chord_gain:.5,part_gain:.25}};
const initial=()=>createState({scope,clock_epoch});
const sentence=(text='读 todo.md 的第三行。', extra={})=>({scope,turn_id:'t1',event_id:'s1',owner_version:1,
  actor_id:principal,trust:'user',kind:'sentence',received_ms:100,seq:0,content_ref:'src:s1',payload:{text,final:true,address:'direct'},...extra});
const beat=(i,events,other={})=>({schema_version:VERSION,scope,beat_id:`b${i}`,clock_epoch,now_ms:200*i,as_of_utc_ms:10_000+200*i,
  queue_watermark:{complete:true},tool_registry_version:'tools1',events,...other});
const response=(source_refs=['src:s1'])=>({scope,turn_id:'t1',context:{channel:'private',relation_scope:'peer'},act_ref:'act.inform',
  node_bindings:[{binding_id:'late',node_id:'ev.arrive_late',slot_values:{actor:'我',late_by_minutes:10,modality:'forecast'},source_refs}],
  edges:[],must_express:['late'],optional_allowed:[],unresolved:[],source_refs});
const answer=(plan=response())=>({kind:'answer',plan,approval:{status:'approved',scope,turn_id:plan.turn_id,plan_digest:digest(plan)}});
const fc=(event=sentence())=>({kind:'fc',approval:{status:'approved',scope,turn_id:event.turn_id,registry_version:'tools1',
  binding_digest:digest(bindReadLines(event,'tools1'))}});
const chord=(chord_id,action,confidence=.8,extra={})=>({chord_id,action,scale_id:competition.scale_id,
  confidence_parts:[{part_id:`p:${chord_id}`,origin_id:'s1',confidence,evidence_refs:['src:s1'],source_tier:'self_composed'}],
  gates:{permission:'pass',safety:'pass',evidence:'pass'},unresolved_slots:[],...extra});
const decision=(chords,other={})=>({scope,turn_id:'t1',event_id:'s1',owner_version:1,deadline_ms:5000,chords,...other});
const start=(chords,{event=sentence(),settings=bare,extra={},packet={}}={})=>
  step(initial(),beat(1,[event],{decision:decision(chords,packet),...extra}),settings);

const event=(kind,i,proposal,payload,extra={})=>({scope,turn_id:proposal.turn_id,event_id:`${kind}:${i}`,received_ms:200+i*50,seq:i,
  trust:kind==='feedback'?'user':'host', actor_id:kind==='feedback'?principal:'executor',kind,content_ref:`src:${kind}:${i}`,
  payload:{proposal_id:proposal.proposal_id,action_key:'dispatch1',...payload},...extra});
const receipt=(i,proposal,status,other={})=>event('action_receipt',i,proposal,{status,receipt_id:`result:${i}`,owner_version:1,
  payload_digest:proposal.payload_digest,...other});
const wrong=(i,proposal,other={})=>event('feedback',i,proposal,{type:'chord_wrong',explicit:true,chord_id:'F',part_ids:['p:F'],
  source_ref:`src:feedback:${i}`,...other});

test('the winning registered FcCall carries identical bytes regardless of answer style or an unrealizable losing answer',()=>{
  const candidates=[chord('F',fc(),.9),chord('A',answer(),.7)];
  const first=start(candidates), other=start(candidates,{settings:{...bare,answer_surface:{structure_version:'empty2'}},
    packet:{directions:{register:{band:1,reason_ref:'src:style'}}}});
  for(const result of [first,other]) {
    assert.equal(result.status,'committed',result.reason);
    assert.equal(result.routes[0].decision,'propose',result.routes[0].reason);
    assert.equal(result.routes[0].proposal.action_kind,'fc');
    assert.equal(result.routes[0].proposal.fc_call.bytes,'{"name":"read_lines","args":{"path":"todo.md","start":3,"count":1}}');
    assert.equal(Object.hasOwn(result.routes[0].proposal,'answer_payload'),false);
    assert.equal(result.next_state.action_records[0].score_at_decision,.9);
    assert.equal(result.next_state.action_records[0].receipt,null);
  }
  assert.deepEqual(first.routes[0].proposal,other.routes[0].proposal);
});

test('the winning AnswerPlan is encoded without a tool registry, never as an FcCall',()=>{
  const result=start([chord('A',answer(),.9)],{event:sentence('几点到？'),extra:{tool_registry_version:'stale'}});
  assert.equal(result.routes[0].decision,'propose',result.routes[0].reason);
  assert.equal(result.routes[0].proposal.answer_payload.text,'我会晚十分钟。');
  assert.equal(Object.hasOwn(result.routes[0].proposal,'fc_call'),false);
  assert.equal(result.next_state.action_records[0].answer_trace.trace_ref,result.routes[0].proposal.answer_payload.trace_ref);
});

test('a foreign, stale, or incomplete snapshot cannot produce an action',()=>{
  for(const setup of [{packet:{owner_version:2}}, {packet:{event_id:'another'}},
    {packet:{scope:{...scope,conversation_id:'elsewhere'}}}, {extra:{queue_watermark:{complete:false}}},
    {packet:{deadline_ms:200}}, {event:sentence(undefined,{received_ms:100,trust:'ambient'})}]) {
    const result=start([chord('A',answer(),.9)],setup);
    assert.notEqual(result.routes[0].decision,'propose');
    assert.deepEqual(result.next_state.action_records,[]);
  }
});

test('an unencodable winner cannot be replaced by a second chord',()=>{
  const action=answer(); action.approval.plan_digest='bad-digest';
  const result=start([chord('A',action,.9),chord('F',fc(),.8)]);
  assert.equal(result.routes[0].reason,'answer_plan_not_approved');
  assert.deepEqual(result.next_state.action_records,[]);
});

test('an unknown FcCall outcome neither debits confidence nor opens the turn for redispatch',()=>{
  const first=start([chord('F',fc())]);
  assert.equal(first.routes[0].decision,'propose');
  const p=first.routes[0].proposal;
  const unclear=step(first.next_state,beat(2,[receipt(1,p,'unknown_commit'),wrong(2,p)]),bare);
  assert.equal(unclear.next_state.action_records[0].receipt.status,'unknown_commit');
  assert.deepEqual(unclear.chord_updates,[]);
  const newEvent=sentence(undefined,{event_id:'s2',received_ms:410});
  const retry=step(unclear.next_state,beat(3,[newEvent],{decision:decision([chord('F',fc(newEvent))],{event_id:'s2'})}),bare);
  assert.equal(retry.routes[0].reason,'turn_already_proposed');
  assert.equal(retry.next_state.action_records.length,1);
});

test('a known executed failure returns to the originating FcCall and only explicit user attribution charges frozen parts once',()=>{
  const first=start([chord('F',fc(),.8)]);
  assert.equal(first.routes[0].decision,'propose');
  const p=first.routes[0].proposal;
  const opaque=step(first.next_state,beat(2,[receipt(1,p,'failed',{actually_executed:true,execution_evidence_ref:'src:exec'})]),bare);
  assert.equal(opaque.next_state.action_records[0].receipt.status,'failed');
  assert.equal(opaque.next_state.action_records[0].receipt.actually_executed,true);
  assert.deepEqual(opaque.chord_updates,[]);
  assert.deepEqual(opaque.routes,[]);
  const result=step(opaque.next_state,beat(3,[wrong(5,p),wrong(6,p)]),bare);
  assert.equal(result.chord_updates.length,1);
  assert.equal(result.chord_updates[0].chord_delta,-.4);
  assert.equal(result.chord_updates[0].parts[0].delta,-.2);
  assert.deepEqual(result.next_state.action_records.map(r=>r.proposal_id),[p.proposal_id]);
});

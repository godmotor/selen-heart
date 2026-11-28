import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFeedback, createActionRecord } from './feedback.mjs';
import { stageStyleFeedback, publishLexicon } from './style-feedback.mjs';
import { digest } from './contracts.mjs';

const scope={profile_id:'p',account_id:'a',conversation_id:'c'};
const event=(kind,event_id,payload,extras={})=>({scope,kind,event_id,turn_id:'t',actor_id:kind==='feedback'?'requester':'host',
  trust:kind==='feedback'?'user':'host',received_ms:20,seq:0,content_ref:`spec:${event_id}`,payload,...extras});
const part=(part_id,confidence)=>({part_id,confidence,origin_id:part_id,evidence_refs:[`spec:${part_id}`],source_tier:'self_composed'});
const winner=(scores)=>({chord_id:'c',score_version:'s1',scale_id:'internal-spec',score_at_decision:scores.reduce((n,x)=>n*x,1),
  confidence_parts:scores.map((x,i)=>part(`p${i}`,x))});
const record=scores=>createActionRecord({scope,turn_id:'t',owner_version:1,principal_id:'requester',proposal_id:'proposal',
  action_kind:'fc',payload_digest:digest('fixture-fc'),winner:winner(scores),decided_ms:10});
const verified=(rec,over={})=>event('action_receipt','receipt',{proposal_id:rec.proposal_id,action_key:'action',receipt_id:'r1',
  payload_digest:rec.payload_digest,owner_version:rec.owner_version,status:'verified',actually_executed:true,verified_evidence_ref:'spec:actual',...over});
const wrong=(rec,over={},outer={})=>event('feedback','f',{type:'chord_wrong',proposal_id:rec.proposal_id,action_key:'action',chord_id:'c',
  part_ids:['p0'],explicit:true,source_ref:outer.content_ref??'spec:f',...over},{received_ms:30,...outer});
const policy={version:'offline-update-law',scale_id:'internal-spec',score_version:'s1',chord_gain:.5,part_gain:.5};
const update=(rec,events,p=policy)=>applyFeedback([rec],events,{scope,now_ms:100,policy:p});

test('only actual, specifically attributed errors affect frozen scores; a reissued event cannot debit twice',()=>{
  const rec=record([.9,.8]), f=wrong(rec);
  assert.equal(update(rec,[f]).updates.length,0);
  for(const receipt of [verified(rec,{status:'unknown_commit'}),verified(rec,{status:'failed'}),verified(rec,{actually_executed:false})]) {
    const result=update(rec,[receipt,f]);
    assert.equal(result.updates.length,0);
  }
  for(const bad of [wrong(rec,{action_key:'other'}),wrong(rec,{explicit:false}),wrong(rec,{part_ids:['nonexistent']}),
    wrong(rec,{}, {actor_id:'else'}),wrong(rec,{}, {scope:{...scope,conversation_id:'else'}})]) assert.equal(update(rec,[verified(rec),bad]).updates.length,0);
  const good=update(rec,[verified(rec),f,wrong(rec,{}, {event_id:'new-delivery',content_ref:'spec:other'})]);
  assert.equal(good.updates.length,1);
  const got=good.updates[0];
  assert.equal(got.score_at_decision,.9*.8);
  assert.equal(got.score_version,'s1');
  assert.equal(got.chord_delta,-(.9*.8)*.5);
  assert.deepEqual(got.parts.map(p=>[p.part_id,p.confidence_at_decision,p.delta]),[['p0',.9,-.9*.5]]);
  assert.equal(rec.receipt,null);
  const low=record([.7,.6]);
  assert(got.chord_delta < update(low,[verified(low),wrong(low)]).updates[0].chord_delta);
  assert(got.parts[0].delta < update(low,[verified(low),wrong(low)]).updates[0].parts[0].delta);
  const unset=update(rec,[verified(rec),f],null).updates[0];
  assert.equal(unset.chord_delta,null); assert.equal(unset.parts[0].delta,null);
});

test('explicit confirmation marks just the sourced part and cannot be impersonated by a host error',()=>{
  const rec=record([.9,.8]);
  const confirm=wrong(rec,{type:'part_confirmed_correct',part_ids:['p1']});
  const got=update(rec,[verified(rec),confirm,wrong(rec,{}, {trust:'host'})]);
  assert.deepEqual(got.updates.map(u=>[u.type,...u.parts.map(p=>[p.part_id,p.source_tier])]),[['part_confirmed_correct',['p1','user_confirmed_correct']]]);
});

const key={scope,channel:'private',relation_scope:'peer',axis_id:'register',band:0,G_level:'G5',slot_id:'check_completed',
  semantic_node_or_edge:'ev.check',construction_id:'svo',speech_act:'act.inform',guard_id:'checklist'};
const row={key,entry_id:'L0',surface:'已经核对完',status:'approved',source_ref:'spec:old',criterion_id:'check.completed'};
const other={...row,entry_id:'L1',key:{...key,band:-1,construction_id:'topic_comment'},surface:'核对完了'};
const lexicon={version:'lex1',entries:[other,row]};
const trace={turn_id:'t',scope,trace_ref:'trace-old',lexicon_version:'lex1',semantic_signature:'semantic-data',
  requested_bands:{register:{band:-1}},effective_bands:{register:0},slot_realizations:[{key,entry_id:'L0',criterion_id:'check.completed'}]};
const style=(payload)=>event('feedback','fs',{target_trace_ref:trace.trace_ref,explicit:true,...payload});

test('style replacement remains a candidate until independent review and affects only the actual effective cell',()=>{
  const feedback=style({type:'word_replace',slot_index:0,old_entry_id:'L0',surface:'已经查对完'});
  const staged=stageStyleFeedback(trace,feedback);
  assert.equal(staged.status,'candidate'); assert.equal(staged.delta.key.band,0); assert.equal(lexicon.entries[1].status,'approved');
  const args={current:lexicon,delta:staged.delta};
  const approval={status:'approved',scope,delta_digest:digest(staged.delta),base_version:'lex1',next_version:'lex2',approved_by:'reviewer',
    entry_id:'L2',criterion_id:'check.completed',semantic_equivalence:'verified',naturalness:'reviewed',source_ref:'spec:review'};
  assert.equal(publishLexicon({...args,approval:{...approval,status:'reviewed'}}).lexicon,lexicon);
  assert.equal(publishLexicon({...args,approval:{...approval,criterion_id:'new-meaning'}}).lexicon,lexicon);
  const done=publishLexicon({...args,approval});
  assert.equal(done.status,'published');
  assert.deepEqual(done.lexicon.entries.map(x=>[x.entry_id,x.status,x.key.band]),[['L1','approved',-1],['L2','approved',0],['L0','inactive',0]]);
  assert.deepEqual(lexicon.entries,[other,row]);
  assert.equal(publishLexicon({...args,current:done.lexicon,approval}).reason,'lexicon_version_conflict');
  assert.equal(stageStyleFeedback(trace,style({type:'word_replace',slot_index:0,old_entry_id:'L1',surface:'查对完了'})).status,'rejected');
});

test('direction feedback changes one axis only, starts from the actual detail band, and writes no lexicon entry',()=>{
  const t={...trace,requested_bands:{detail:{band:1}},effective_bands:{detail:0}};
  assert.deepEqual(stageStyleFeedback(t,style({type:'answer_order_first'})).directions,{answer_order:{band:1,reason_ref:'spec:fs'}});
  assert.deepEqual(stageStyleFeedback(t,style({type:'shorter'})).directions,{detail:{band:-1,reason_ref:'spec:fs'}});
  assert.equal(stageStyleFeedback(t,style({type:'ambiguous'})).status,'rejected');
});

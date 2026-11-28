import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeAnswer } from './answer.mjs';
import { encodeFc, READ_LINES } from './fc.mjs';
import { bindReadLines } from './literals.mjs';
import { digest } from './contracts.mjs';

const scope = { profile_id:'fixture',account_id:'a',conversation_id:'private',workspace_id:'w' };
const context = { channel:'private',relation_scope:'fixture-peer' };
const node = (binding_id,node_id,slot_values) => ({binding_id,node_id,slot_values,source_refs:[`spec:${binding_id}`]});
const plan = (node_bindings, edges = [], optional_allowed = []) => ({scope,turn_id:'t',act_ref:'act.inform',context,node_bindings,edges,optional_allowed,
  must_express:[...node_bindings.map(n=>n.binding_id),...edges.map(e=>e.edge_binding_id)].filter(x=>!optional_allowed.includes(x)),unresolved:[],source_refs:['spec:plan']});
const check = plan([node('C','ev.check',{actor:'我',theme:'这份清单',theme_ref:'list',theme_kind:'checklist',aspect:'completed'})]);
check.packaging = { topic_ref:'list', topic_unique:true };
const entry = (band,construction_id,entry_id,surface) => ({key:{scope,...context,axis_id:'register',band,G_level:'G5',slot_id:'check_completed',
  semantic_node_or_edge:'ev.check',construction_id,speech_act:'act.inform',guard_id:'checklist'},entry_id,surface,status:'approved',source_ref:`spec:${entry_id}`,criterion_id:'check.completed'});
const lexicon = {version:'lex1',entries:[entry(-1,'topic_comment','L1','核对完了'),entry(0,'svo','L0','已经核对完'),entry(1,'jiang_disposal','L3','核对完毕')]};
const surface = {structure_version:'zh-1',lexicon};
const approvalFor = p => ({status:'approved',turn_id:p.turn_id,scope:p.scope,plan_digest:digest(p)});
const render = (p, directions = {}, s = surface) => encodeAnswer({plan:p,approval:approvalFor(p),surface:s,directions});

test('topic-comment uses the same semantic plan and records exact same-band UTF-8 word slots', () => {
  const base=render(check), oral=render(check,{register:{band:-1,reason_ref:'explicit:oral'}}), formal=render(check,{register:{band:1}});
  assert.equal(base.payload?.text,'我已经核对完这份清单。');
  assert.equal(oral.payload?.text,'这份清单，我核对完了。');
  assert.equal(formal.payload?.text,'我已将这份清单核对完毕。');
  assert.equal(base.trace.semantic_signature,oral.trace.semantic_signature);
  assert.equal(oral.trace.structure_path.find(x=>x.level==='G3').construction_id,'topic_comment');
  const slot=oral.trace.slot_realizations[0];
  assert.equal(slot.entry_id,'L1'); assert.equal(slot.key.band,-1);
  assert.equal(Buffer.from(oral.payload.text).subarray(slot.start_byte,slot.end_byte).toString(),'核对完了');
  assert.deepEqual(oral.trace.requested_bands.register,{band:-1,origin:'explicit',reason_ref:'explicit:oral'});
});

test('topic ambiguity or an empty target band rolls back structure and vocabulary together', () => {
  const ambiguous=render({...check,packaging:{topic_ref:'list',topic_unique:false}},{register:{band:-1}});
  const missing=render(check,{register:{band:-1}},{...surface,lexicon:{version:'empty-oral',entries:lexicon.entries.slice(1)}});
  for (const x of [ambiguous,missing]) {
    assert.equal(x.payload?.text,'我已经核对完这份清单。');
    assert.equal(x.trace.effective_bands.register,0);
    assert.equal(x.trace.slot_realizations[0].entry_id,'L0');
    assert.equal(x.trace.structure_path.find(y=>y.level==='G3').construction_id,'svo');
  }
  assert.equal(render(check,{}, {...surface,lexicon:{version:'empty',entries:[]}}).reason,'answer_unrealizable');
  assert.equal(encodeAnswer({plan:{...check,turn_id:'changed'},approval:approvalFor(check),surface}).reason,'answer_plan_not_approved');
});

test('cause order changes expression but no edge is invented or reversed', () => {
  const edge={edge_binding_id:'c2r',edge_type:'rel.cause',from_binding_id:'C',to_binding_id:'R',source_refs:['spec:c2r']};
  const nodes=[node('C','ev.traffic_jam',{place:'路上',aspect:'occurred'}),node('R','ev.arrive_late',{actor:'我',late_by_minutes:10,modality:'forecast'})];
  const s={...surface,lexicon:{version:'cause-1',entries:[
    ...[[-1,'cause_first'],[0,'cause_first'],[1,'result_first']].flatMap(([band,construction_id])=>
      (band===1?[['cause_marker','因为']]:[['cause_marker','因为'],['result_marker','所以']]).map(([slot_id,surface])=>({
        key:{scope,...context,axis_id:'answer_order',band,G_level:'G2',slot_id,semantic_node_or_edge:'rel.cause',construction_id,
          speech_act:'act.inform',guard_id:'grounded_cause'},entry_id:`${band}:${slot_id}`,surface,status:'approved',source_ref:'spec:link',criterion_id:'rel.cause'}))) ]}};
  const p=plan(nodes,[edge]), a=render(p,{answer_order:{band:-1}},s), b=render(p,{answer_order:{band:1}},s);
  assert.equal(a.payload?.text,'因为路上堵车了，所以我会晚十分钟。');
  assert.equal(b.payload?.text,'我会晚十分钟，因为路上堵车了。');
  assert.equal(a.trace.semantic_signature,b.trace.semantic_signature);
  assert.deepEqual(b.trace.structure_path.find(x=>x.level==='G2').direction,['C','R']);
  assert(!/因为|所以/.test(render(plan(nodes),{answer_order:{band:1}},s).payload.text));
});

test('verified receipt keeps object, line, result and provenance; confirmation cannot claim success', () => {
  const body={status:'verified',path:'todo.md',line:3,result:'牛奶',evidence_ref:'obs:v1'};
  const good=render(plan([node('r','receipt.read_line',body)]),{detail:{band:-1}});
  assert.equal(good.payload?.text,'todo.md 第3行是「牛奶」（依据：obs:v1）。');
  const waiting=render(plan([node('r','receipt.read_line',{status:'awaiting_confirmation',path:'todo.md',line:3})]));
  assert.equal(waiting.payload?.text,'读取 todo.md 第3行，等你确认。');
  assert.equal(render(plan([node('r','receipt.read_line',{...body,status:'awaiting_confirmation'})])).payload,null);
  assert.equal(render(plan([node('r','receipt.read_line',{...body,evidence_ref:''})])).payload,null);
});

test('answer variants do not enter the registered FcCall serialization', () => {
  const event={scope,turn_id:'t',event_id:'e',actor_id:'a',trust:'user',content_ref:'src:e',payload:{text:'读 todo.md 的第三行。',address:'direct',final:true}};
  const registry={version:'r1',capabilities:[READ_LINES]};
  const binding=bindReadLines(event,'r1');
  const approval={status:'approved',scope,turn_id:'t',registry_version:'r1',binding_digest:digest(binding)};
  const call=(directions,surface) => encodeFc({binding,event,registry,approval,directions,surface}).call;
  assert.equal(call({},surface).bytes,'{"name":"read_lines","args":{"path":"todo.md","start":3,"count":1}}');
  assert.deepEqual(call({register:{band:1}},{...surface,lexicon:{version:'empty',entries:[]}}),call({},surface));
});

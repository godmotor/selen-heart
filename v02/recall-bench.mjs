// Offline synthetic throughput probe; see RECALL.md for timing boundaries.
import assert from 'node:assert/strict';
import os from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import * as local from './index.mjs';

export const scope = { profile_id:'probe', account_id:'probe', conversation_id:'probe' };
export const focusCount = 24;
export const sa = i => `topic:k${i}`;
export const catalog = Array.from({length:focusCount}, (_,i)=>({sa_id:sa(i), features:['topic'], global_idf:i}));
const text = Array.from({length:focusCount}, (_,i)=>`物k${i}`).join('，')+'。';
export const config = {version:'probe',attention:{version:'offline',aggregate:'mean',time_order:'newest',tie_break:'sa_id_asc'},
  read_map:{version:'m1',node_defs:[{node_id:'topic',node_version:'n1',slots:[{slot_id:'word',type:'id',required:true}]}],
    entries:[{map_id:'topics',node_id:'topic',status:'approved',pattern:['物',{capture:'w',type:'word'}],
      slots:{word:{capture:'w'}},source_ref:'probe:topics'}],
    cue_rules:[{rule_id:'topics-u',status:'approved',node_id:'topic',slot_id:'word',sa_prefix:'topic:',amount_u:1}]} };
export const sentence = (received_ms)=>({kind:'sentence',event_id:'s1',turn_id:'t1',owner_version:1,scope,received_ms,seq:1,
  actor_id:'user',trust:'user',content_ref:'probe:s1',payload:{text,final:true,address:'direct'}});
export const settings = {scope,version:'mem1',window_edges_s:[0,null],scene_mode:'normalized_strength'};
export const environment = () => ({node:process.version,cpu:os.cpus()[0].model,arch:process.arch,os:os.version(),memory_bytes:os.totalmem()});
export function distribution(xs) {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a,b)=>a-b);
  const q = p => +sorted[Math.ceil(p*sorted.length)-1].toFixed(3);
  return {p50_ms:q(.5),p95_ms:q(.95),max_ms:q(1)};
}
const arms = Object.fromEntries(['selective','common'].map(name=>[name,catalog.map(x=>({...x,terms:[name==='common'?'common':x.sa_id]}))]));
const input = {schema_version:local.VERSION,scope,clock_epoch:'probe',beat_id:'b1',now_ms:200,as_of_utc_ms:10_200,
  queue_watermark:{complete:true},events:[sentence(100)],recall_snapshot:{version:'mem1',window_ids:['W1','W2']}};
const previous = local.createState({scope,clock_epoch:'probe',now_ms:0});
const summarize = rows => ({rounds:rows.length,collect:distribution(rows.map(x=>x.collect_ms)),
  collect_all_ready:distribution(rows.filter(x=>x.ready===focusCount).map(x=>x.collect_ms)),
  step:distribution(rows.map(x=>x.step_ms)),all_ready:rows.filter(x=>x.ready===focusCount).length,
  collect_over_8:rows.filter(x=>x.collect_ms>8).length,collect_over_20:rows.filter(x=>x.collect_ms>20).length,
  all_ready_over_20:rows.filter(x=>x.collect_ms>20 && x.ready===focusCount).length,
  timeout_rounds:rows.filter(x=>x.timeouts>0).length,timeout_foci:rows.reduce((a,x)=>a+x.timeouts,0),
  at_or_after_cutoff_ready_foci:rows.some(x=>x.late_ready==null) ? null : rows.reduce((a,x)=>a+x.late_ready,0)});

async function measure({heart,broker,hasMonotonicCutoff},deadline,arm) {
  const calls = new Map();
  let first, end, cutoff;
  const start = performance.now();
  const result = await heart.step(previous,{...input,attention_catalog:arms[arm]},{recall_deadline_ms:deadline,
    readControlRevision() { end=performance.now(); return 0; },
    recall(q,ctx) {
      first ??= performance.now(); cutoff ??= ctx?.deadline_ms;
      const row = {focus_id:q.focus_id}; calls.set(q.focus_id,row);
      function received(value) { row.returned_ms=performance.now(); return value; }
      const value = broker(q,ctx);
      return value?.then ? value.then(received) : received(value);
    },
  });
  const step_ms = performance.now()-start;
  assert.equal(result.status,'committed');
  assert(Number.isFinite(first) && Number.isFinite(end) && first <= end);
  const batches = result.trace.recall.batches;
  assert.equal(batches.length,focusCount);
  assert.equal(new Set(batches.map(x=>x.focus_id)).size,focusCount);
  assert(batches.every(x=>x.status==='ready' || (x.status==='memory_unavailable' && x.reason==='recall_timeout' && !x.hits.length)));
  const foci = batches.map(x=>({id:x.focus_id,status:x.status,reason:x.reason,hits:x.hits.length,
    adapter_return_ms:calls.get(x.focus_id)?.returned_ms == null ? null : calls.get(x.focus_id).returned_ms-first}));
  const ready = foci.filter(x=>x.status==='ready').length;
  assert.equal(Number.isFinite(cutoff),hasMonotonicCutoff,'unexpected cutoff instrumentation');
  const late_ready = hasMonotonicCutoff
    ? foci.filter(x=>x.status==='ready' && calls.get(x.id)?.returned_ms >= cutoff).length
    : null;
  if (hasMonotonicCutoff) assert.equal(late_ready,0,'new scheduler accepted a reply observed at/past its own cutoff');
  return {collect_ms:end-first,step_ms,cutoff_ms_from_first_call:cutoff==null?null:cutoff-first,
    dispatched:calls.size,ready,timeouts:focusCount-ready,late_ready,foci};
}

// Isolate pruning from scene work and batch reuse. All docs have 'common';
// only the first block has 'anchor'. Ranking scores are exact across modes.
function pruningControl(moments,rounds) {
  const skew = moments.map((m,i)=>({...m,terms:i<64?['common','anchor']:['common','pad1','pad2','pad3','pad4']}));
  const q = {scope,beat_id:'skew',turn_id:'skew',sa_id:'scene-off',focus_id:'lexical-only',as_of_utc_ms:input.as_of_utc_ms,
    memory_version:settings.version,window_ids:input.recall_snapshot.window_ids,terms:['common','anchor'],vector:{},new_chunks:[]};
  const opt = {...settings,moments:skew};
  const b = local.buildRecallBroker(opt), e = local.buildRecallBroker({...opt,lexical_mode:'exhaustive'});
  const samples = {exhaustive:[],bmw:[]}, expected=e(q);
  assert.deepEqual(b(q),expected);
  for (let i=0;i<rounds+6;i++) for (const mode of i%2?['bmw','exhaustive']:['exhaustive','bmw']) {
    const start=performance.now();
    const result=(mode==='bmw'?b:e)(q), t=performance.now()-start;
    assert.equal(result.status,'ready');
    if (i>=6) samples[mode].push(t);
  }
  const work = {};
  for (const mode of ['exhaustive','bmw']) {
    const got=local.buildRecallBroker({...opt,lexical_mode:mode},{onLexicalWork:x=>{work[mode]=x;}})(q);
    assert.deepEqual(got,expected);
  }
  assert(work.bmw.blocks_skipped>0 && work.bmw.candidates_scored<work.exhaustive.candidates_scored);
  return {query:q,hits:expected.hits,work,samples,wall:Object.fromEntries(Object.entries(samples).map(([k,v])=>[k,distribution(v)]))};
}

async function main() {
  const {values} = parseArgs({options:{frozen:{type:'string'},size:{type:'string',default:'10000'},rounds:{type:'string',default:'80'}}});
  const docCount=Number(values.size), rounds=Number(values.rounds), warm=6, soft=20, complete=4000;
  assert(Number.isSafeInteger(docCount)&&docCount>=1000&&docCount<=100000&&Number.isSafeInteger(rounds)&&rounds>=1&&rounds<=300);
  const frozenPath = values.frozen && resolve(values.frozen);
  const frozen = frozenPath && await import(pathToFileURL(frozenPath).href);
  const moments = Array.from({length:docCount},(_,i)=>({scope,moment_id:`m${i}`,origin_id:`o${i}`,
    occurred_utc_ms:1000+i%10,terms:['common',sa(i%focusCount)],vector:{[sa(i%focusCount)]:1},
    evidence_refs:[`probe:${i}`],cred:.7,retention:1+(i%7)/8}));
  const options={...settings,moments};
  const variants=Object.fromEntries([...(frozen?[['frozen',frozen]]:[]),['exhaustive',local],['bmw',local]].map(([name,rt])=>{
    const t=performance.now();
    const broker=rt.buildRecallBroker({...options,...(name==='exhaustive'?{lexical_mode:'exhaustive'}:{})});
    const build_ms=performance.now()-t;
    return [name,{broker,build_ms,hasMonotonicCutoff:name!=='frozen',heart:rt.createOfflineHeart(config)}];
  }));
  const plans=Object.fromEntries(Object.keys(arms).map(arm=>{
    const prepared=local.prepareBeat(previous,{...input,attention_catalog:arms[arm]},config);
    assert.equal(prepared.status,'prepared');
    assert.equal(prepared.recall_requests.length,focusCount);
    return [arm,prepared.recall_requests];
  }));
  const tags=Object.keys(variants), checks={}, work={};
  for (const [arm,qs] of Object.entries(plans)) {
    const reference=qs.map(q=>variants.exhaustive.broker(q));
    const context=Object.freeze({signal:new AbortController().signal,deadline_ms:performance.now()+complete});
    const metrics=[];
    const debug=local.buildRecallBroker(options,{onLexicalWork:x=>metrics.push(x)});
    const actual=await Promise.all(qs.map(q=>debug(q,context)));
    assert.deepEqual(actual,reference,`${arm} BMW complete context vs exhaustive`);
    if (frozen) assert.deepEqual(qs.map(q=>variants.frozen.broker(q)),reference,`${arm} frozen vs exhaustive`);
    checks[arm]={foci:qs.length,frozen_checked:!!frozen,representative:{query:qs[0],result:reference[0]}};
    assert.equal(metrics.length,focusCount);
    work[arm]=metrics.reduce((r,x)=>({cache_reused:r.cache_reused+Number(x.cached),
      candidates_scored:r.candidates_scored+x.candidates_scored,postings_visited:r.postings_visited+x.postings_visited,
      blocks_skipped:r.blocks_skipped+x.blocks_skipped,wand_jumps:r.wand_jumps+x.wand_jumps}),
      {cache_reused:0,candidates_scored:0,postings_visited:0,blocks_skipped:0,wand_jumps:0});
  }
  const grid=Object.keys(arms).flatMap(arm=>[soft,complete].flatMap(deadline=>tags.map(variant=>({arm,deadline,variant,samples:[]}))));
  for (let i=0;i<rounds+warm;i++) {
    const order=i%2===0?grid:[...grid].reverse();
    const offset=Math.floor(i/2)%order.length;
    for (const cell of [...order.slice(offset),...order.slice(0,offset)]) {
      const sample=await measure(variants[cell.variant],cell.deadline,cell.arm);
      if (cell.deadline===complete) assert.equal(sample.ready,focusCount,'complete arm was clipped');
      if (i>=warm) cell.samples.push(sample);
    }
  }
  const stats=Object.fromEntries(Object.entries(plans).map(([arm,qs])=>{
    const span=xs=>[Math.min(...xs),Math.max(...xs)];
    return [arm,{lexical_df:span(qs.map(q=>moments.filter(m=>q.terms.some(t=>m.terms.includes(t))).length)),
      scene_df:span(qs.map(q=>moments.filter(m=>Object.hasOwn(m.vector,q.sa_id)).length))}];
  }));
  const pruning=docCount===10000?pruningControl(moments,rounds):null;
  console.log(JSON.stringify({environment:environment(),docCount,focusCount,rounds,warm,deadline_ms:soft,complete_deadline_ms:complete,
    built_ms:Object.fromEntries(tags.map(k=>[k,variants[k].build_ms])),stats,checks,work,pruning,
    cells:grid.map(g=>({...g,summary:summarize(g.samples)}))},null,2));
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) await main();

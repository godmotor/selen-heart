// Controlled switch A/B through the public offline host seam; synthetic only.
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { createOfflineHeart, createRecallMemory, createState, VERSION } from './index.mjs';
import { scope, sa, settings, config, catalog, sentence, distribution, environment } from './recall-bench.mjs';

const base=1_000_000, target={scope,moment_id:'m-review',origin_id:'origin-review',occurred_utc_ms:base-700_000,
  terms:['seed-review'],vector:{[sa(0)]:1},evidence_refs:['probe:review'],cred:.2,retention:1};
const unrelated={...target,moment_id:'m-unrelated',origin_id:'origin-unrelated',occurred_utc_ms:base,
  terms:['seed-unrelated'],vector:{[sa(1)]:1},evidence_refs:['probe:unrelated'],cred:.7};
const attention_catalog=catalog.map(x=>({...x,terms:['not-in-the-lexical-index']}));
const control_revision=0, clock_epoch='probe', n=80, warm=6;

function host(enabled) {
  const memory=createRecallMemory({...settings,moments:[target,unrelated]});
  const heart=createOfflineHeart(config,{memory,...(enabled?{resting_review:true}:{})});
  let state=createState({scope,clock_epoch}), beat=0, queue_empty=true, foreground_pending=false;
  const activity=()=>({scope,clock_epoch,state_revision:state.revision,control_revision,queue_empty,foreground_pending});
  async function commit(now_ms,events=[]) {
    const start=performance.now();
    if (events.length) { queue_empty=false; foreground_pending=true; heart.interruptReview(); }
    const result=await heart.step(state,{scope,clock_epoch,control_revision,schema_version:VERSION,beat_id:`b${++beat}`,
      now_ms,as_of_utc_ms:base+now_ms,events,queue_watermark:{complete:true},attention_catalog,
      recall_snapshot:memory.snapshot().manifest});
    const elapsed_ms=performance.now()-start;
    assert.equal(result.status,'committed',result.reason);
    state=result.next_state;
    queue_empty=true; foreground_pending=false;
    return {result,elapsed_ms};
  }
  async function quiet(now,wait) {
    const {result,elapsed_ms}=await commit(now);
    assert.equal(result.trace.turn_id,null);
    assert.equal(result.trace.recall.status,'not_requested');
    for (const x of [result.moments_to_append,result.next_state.chunks,result.routes,result.teacher_hints]) assert.deepEqual(x,[]);
    return {review:wait?await heart.afterCommit(result,{readActivity:activity}):null,elapsed_ms,result};
  }
  return {memory,heart,activity,commit,quiet};
}
const observe=(result,origin)=>{
  const b=result.trace.recall.batches.find(x=>x.focus_id===sa(0));
  const hit=b?.hits.find(x=>x.origin_id===origin);
  return {status:b?.status??null,reason:b?.reason??null,origin_id:hit?.origin_id??null,
    evidence_refs:hit?.evidence_refs??[],path:hit?.recall_path??[]};
};
function avail(moment,now) {
  const at=base+now, last=Math.max(moment.last_recalled_utc_ms??moment.occurred_utc_ms,moment.last_reviewed_utc_ms??moment.occurred_utc_ms);
  return (1-Math.exp(-(at-moment.occurred_utc_ms)/2000))/(1+(at-last)/1000/(600*moment.retention))*moment.cred;
}
async function run(enabled,scenario) {
  const h=host(enabled), initial=h.memory.snapshot();
  const start=await h.quiet(0,true);
  assert.equal(start.review.status,'not_requested');
  const idle=await h.quiet(3000,false);
  const launched=performance.now();
  const job=h.heart.afterCommit(idle.result,{readActivity:h.activity});
  let f, review, review_ms, observation_ms;
  if (scenario==='quiet') {
    review=await job; review_ms=performance.now()-launched;
    observation_ms=603_000;
    f=await h.commit(observation_ms,[sentence(observation_ms)]);
  } else {
    // Review registers its first yield before this callback; the host admits
    // and interrupts with a real sentence before a background publication.
    await setImmediate();
    observation_ms=3200;
    f=await h.commit(observation_ms,[sentence(observation_ms)]);
    review=await job;
  }
  const current=h.memory.snapshot(), after=h.memory.getMoment(target.origin_id);
  const updated=review.status==='reviewed';
  assert.deepEqual(after,updated?{...target,retention:1.25,last_reviewed_utc_ms:base+3000}:target);
  assert.deepEqual(h.memory.getMoment(unrelated.origin_id),unrelated);
  assert.equal(current===initial,!updated);
  if (!enabled) assert.deepEqual(review,{status:'not_requested',reason:'review_disabled'});
  if (scenario==='interrupt') assert(!updated,'foreground queue admission did not veto publication');
  const observed=observe(f.result,target.origin_id);
  const path=observed.path.find(x=>x.channel==='scene');
  if (path) {
    assert.equal(path.availability,avail(after,observation_ms));
    assert.deepEqual(observed.evidence_refs,target.evidence_refs);
  }
  assert.equal(f.result.trace.recall.batches.length,24);
  assert(['ready','no_evidence','memory_unavailable'].includes(observed.status));
  if (observed.status!=='memory_unavailable') assert.equal(!!path,scenario==='interrupt'||updated);
  return {review,initial_version:initial.manifest.version,published_version:current.manifest.version,target:after,
    idle_step_ms:idle.elapsed_ms,review_ms:review_ms??null,foreground_step_ms:f.elapsed_ms,observation_ms,
    modeled_availability:avail(after,observation_ms),foreground_observation:observed,
    foreground_trace_status:f.result.trace.recall.status};
}
const samples={quiet:{off:[],on:[]},interrupt:{off:[],on:[]}};
for (let i=0;i<n+warm;i++) for (const scenario of i%2?['interrupt','quiet']:['quiet','interrupt']) {
  for (const flag of i%2?['on','off']:['off','on']) {
    const row=await run(flag==='on',scenario);
    if(i>=warm) samples[scenario][flag].push(row);
  }
}
const summarize=rows=>({rounds:rows.length,reviewed:rows.filter(x=>x.review.status==='reviewed').length,
  interrupted:rows.filter(x=>x.review.status==='interrupted').length,
  reasons:rows.reduce((out,x)=>{const key=x.review.reason??x.review.status; out[key]=(out[key]??0)+1; return out;},{}),
  scene_hit:rows.filter(x=>x.foreground_observation.path.some(p=>p.channel==='scene')).length,
  foreground_unavailable:rows.filter(x=>x.foreground_trace_status==='memory_unavailable').length,
  availability_range:[Math.min(...rows.map(x=>x.modeled_availability)),Math.max(...rows.map(x=>x.modeled_availability))],
  idle_step:distribution(rows.map(x=>x.idle_step_ms)),review:distribution(rows.flatMap(x=>x.review_ms==null?[]:[x.review_ms])),
  foreground_step:distribution(rows.map(x=>x.foreground_step_ms))});
const summaries=Object.fromEntries(Object.entries(samples).map(([s,entries])=>[s,Object.fromEntries(Object.entries(entries).map(([k,v])=>[k,summarize(v)]))]));
assert(summaries.quiet.on.reviewed>0 && summaries.quiet.on.scene_hit>0,'no verified stronger retrieval in the enabled arm');
assert.equal(summaries.quiet.off.scene_hit,0);
assert.equal(summaries.interrupt.on.reviewed,0);
console.log(JSON.stringify({environment:environment(),n,warm,initial_target:target,scenario_times_ms:{idle:3000,quiet_query:603000,interrupt_query:3200},summaries,samples},null,2));

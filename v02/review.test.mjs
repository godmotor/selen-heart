import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { VERSION, createState, createOfflineHeart, createRecallMemory } from './index.mjs';

const scope = {profile_id:'p',account_id:'a',conversation_id:'c'};
const at = 1_000_000;
const other = {...scope, conversation_id:'o'};
const memo = (n, extra={}) => ({scope, moment_id:`m${n}`, origin_id:`o${n}`, occurred_utc_ms:at-700_000,
  terms:[`word${n}`], vector:{a:1}, cred:1, retention:1, evidence_refs:[`source:${n}`], ...extra});
const options = {scope, version:'v', scene_mode:'normalized_strength', window_edges_s:[0, null]};
const event = {scope,event_id:'s',turn_id:'t',owner_version:1,actor_id:'user',kind:'sentence',received_ms:0,seq:0,
  trust:'user',payload:{text:'石头。',final:true,address:'direct'},content_ref:'source:s'};
function rig(moments, {enabled=true, revised={}, memory=createRecallMemory({...options,moments,...revised})}={}) {
  const heart = createOfflineHeart({version:'test'}, {memory, resting_review:enabled});
  let state = createState({scope,clock_epoch:'boot'}), serial = 0;
  const live = {scope, clock_epoch:'boot', state_revision:0, control_revision:0, queue_empty:true, foreground_pending:false};
  async function step(now, extra={}, {register=true}={}) {
    const snap = memory.snapshot();
    const next = await heart.step(state, {schema_version:VERSION, scope, clock_epoch:'boot', as_of_utc_ms:at+now,
      now_ms:now, beat_id:`b${++serial}`, queue_watermark:{complete:true}, events:[], recall_snapshot:snap.manifest,
      control_revision:live.control_revision, ...extra});
    assert.equal(next.status,'committed',next.reason);
    state = next.next_state;
    live.state_revision = state.revision;
    const after = () => heart.afterCommit(next,{readActivity:()=>({...live})});
    return register ? await after() : {next,after};
  }
  return {memory, heart, live, step, setState:update=>{state={...state,...update};}};
}
const query = (snap, now) => ({scope, beat_id:'query', turn_id:'t', focus_id:'a', sa_id:'a',
  memory_version:snap.manifest.version, window_ids:snap.manifest.window_ids, as_of_utc_ms:at+now,
  vector:{a:1}, terms:[], new_chunks:[{chunk_id:'r',class:'R',amount_u:1}]});
const row = (batch,n) => batch.hits.find(h=>h.origin_id===`o${n}`).recall_path[0].availability;

test('quiet review selects earliest due in scope, changes only two fields, and keeps old snapshot readable', async () => {
  const target = memo(1), sameDue = memo(2), alreadyUsed = memo(0,{last_recalled_utc_ms:at-200}),
    stronger = memo(3,{occurred_utc_ms:at-790_000,retention:2});
  const r = rig([alreadyUsed, target, sameDue, stronger,
    memo(4,{scope:other,occurred_utc_ms:0}),memo(5,{innate:true,occurred_utc_ms:null}),memo(6,{terms:[],occurred_utc_ms:0})]);
  const old = r.memory.snapshot();
  const before = old.recall(query(old,4000));
  assert.equal((await r.step(0)).status,'not_requested');
  assert.equal((await r.step(2999)).status,'not_requested');
  const {next,after} = await r.step(3000,{}, {register:false});
  assert.equal(next.trace.recall.status,'not_requested');
  assert.deepEqual(next.moments_to_append,[]);
  assert.deepEqual(next.routes,[]);
  assert.deepEqual(next.next_state.chunks,[]);
  const result = await after();
  assert.equal(result.status,'reviewed',result.reason);
  assert.equal(result.origin_id,'o1');
  assert.deepEqual(r.memory.getMoment('o1'),{...target,retention:1.25,last_reviewed_utc_ms:at+3000});
  assert.deepEqual(r.memory.getMoment('o2'),sameDue);
  assert.equal(r.memory.getMoment('o4'),null);
  const newer = r.memory.snapshot();
  assert.notEqual(newer.manifest.version,old.manifest.version);
  assert.deepEqual(old.recall(query(old,4000)),before);
  assert.equal(old.recall(query(newer,4000)).status,'memory_unavailable');
  assert(row(newer.recall(query(newer,4000)),1)>row(before,1));
  assert.equal((await after()).status,'not_requested');
  assert.equal((await r.step(62_999)).status,'not_requested');
  assert.equal((await r.step(63_000)).origin_id,'o2');
});

test('new input or newer control or foreground-busy state vetoes an in-flight review before write', async () => {
  for (const interrupt of [r=>r.heart.interruptReview(), r=>r.step(3100,{events:[event]}), r=>r.live.control_revision++,
    r=>{r.live.foreground_pending=true;},r=>{r.live.scope=other;}]) {
    const target = memo(1);
    const r = rig([target]);
    await r.step(0);
    const {after} = await r.step(3000,{}, {register:false});
    const job = after();
    await setImmediate();
    await interrupt(r);
    assert.equal((await job).status,'interrupted');
    assert.deepEqual(r.memory.getMoment('o1'),target);
    assert.equal(r.memory.snapshot().manifest.version,'v');
  }
});

test('a review past its monotonic deadline does not publish even if its target was found', async () => {
  const target = memo(1);
  const r = rig([target]);
  await r.step(0);
  const {after} = await r.step(3000,{}, {register:false});
  const job = after();
  await setImmediate();
  const end = performance.now()+12;
  while (performance.now()<end) { /* host event holds the same thread */ }
  assert.deepEqual(await job,{status:'interrupted',reason:'review_timeout'});
  assert.deepEqual(r.memory.getMoment('o1'),target);
  assert.equal(r.memory.snapshot().manifest.version,'v');
});

test('same-snapshot attempts cannot both strengthen one origin', async () => {
  const target = memo(1), a = rig([target]), b = rig([], {memory:a.memory});
  await a.step(0); await b.step(0);
  const first = await a.step(3000,{}, {register:false});
  const second = await b.step(3000,{}, {register:false});
  const jobs = await Promise.all([first.after(),second.after()]);
  assert.deepEqual(jobs.map(x=>x.status),['reviewed','interrupted']);
  assert.equal(jobs[1].reason,'stale_memory');
  assert.deepEqual(a.memory.getMoment('o1'),{...target,retention:1.25,last_reviewed_utc_ms:at+3000});
});

test('only a committed empty, complete beat with no outstanding work earns idle time; default is off', async () => {
  const target = memo(1);
  for (const extras of [{events:[event]}, {events:[{...event, received_ms:10_000}]}, {queue_watermark:{complete:false}}]) {
    const r = rig([target]);
    await r.step(0);
    assert.equal((await r.step(3000,extras)).status,'not_requested');
    assert.equal((await r.step(3200)).status,'not_requested');
    assert.deepEqual(r.memory.getMoment('o1'),target);
  }
  const r = rig([target]);
  r.setState({action_records:[{turn_id:'pending',receipt:null}]});
  await r.step(0);
  assert.equal((await r.step(4000)).status,'not_requested');
  const off = rig([target],{enabled:false});
  await off.step(0);
  assert.equal((await off.step(4000)).status,'not_requested');
  assert.deepEqual(off.memory.getMoment('o1'),target);
});

test('only an actual complete lexical top-k hit can strengthen the target', async () => {
  const target = memo(1,{terms:['collision','extra','more','long','padding'],occurred_utc_ms:at-800_000});
  const decoy = memo(2,{terms:['collision','extra','more'],occurred_utc_ms:at-1});
  const miss = rig([target,decoy],{revised:{parameters:{K_I:1}}});
  await miss.step(0);
  assert.equal((await miss.step(3000)).status,'not_retrieved');
  assert.deepEqual(miss.memory.getMoment('o1'),target);
  assert.equal((await miss.step(30_000)).status,'not_requested');
  const partial = rig([target], {revised:{unavailable_window_ids:['W1']}});
  await partial.step(0);
  assert.equal((await partial.step(3000)).status,'memory_unavailable');
  assert.deepEqual(partial.memory.getMoment('o1'),target);
});

test('review uses the retention due boundary and does not lower existing above-cap strength', async () => {
  const target = memo(1,{retention:5, occurred_utc_ms:0});
  const r = rig([target],{revised:{parameters:{C:300}}}); // ℓ=0, due=1_500_000 UTC ms
  await r.step(0);
  assert.equal((await r.step(499_999)).status,'not_due');
  const r2 = rig([target],{revised:{parameters:{C:300}}});
  await r2.step(497_000);
  assert.equal((await r2.step(500_000)).status,'reviewed');
  assert.deepEqual(r2.memory.getMoment('o1'),{...target,last_reviewed_utc_ms:1_500_000});
});

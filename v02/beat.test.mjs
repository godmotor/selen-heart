import test from 'node:test';
import assert from 'node:assert/strict';
import { VERSION, createState, prepareBeat, finishBeat, createOfflineHeart, buildRecallBroker } from './index.mjs';

const scope = { profile_id: 'p', account_id: 'a', conversation_id: 'c' };
const sa = i => `topic:k${i}`;
const sentence = (i, text, extras = {}) => ({ kind: 'sentence', event_id: `s${i}`, turn_id: `t${i}`, owner_version: 1,
  scope, received_ms: 100, seq: i, actor_id: 'user', trust: 'user', content_ref: `src:s${i}`,
  payload: { text, final: true, address: 'direct' }, ...extras });
const say = Array.from({ length: 25 }, (_, i) => `物k${i}`).join('，') + '。';
const config = { version: 'spec-1', attention: { version: 'offline', aggregate: 'mean', time_order: 'newest', tie_break: 'sa_id_asc' },
  read_map: { version: 'm1', node_defs: [{ node_id: 'topic', node_version: 'n1', slots: [{ slot_id: 'word', type: 'id', required: true }] }],
    entries: [{ map_id: 'topics', node_id: 'topic', status: 'approved', pattern: ['物', { capture: 'w', type: 'word' }],
      slots: { word: { capture: 'w' } }, source_ref: 'spec:topics' }],
    cue_rules: [{ rule_id: 'topics-u', status: 'approved', node_id: 'topic', slot_id: 'word', sa_prefix: 'topic:', amount_u: 1 }] } };
const catalog = Array.from({ length: 25 }, (_, i) => ({ sa_id: sa(i), features: ['topic'], global_idf: i }));
const initial = () => createState({ scope, clock_epoch: 'boot', now_ms: 0 });
const input = (i, events, extras = {}) => ({ schema_version: VERSION, scope, clock_epoch: 'boot', beat_id: `b${i}`, now_ms: i * 200,
  as_of_utc_ms: 10_000 + i * 200, queue_watermark: { complete: true }, events,
  attention_catalog: catalog, recall_snapshot: { version: 'mem1', window_ids: ['W1', 'W2'] }, ...extras });
const broker = buildRecallBroker({ scope, version: 'mem1', window_edges_s: [0, null], stm_origin_ids: [], scene_mode: 'normalized_strength', moments: [] });

test('an optional tool registry never blocks an idle or text-only beat', () => {
  const state = initial();
  for (const [settings, registryVersion] of [[config, undefined], [config, 'old'],
    [{ ...config, tool_registry: { version: 'current', tools: [] } }, 'old']]) {
    const request = input(1, []);
    if (registryVersion) request.tool_registry_version = registryVersion;
    const result = prepareBeat(state, request, settings);
    assert.equal(result.status, 'prepared', result.reason);
    assert.equal(result.registry, null);
  }
});

test('ingests one complete sentence, sends 24 actual focus queries, and commits state once', async () => {
  const heart = createOfflineHeart(config);
  const first = sentence(1, say);
  const second = sentence(2, '物k100。');
  const before = initial();
  const calls = [];
  const result = await heart.step(before, input(1, [second, first]), { recall: q => { calls.push(q); return broker(q); } });
  assert.equal(result.status, 'committed');
  assert.deepEqual(result.trace.heard_event_ids, ['s1']);
  assert.deepEqual(result.deferred_event_ids, ['s2']);
  assert.deepEqual(calls.map(q => q.sa_id), catalog.slice(1).reverse().map(x => x.sa_id));
  assert.equal(new Set(calls.map(q => q.focus_id)).size, 24);
  assert.equal(result.trace.recall.status, 'no_evidence');
  assert.equal(before.chunks.length, 0);
  assert.equal(result.next_state.chunks.length, 25);
  assert(!JSON.stringify(result.trace).includes(say));
  const next = await heart.step(result.next_state, input(2, [sentence(3, say, { utterance_id: 's1' }), second]), { recall: broker });
  assert.deepEqual(next.trace.heard_event_ids, ['s2']);
  assert.equal(next.next_state.chunks.length, 26);
});

test('preparation is pure and stale/canceled continuations cannot commit twice', () => {
  const previous = initial();
  const start = prepareBeat(previous, input(1, [sentence(1, say)], { control_revision: 1 }), config);
  assert.equal(start.status, 'prepared');
  assert.equal(previous.revision, 0);
  const batches = start.recall_requests.map(broker);
  const packet = { recall_batches: batches, control_revision: 1 };
  assert.notEqual(finishBeat(previous, start, { ...packet, control_revision: 2 }, config).status, 'committed');
  const committed = finishBeat(previous, start, packet, config);
  assert.equal(committed.next_state.revision, 1);
  assert.notEqual(finishBeat(committed.next_state, start, packet, config).status, 'committed');
  assert.equal(prepareBeat(committed.next_state, input(0, []), config).reason, 'clock_regressed');
  const changed = structuredClone(start);
  changed.recall_requests.pop();
  assert.notEqual(finishBeat(previous, changed, packet, config).status, 'committed');
});

test('missing focus is not a negative, cancellation wins, and idle only decays', async () => {
  const heart = createOfflineHeart(config);
  const cancel = { kind: 'cancel', event_id: 'c1', turn_id: 't1', scope, received_ms: 145, seq: 2, actor_id: 'user', trust: 'user', payload: {} };
  const stopped = await heart.step(initial(), input(1, [sentence(1, say), cancel]), { recall: () => assert.fail('Canceled input recalled') });
  assert.deepEqual(stopped.trace.heard_event_ids, []);
  assert.equal(stopped.routes[0].decision, 'canceled');
  const short = await heart.step(initial(), input(1, [sentence(2, '物k1。')]), { recall: () => assert.fail('Insufficient focus recalled') });
  assert.equal(short.trace.attention.reason, 'insufficient_focus_candidates');
  assert.equal(short.trace.recall.status, 'memory_unavailable');
  const aged = await heart.step(short.next_state, input(21, []), { recall: () => assert.fail('Idle inventory reused as fresh input') });
  assert.equal(aged.next_state.chunks[0].amount_u, .5);
  assert.deepEqual(aged.routes, []);
});

test('adapter preserves completed focus replies and rejects missing or stale windows', async () => {
  const heart = createOfflineHeart(config);
  const result = await heart.step(initial(), input(1, [sentence(1, say)]), { recall: q => {
    if (q.sa_id === sa(24)) throw new Error('snapshot unavailable');
    if (q.sa_id === sa(23)) { const b = broker(q); return { ...b, windows: b.windows.slice(0, 1) }; }
    return broker(q);
  } });
  assert.equal(result.trace.recall.status, 'memory_unavailable');
  assert.equal(result.trace.recall.batches.filter(b => b.status === 'no_evidence').length, 22);
  assert.equal(result.trace.recall.batches.length, 24);
  const stale = result.trace.recall.batches.find(b => b.focus_id === sa(23));
  assert.equal(stale.reason, 'missing_or_stale_focus_batch');
});

test('recall deadline keeps a completed hit and cancels the still-pending adapter', async () => {
  const recall = buildRecallBroker({ scope, version: 'mem1', window_edges_s: [0, null], scene_mode: 'normalized_strength',
    moments: [{ scope, moment_id: 'seen', origin_id: 'origin', occurred_utc_ms: 1000,
      terms: ['topic'], vector: {}, evidence_refs: ['src:seen'], cred: 1, retention: 1 }] });
  const signals = [];
  const result = await createOfflineHeart(config).step(initial(), input(1, [sentence(1, say)]), {
    recall_deadline_ms: 30, recall: (q, { signal }) => {
      if (q.sa_id !== sa(24)) return recall(q);
      signals.push(signal);
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(recall(q)), { once: true }));
    },
  });
  assert.equal(result.status, 'committed', result.reason);
  assert.equal(signals[0].aborted, true);
  const batches = result.trace.recall.batches;
  assert.equal(batches[0].reason, 'recall_timeout');
  assert.equal(batches[1].hits[0].origin_id, 'origin');
  assert.equal(result.trace.recall.unique_origin_count, 1);
  assert(batches[0].windows.every(w => w.status !== 'complete'));
  assert.deepEqual(batches[0].windows.map(w => w.window_id), ['W1', 'W2']);
});

test('a synchronous overrun cannot beat the monotonic recall deadline or erase an earlier reply', async () => {
  const called = [];
  const result = await createOfflineHeart(config).step(initial(), input(1, [sentence(1, say)]), {
    recall_deadline_ms: 100, recall: q => {
      called.push(q.focus_id);
      if (called.length === 2) {
        const until = performance.now() + 120;
        while (performance.now() < until) { /* prove the timer itself cannot run */ }
      }
      return broker(q);
    },
  });
  assert.equal(result.status, 'committed');
  const batches = result.trace.recall.batches;
  assert.equal(batches[0].status, 'no_evidence');
  assert.equal(batches[1].reason, 'recall_timeout');
  assert(batches.slice(1).every(b => b.status === 'memory_unavailable' && b.hits.length === 0));
  assert.equal(called.length, 2);
});

test('scene successor inventory stays traceable and can relay once on the next beat', async () => {
  const recall = buildRecallBroker({ scope, version: 'mem1', window_edges_s: [0, null], scene_mode: 'normalized_strength',
    moments: [{ scope, moment_id: 'm', origin_id: 'origin', occurred_utc_ms: 1000, terms: ['topic'],
      vector: { [sa(24)]: 1 }, evidence_refs: ['src:seen'], cred: 1, retention: 1,
      next_edges: [{ edge_id: 'next', purpose: 'association', target_sa_id: sa(23), share: 1, lag_ms: 0 }] }] });
  const heart = createOfflineHeart(config);
  const first = await heart.step(initial(), input(1, [sentence(1, say)]), { recall });
  const chunks = first.next_state.chunks.filter(c => c.class === 'V');
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].origin_ref.turn_id, 't1');
  assert.equal(chunks[0].deferred, true);
  const calls = [];
  const next = await heart.step(first.next_state, input(2, []), { recall: q => { calls.push(q); return broker(q); } });
  assert.equal(calls.length, 24);
  assert.deepEqual(calls.flatMap(q => q.new_chunks).map(c => c.chunk_id), [chunks[0].chunk_id]);
  const last = await heart.step(next.next_state, input(3, []), { recall: () => assert.fail('stale signal relayed twice') });
  assert.deepEqual(last.routes, []);
  assert.equal(last.trace.recall.status, 'not_requested');
});

import { prepareBeat, finishBeat } from './beat.mjs';
import { performance } from 'node:perf_hooks';
import { ms } from './contracts.mjs';
import { unavailableRecall } from './recall.mjs';
import { createRestingReview } from './resting-review.mjs';

export { VERSION } from './contracts.mjs';
export { SENTENCE_BEAT_MS } from './schedule.mjs';
export { createState, prepareBeat, finishBeat, step } from './beat.mjs';
export { buildRecallBroker } from './recall.mjs';
export { createRecallMemory } from './recall-memory.mjs';
export { inferRelation } from './relation.mjs';
export { EMOTION_VERSION, createEmotionLedger, advanceEmotionLedger } from './emotion.mjs';

// Admit and receive on one monotonic deadline. An arbitrary synchronous
// adapter cannot be preempted, but its late return cannot win the timer race.
async function collect(requests, recall, deadline, signal) {
  if (!requests.length) return [];
  const replies = new Map();
  const unavailable = unavailableRecall;
  if (typeof recall !== 'function') return requests.map(q => unavailable(q,'recall_adapter_unavailable'));
  if (deadline === 0) return requests.map(q=>unavailable(q,'recall_timeout'));
  const brokerSignal = new AbortController();
  const context = Object.freeze({ signal:brokerSignal.signal, deadline_ms:performance.now()+deadline });
  const open = () => !signal?.aborted && !brokerSignal.signal.aborted && performance.now() < context.deadline_ms;
  let expire, cancel;
  const wall = new Promise(resolve => { expire = resolve; });
  const abort = new Promise(resolve => { cancel = resolve; });
  const abortHandler = () => { cancel(); brokerSignal.abort(); };
  signal?.addEventListener('abort', abortHandler, { once:true });
  if (signal?.aborted) abortHandler();
  const timeout = setTimeout(expire,Math.ceil(context.deadline_ms-performance.now()));
  const accept = (q, result, failed = false) => {
    if (!open()) return;
    replies.set(q.focus_id, failed ? unavailable(q,'recall_adapter_failure') :
      result?.focus_id === q.focus_id ? result : unavailable(q,'recall_focus_mismatch'));
  };
  try {
    const queries = [];
    for (const q of requests) {
      if (!open()) break;
      try {
        const request = structuredClone(q);
        if (!open()) break;
        const value = recall(request,context);
        if (typeof value?.then === 'function') queries.push(Promise.resolve(value).then(
          result => accept(q,result), () => accept(q,null,true)));
        else accept(q,value);
      } catch {
        accept(q,null,true);
      }
    }
    if (queries.length && open()) await Promise.race([Promise.all(queries), wall, abort]);
    return requests.map(q=>replies.get(q.focus_id) ?? unavailable(q,signal?.aborted?'recall_canceled':'recall_timeout'));
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort',abortHandler);
    brokerSignal.abort();
  }
}

export function createOfflineHeart(config, {memory, resting_review = false} = {}) {
  const snapshot = structuredClone(config);
  const review = resting_review === true ? createRestingReview(memory) : null;
  return Object.freeze({
    // Queue admission can revoke a permit before a new beat even starts.
    interruptReview() { review?.interrupt(); },
    afterCommit(result, host) {
      return review?.afterCommit(result,host) ?? Promise.resolve({status:'not_requested',reason:'review_disabled'});
    },
    async step(previous, input, { recall, signal, readControlRevision, recall_deadline_ms = 20 } = {}) {
      const bound = review?.ownsScope(input?.scope);
      if (bound && (input.events?.length || input.queue_watermark?.complete !== true || input.decision)) review.interrupt();
      if (!ms(recall_deadline_ms) || recall_deadline_ms > 60_000) return {status:'rejected',reason:'invalid_recall_deadline'};
      if (signal?.aborted) return {status:'rejected',reason:'beat_canceled'};
      const prepared = prepareBeat(previous,input,snapshot);
      if (prepared.status !== 'prepared') return prepared;
      if (bound && prepared.turn_id) review.interrupt();
      const reader = recall ?? memory?.snapshot().recall;
      const recall_batches = await collect(prepared.recall_requests,reader,recall_deadline_ms,signal);
      if (signal?.aborted) return {status:'rejected',reason:'beat_canceled'};
      const control_revision = readControlRevision ? readControlRevision() : input.control_revision ?? 0;
      const result = finishBeat(previous,prepared,{recall_batches,control_revision},snapshot);
      review?.register(result,prepared,input);
      return result;
    },
  });
}

import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { sameScope } from './contracts.mjs';
import { reviewDriver } from './recall-memory.mjs';

const IDLE_MS = 3_000, INTERVAL_MS = 60_000, REVIEW_MS = 8;
const none = reason => ({status:'not_requested',reason});

export function createRestingReview(memory) {
  const driver = reviewDriver(memory);
  if (!driver) throw new TypeError('Resting review needs an offline recall memory');
  const permits = new WeakMap();
  let idle = null, epoch, lastAttempt = -Infinity, running, generation = 0;
  function interrupt() {
    idle = null;
    generation++;
    running?.abort();
  }
  function register(result, prepared, input) {
    if (result.status !== 'committed' || !driver.ownsScope(input.scope)) return;
    const state = result.next_state;
    const quiet = input.events.length === 0 && prepared.queue_complete && !prepared.turn_id && !prepared.decision &&
      !prepared.recall_requests.length && !prepared.state.expects.length && !state.expects.length &&
      !state.teacher_pending.length && !result.teacher_hints.length && !result.routes.length &&
      !state.action_records.some(r=>r.receipt == null || r.receipt.status==='unknown_commit');
    if (!quiet) { interrupt(); return; }
    const expected = memory.snapshot();
    const manifest = expected.manifest;
    if (manifest.version !== input.recall_snapshot?.version || !Array.isArray(input.recall_snapshot?.window_ids) ||
        manifest.window_ids.length !== input.recall_snapshot.window_ids.length ||
        !manifest.window_ids.every((id,i)=>id===input.recall_snapshot.window_ids[i])) { interrupt(); return; }
    permits.set(result,{expected, scope:structuredClone(state.scope), clock_epoch:state.clock_epoch, state_revision:state.revision,
      control_revision:prepared.control_revision, now_ms:prepared.now_ms, as_of_utc_ms:prepared.as_of_utc_ms, beat_id:prepared.beat_id,generation});
  }

  async function afterCommit(result, {readActivity} = {}) {
    const permit = permits.get(result);
    permits.delete(result);
    if (!permit || permit.generation !== generation) return none('no_idle_permit');
    const stillIdle = () => {
      if (typeof readActivity !== 'function' || permit.generation !== generation) return false;
      try {
        const live = readActivity();
        return live?.queue_empty === true && live.foreground_pending === false && sameScope(live.scope,permit.scope) &&
          live.clock_epoch === permit.clock_epoch && live.state_revision === permit.state_revision && live.control_revision === permit.control_revision;
      } catch { return false; }
    };
    if (!stillIdle()) {
      // A delayed notification from a previous beat must not cancel a job
      // admitted by a newer one, but a current busy notification resets idle.
      if (!running) interrupt();
      return none('idle_not_confirmed');
    }
    if (running || memory.snapshot() !== permit.expected) return none('review_busy_or_stale');
    if (epoch !== permit.clock_epoch) {
      epoch = permit.clock_epoch; idle = null; lastAttempt = -Infinity;
    }
    if (!idle || idle.control_revision !== permit.control_revision || permit.now_ms < idle.since) {
      idle = {since:permit.now_ms,control_revision:permit.control_revision};
    }
    if (permit.now_ms-idle.since < IDLE_MS) return none('idle_dwell');
    if (permit.now_ms-lastAttempt < INTERVAL_MS) return none('review_interval');
    lastAttempt = permit.now_ms;
    const controller = new AbortController();
    const context = Object.freeze({signal:controller.signal,deadline_ms:performance.now()+REVIEW_MS});
    running = controller;
    try {
      // Defer work until after the committed beat has been returned to its
      // owner, giving queued foreground I/O a chance before touching memory.
      await setImmediate();
      const review = await driver.review({...permit, context, stillIdle, yieldToForeground:setImmediate});
      if (review.reason === 'idle_permit_lost' || review.reason === 'foreground') idle = null;
      return review;
    } finally {
      controller.abort();
      running = undefined;
    }
  }
  return {interrupt, register, afterCommit, ownsScope:driver.ownsScope};
}

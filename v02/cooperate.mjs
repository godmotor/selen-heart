import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';

// A context is private to one recall batch (or one background attempt). All
// its cursors share a slice; starting N foci cannot spend N slices inline.
const slices = new WeakMap();
const SLICE_MS = 2;
const SLICE_CHECKPOINTS = 16;
export const inBudget = ctx => !ctx || (!ctx.signal?.aborted && performance.now() < ctx.deadline_ms);

export function runSliced(work, ctx) {
  if (!ctx) {
    let step;
    do { step = work.next(); } while (!step.done);
    return step.value;
  }
  let slice = slices.get(ctx);
  if (!slice) {
    slice = { until: performance.now()+SLICE_MS, checkpoints:0, resume:null };
    slices.set(ctx,slice);
  }
  function run() {
    while (inBudget(ctx)) {
      if (!slice.resume && (slice.checkpoints >= SLICE_CHECKPOINTS || performance.now() >= slice.until)) {
        slice.resume = setImmediate().then(() => {
          slice.resume = null;
          slice.until = performance.now()+SLICE_MS;
          slice.checkpoints = 0;
        });
      }
      if (slice.resume) return slice.resume.then(run);
      const step = work.next();
      if (step.done) return inBudget(ctx) ? step.value : undefined;
      slice.checkpoints++;
    }
  }
  return run();
}

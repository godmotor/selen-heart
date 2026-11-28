import { ms, sameScope, unique } from './contracts.mjs';
import { bindRecallSnapshot, compileRecallIndex, lastRetrievalAt } from './recall.mjs';
import { inBudget } from './cooperate.mjs';

// Engineering defaults; none is a fitted human memory parameter.
const RETAIN_TRIGGER = .5, STRENGTH_GAIN = 1.25, STRENGTH_CAP = 4, MAX_TERMS = 3;
const drivers = new WeakMap();
export const reviewDriver = memory => drivers.get(memory);

function dueAt(moment, C) {
  const last = lastRetrievalAt(moment);
  if (last === null) return Infinity;
  const due = last + Math.max(1,Math.ceil(1000*C*moment.retention*(1/RETAIN_TRIGGER-1)));
  return ms(due) ? due : Infinity;
}
const dueOrder = (a,b) => (a.due-b.due) || (a.row.index-b.row.index);

// Only the root can change. A finished review puts its next due time into
// the future; sift it down without scanning or rebuilding the corpus.
function replaceEarliest(heap,value) {
  let i = 0;
  while (2*i+1 < heap.length) {
    let child = 2*i+1;
    if (child+1 < heap.length && dueOrder(heap[child+1],heap[child]) < 0) child++;
    if (dueOrder(value,heap[child]) <= 0) break;
    heap[i] = heap[child]; i = child;
  }
  heap[i] = value;
}

export function createRecallMemory(options) {
  const index = compileRecallIndex(options);
  if (index.issue) throw new TypeError(index.issue);
  const {scope,p,rows,origins,statusRows} = index;
  const heap = rows.filter(r=>r.data.innate !== true && r.data.terms.length > 0)
    .map(row=>({row,terms:unique(row.data.terms).slice(0,MAX_TERMS),due:dueAt(row.data,p.C)}))
    .filter(x=>Number.isFinite(x.due)).sort(dueOrder);
  // Append-only per-origin changes with snapshot ordinals. Lexical impacts,
  // windows, and provenance share the original index. Old readers never
  // see a later change even if they resume after a background yield.
  const amendments = new Map();
  function atVersion(row, revision) {
    const changes = amendments.get(row);
    if (!changes) return row.data;
    if (changes.at(-1).revision <= revision) return changes.at(-1).moment;
    let lo = 0, hi = changes.length;
    while (lo < hi) {
      const mid = Math.floor((lo+hi)/2);
      if (changes[mid].revision <= revision) lo = mid+1;
      else hi = mid;
    }
    return lo > 0 ? changes[lo-1].moment : row.data;
  }
  const window_ids = Object.freeze(statusRows.map(w=>w.window_id));
  function snapshot(revision) {
    const version = revision === 0 ? index.version : `${index.version}:review:${revision}`;
    return Object.freeze({manifest:Object.freeze({version,window_ids}),
      recall:bindRecallSnapshot(index,version,row=>atVersion(row,revision))});
  }
  let revision = 0, current = snapshot(0);
  const memory = Object.freeze({
    snapshot:()=>current,
    getMoment(origin_id) {
      const row = origins.get(origin_id);
      return row ? structuredClone(atVersion(row,revision)) : null;
    },
  });
  drivers.set(memory,Object.freeze({
    ownsScope:other=>sameScope(scope,other),
    async review({expected, beat_id, as_of_utc_ms:at, context, stillIdle, yieldToForeground}) {
      const claim = () => !context.signal.aborted && inBudget(context) && current === expected &&
        stillIdle() && inBudget(context) && current === expected;
      const stopped = () => ({status:'interrupted',reason:context.signal.aborted?'foreground':
        !inBudget(context)?'review_timeout':current!==expected?'stale_memory':'idle_permit_lost'});
      if (!claim()) return stopped();
      const first = heap[0];
      if (!first || first.due > at) return {status:'not_due'};
      if (statusRows.some(w=>w.status !== 'complete')) return {status:'memory_unavailable',reason:'window_incomplete'};
      const {row,terms} = first, moment = atVersion(row,revision);
      // No target ID in the query or the ranking function. Only the result
      // witness is checked against the target, and never exposed to C.
      const query = {scope,beat_id,turn_id:'resting-review',focus_id:'resting-review',sa_id:'resting-review',
        as_of_utc_ms:at,memory_version:expected.manifest.version,window_ids,vector:{},new_chunks:[],
        terms};
      const result = await expected.recall(query,context);
      if (!claim()) return stopped();
      if (!result || result.status === 'memory_unavailable') return {status:'memory_unavailable',reason:result?.reason ?? 'no_batch'};
      if (result.status !== 'ready' || !result.hits.some(h=>h.origin_id === moment.origin_id &&
          h.recall_path.some(path=>path.channel==='idf'))) return {status:'not_retrieved'};
      await yieldToForeground();
      const next = {...moment,retention:Math.max(moment.retention,Math.min(STRENGTH_CAP,STRENGTH_GAIN*moment.retention)),
        last_reviewed_utc_ms:at};
      const entry = {revision:revision+1,moment:next};
      const due = dueAt(next,p.C);
      // Final compare-and-swap: no await, I/O, or host callback between
      // checking the live permit + snapshot and publishing both fields.
      if (!claim()) return stopped();
      const published = snapshot(entry.revision);
      const changes = amendments.get(row);
      if (changes) changes.push(entry);
      else amendments.set(row,[entry]);
      replaceEarliest(heap,{row,terms,due});
      revision = entry.revision;
      current = published;
      return {status:'reviewed',origin_id:moment.origin_id,memory_version:current.manifest.version,
        last_reviewed_utc_ms:at,retention:next.retention};
    },
  }));
  return memory;
}

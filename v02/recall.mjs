import { canonical, cmp, digest, id, ms, positiveFinite, refs, sameScope, scopeKey, unit, unique } from './contracts.mjs';
import { inBudget, runSliced } from './cooperate.mjs';
import { indexLexical } from './lexical.mjs';
import { topK } from './top-k.mjs';

// Port of the existing idf.mjs scoring (raw score for ordering) and core.cjs
// recall/timeFactor arithmetic. Neither reference file is a runtime dependency.
const DEFAULTS = Object.freeze({ K_I: 3, K_B: 64, theta_present: .02, a0: .25, gammaC: 2, gammaB: 2, tau_f: 2, C: 600, h_rec: 8, q_min: .02 });
const modes = ['normalized_strength', 'raw_strength'];
const valuesOf = vector => Object.values(vector ?? {});
const validVector = v => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.entries(v).every(([k,n]) => id(k) && Number.isFinite(n) && n >= 0) && Number.isFinite(valuesOf(v).reduce((a,b) => a+b,0));
const vectorAt = (v, k) => Object.hasOwn(v, k) ? v[k] : 0;

function overlap(present, query, row) {
  const { data:{vector}, vectorKeys, vectorSum } = row;
  if (!vectorSum) return 0;
  let min = 0, max = 0;
  // Same order as the old key union: query keys, then doc-only keys.
  for (const [k,x] of query) {
    const y = vectorAt(vector,k) / vectorSum;
    min += Math.min(x,y); max += Math.max(x,y);
  }
  for (const k of vectorKeys) if (!Object.hasOwn(present,k)) max += vector[k]/vectorSum;
  return max > 0 ? min / max : 0;
}

function windowRows(edges) {
  if (!Array.isArray(edges) || edges.length < 2 || edges[0] !== 0 || edges.at(-1) !== null ||
      edges.slice(1,-1).some((x,i) => !positiveFinite(x) || x <= edges[i])) return null;
  return [{ window_id: 'W1', kind: 'stm' }, ...edges.slice(0,-1).map((x,i) => ({
    window_id: `W${i+2}`, kind: 'history', min_age_s: x, max_age_s: edges[i+1],
  }))];
}

// Keep actual use and rehearsal timestamps separate; both start a new
// retention interval. Reject malformed chronology, not just a bad maximum.
export function lastRetrievalAt(m) {
  const occurred = m.occurred_utc_ms;
  const used = m.last_recalled_utc_ms ?? occurred;
  const reviewed = m.last_reviewed_utc_ms ?? occurred;
  return ms(occurred) && ms(used) && ms(reviewed) && used >= occurred && reviewed >= occurred ?
    Math.max(used,reviewed) : null;
}

function timeAvailability(m, at, p) {
  if (m.innate === true) return m.cred;
  const age = (at - m.occurred_utc_ms) / 1e3;
  const last = lastRetrievalAt(m);
  if (last === null || last > at) return 0;
  let fatigue = 0;
  if (m.fatigue != null) {
    if (!unit(m.fatigue.value) || !ms(m.fatigue.at_utc_ms) || m.fatigue.at_utc_ms > at) return 0;
    fatigue = m.fatigue.value * 2 ** (-((at-m.fatigue.at_utc_ms)/1e3)/p.h_rec);
  }
  return Math.max(0, 1-Math.exp(-age/p.tau_f)) / (1+(at-last)/1e3/(p.C*m.retention)) * (1-fatigue)*m.cred;
}

function requestIdentity(q) {
  return { beat_id: q.beat_id, turn_id: q.turn_id, focus_id: q.focus_id, scope: { ...q.scope }, memory_version: q.memory_version, request_key: digest(q) };
}
const batch = (q, status, reason, windows = [], hits = [], support = 0) => ({
  ...requestIdentity(q), status, reason, windows, hits, support,
});
export const unavailableRecall = (q, reason) => batch(q, 'memory_unavailable', reason,
  (Array.isArray(q.window_ids) ? q.window_ids : []).map(window_id => ({ window_id, status: 'unavailable', reason })));

const windowCoverage = (q, rows) => Array.isArray(q.window_ids) && q.window_ids.length > 0 &&
  rows.length === q.window_ids.length && rows.every((w,i) => w?.window_id === q.window_ids[i] &&
    ['complete','unavailable'].includes(w.status));

/** A snapshot-only RecallBroker. The async context supplies a monotonic
 * deadline; age and scoring use the request's explicit UTC snapshot time. */
export function buildRecallBroker(options, hooks) {
  const index = compileRecallIndex(options);
  return bindRecallSnapshot(index,index.version,undefined,hooks);
}

// These two helpers are shared with the offline store. A retention-only
// change can bind a new version without copying or rebuilding the index.
export function compileRecallIndex(options) {
  const { scope, version, window_edges_s, stm_origin_ids = [], scene_mode, unavailable_window_ids = [], moments, parameters,
    lexical_block_size = 64, lexical_mode = 'bmw' } = structuredClone(options);
  const p = { ...DEFAULTS, ...parameters };
  const windows = windowRows(window_edges_s);
  const settingsOK = scopeKey(scope) && id(version) && windows && modes.includes(scene_mode) &&
    Array.isArray(stm_origin_ids) && stm_origin_ids.length <= 20 && stm_origin_ids.every(id) &&
    Array.isArray(moments) && Array.isArray(unavailable_window_ids) && unavailable_window_ids.every(id) &&
    ['K_I','K_B'].every(k => Number.isSafeInteger(p[k]) && p[k] > 0) && ['theta_present','gammaC','gammaB','tau_f','C','h_rec'].every(k => positiveFinite(p[k])) &&
    unit(p.a0) && unit(p.q_min) && Number.isSafeInteger(lexical_block_size) && lexical_block_size > 0 &&
    ['bmw','exhaustive'].includes(lexical_mode);
  let issue = settingsOK ? null : 'recall_policy_or_snapshot_unavailable';
  const stm = new Set(settingsOK ? stm_origin_ids : []);
  const origins = new Map(), rows = [], termIndex = new Map(), sceneIndex = new Map();
  const post = (index, key, m) => {
    const arr = index.get(key) ?? [];
    arr.push(m); index.set(key,arr);
  };
  if (!issue) for (const m of moments) {
    if (!sameScope(m?.scope, scope)) continue;
    if (!id(m.moment_id) || !id(m.origin_id) || !refs(m.evidence_refs) || !Array.isArray(m.terms) || !m.terms.every(id) ||
        (m.innate !== true && !ms(m.occurred_utc_ms)) || !validVector(m.vector) || !unit(m.cred) || !positiveFinite(m.retention)) {
      issue = 'invalid_moment'; break;
    }
    const prior = origins.get(m.origin_id);
    if (prior) {
      if (canonical(prior.data) !== canonical(m)) { issue = 'ambiguous_origin_snapshot'; break; }
      continue;
    }
    const row = { data:m, index:rows.length, vectorKeys:Object.keys(m.vector),
      vectorSum:scene_mode === 'normalized_strength' ? valuesOf(m.vector).reduce((x,y)=>x+y,0) : 1 };
    rows.push(row);
    origins.set(m.origin_id,row);
    for (const term of unique(m.terms)) post(termIndex,term,row);
    for (const [k,n] of Object.entries(m.vector)) if (n > 0) post(sceneIndex,k,row);
  }
  if (!issue && [...stm].some(origin => !origins.has(origin))) issue='stm_reference_missing';
  const search = !issue && indexLexical(termIndex,rows,lexical_block_size,lexical_mode,p.K_I);
  const unavailable = new Set(settingsOK ? unavailable_window_ids : []);
  const statusRows = windows?.map(w=>({...w,status:unavailable.has(w.window_id)?'unavailable':'complete'}));
  return {scope, version, p, scene_mode, statusRows, stm, origins, rows, sceneIndex, issue, search};
}

export function bindRecallSnapshot(index, version, getMoment = row=>row.data, {onLexicalWork} = {}) {
  const {scope,p,scene_mode,statusRows,stm,rows,sceneIndex,issue,search} = index;
  const byBatch = new WeakMap();

  return (q,ctx,source) => {
    // Preserve the unary broker's use as an Array.map callback. Its index
    // and source are not a scheduler context and must not consume a budget.
    if (Number.isSafeInteger(ctx) && ctx >= 0 && source?.[ctx] === q) ctx = undefined;
    if (!inBudget(ctx)) return;
    const bad = reason => unavailableRecall(q, reason);
    if (issue) return bad(issue);
    if (!sameScope(q.scope,scope) || ![q.beat_id,q.turn_id,q.focus_id,q.sa_id].every(id) || !ms(q.as_of_utc_ms) ||
        q.memory_version !== version || !Array.isArray(q.terms) || !q.terms.every(id) || !validVector(q.vector) ||
        !Array.isArray(q.new_chunks) || !q.new_chunks.every(c => id(c?.chunk_id) && ['R','V'].includes(c.class) && positiveFinite(c.amount_u))) return bad('request_context_mismatch');
    if (!windowCoverage(q,statusRows)) return bad('window_plan_mismatch');
    const at = q.as_of_utc_ms;
    const stmReady = statusRows[0].status === 'complete' && stm.size > 0;
    const history = statusRows.slice(1);
    const historyAt = age => {
      if (history.length === 1) return history[0];
      let lo = 0, hi = history.length;
      while (lo+1 < hi) {
        const mid = Math.floor((lo+hi)/2);
        if (age < history[mid].min_age_s) hi = mid;
        else lo = mid;
      }
      return history[lo];
    };
    const windowIDs = (row, ids = false) => {
      const m = row.data;
      const dated = ms(m.occurred_utc_ms);
      if (m.origin_id === q.query_origin_id || (dated && m.occurred_utc_ms > at)) return ids ? [] : false;
      const inSTM = stmReady && stm.has(m.origin_id);
      if (!ids && inSTM) return true;
      const w = dated ? historyAt((at-m.occurred_utc_ms)/1e3) : null;
      if (!ids) return w?.status === 'complete';
      const covered = inSTM ? ['W1'] : [];
      if (w?.status === 'complete') covered.push(w.window_id);
      return covered;
    };
    const terms = unique(q.terms);
    const eligible = d=>windowIDs(rows[d]);
    let result, cached = false;
    if (ctx) {
      let cache = byBatch.get(ctx);
      if (!cache) byBatch.set(ctx,cache = new Map());
      // Scope, memory version, window plan and lexical policy are bound by
      // this immutable broker; the terms keep first-occurrence order.
      const key = JSON.stringify([q.beat_id,q.turn_id,at,typeof q.query_origin_id === 'string' ? q.query_origin_id : null,terms]);
      cached = cache.has(key);
      if (cached) result = cache.get(key);
      else {
        result = runSliced(search(terms,eligible),ctx);
        if (result) cache.set(key,result);
      }
    } else result = runSliced(search(terms,eligible));
    const render = lexical => {
      if (!lexical || !inBudget(ctx)) return;
      onLexicalWork?.({ ...lexical.stats, ...(cached ? {candidates_scored:0,postings_visited:0,blocks_skipped:0,wand_jumps:0} : {}), cached });
      return runSliced(complete(lexical.ranked),ctx);
    };
    return result instanceof Promise ? result.then(render) : render(result);

    function* complete(ranked) {
      const scored = [];
      const present = Object.fromEntries(Object.entries(q.vector).filter(([,n]) => n >= p.theta_present));
      let none = 1, weights = 0, work = 0;
      if (vectorAt(present,q.sa_id) > 0) {
        const sa = scene_mode === 'normalized_strength' ? valuesOf(present).reduce((x,y)=>x+y,0) : 1;
        const query = Object.entries(present).map(([k,n])=>[k,n/sa]);
        for (const row of sceneIndex.get(q.sa_id) ?? []) {
          if (++work % 256 === 0) yield;
          if (!windowIDs(row)) continue;
          const seg = overlap(present,query,row);
          if (!seg) continue;
          const availability = timeAvailability(getMoment(row),at,p);
          const score = Math.max(0,Math.min(1,(p.a0+(1-p.a0)*seg**p.gammaC)*availability));
          if (score >= p.q_min && score > 0) {
            const weight = score**p.gammaB;
            none *= 1-score; weights += weight;
            scored.push({row,seg,availability,q:score,weight});
          }
        }
      }
      const support = 1-none;
      const hits = new Map();
      const getHit = ({data:m}) => {
        if (!hits.has(m.origin_id)) hits.set(m.origin_id, {
          focus_id:q.focus_id, moment_id:m.moment_id, origin_id:m.origin_id, evidence_refs:[...m.evidence_refs],
          recall_path:[], contributions:[], b_R:0, b_V:0, relation_records:[],
        });
        return hits.get(m.origin_id);
      };
      for (const [row,score] of ranked) {
        if (++work % 256 === 0) yield;
        getHit(row).recall_path.push({ channel:'idf', score, window_ids:windowIDs(row,true), premise_status:'unverified' });
      }
      if (weights > 0) {
        const scene = topK(p.K_B,(a,b)=>b.fraction-a.fraction||a.row.index-b.row.index);
        for (const x of scored) {
          if (++work % 256 === 0) yield;
          const fraction = support*x.weight/weights;
          const worst = scene.worst();
          // `scored` is in original row order, including when fractions round to a tie.
          if (fraction > 0 && (!worst || fraction > worst.fraction)) scene.add({...x,fraction});
        }
        for (const x of scene.sorted()) {
          if (++work % 256 === 0) yield;
          const hit = getHit(x.row);
          hit.recall_path.push({ channel:'scene', seg:x.seg, availability:x.availability, q:x.q, window_ids:windowIDs(x.row,true) });
          for (const c of q.new_chunks) {
            const amount_u = c.amount_u*x.fraction;
            hit[c.class === 'R' ? 'b_R' : 'b_V'] += amount_u;
            hit.contributions.push({ chunk_id:c.chunk_id, class:c.class, amount_u });
          }
          hit.relation_records = (x.row.data.relation_records ?? []).filter(r=>sameScope(r?.scope,scope)).map(r=>structuredClone(r));
          if (Array.isArray(x.row.data.next_edges)) hit.next_edges = structuredClone(x.row.data.next_edges);
        }
      }
      const missing = statusRows.some(w=>w.status!=='complete');
      return batch(q, missing?'memory_unavailable':hits.size?'ready':'no_evidence', missing?'window_incomplete':null,
        statusRows.map(w=>({...w})), [...hits.values()], support);
    }
  };
}

export function mergeRecallBatches(requests, batches) {
  const byFocus = new Map();
  for (const b of batches) byFocus.set(b?.focus_id, byFocus.has(b?.focus_id) ? null : b);
  const aligned = [], origins = new Map();
  for (const q of requests) {
    const b = byFocus.get(q.focus_id);
    const shape = b && b.request_key === digest(q) && b.beat_id === q.beat_id && b.turn_id === q.turn_id &&
      sameScope(b.scope,q.scope) && b.memory_version === q.memory_version &&
      ['ready','no_evidence','memory_unavailable','conflicting_facts'].includes(b.status) && unit(b.support) &&
      Array.isArray(b.windows) && windowCoverage(q,b.windows) && Array.isArray(b.hits) &&
      (b.status === 'memory_unavailable' || b.windows.every(w=>w.status==='complete')) &&
      (b.status !== 'no_evidence' || b.hits.length === 0) && (b.status !== 'ready' || b.hits.length > 0) &&
      b.hits.every(h => h?.focus_id === q.focus_id && id(h.origin_id) && id(h.moment_id) && refs(h.evidence_refs) &&
        Array.isArray(h.recall_path) && h.recall_path.length > 0 && h.recall_path.every(p => refs(p?.window_ids) &&
          p.window_ids.every(id => b.windows.some(w => w.window_id === id && w.status === 'complete'))) && Array.isArray(h.contributions)) &&
      new Set(b.hits.map(h=>h.origin_id)).size === b.hits.length;
    const valid = shape ? structuredClone(b) : unavailableRecall(q,'missing_or_stale_focus_batch');
    aligned.push(valid);
    for (const h of valid.hits) {
      const o = origins.get(h.origin_id) ?? { origin_id:h.origin_id, focus_ids:[], evidence_refs:[], hits:[] };
      o.focus_ids.push(h.focus_id); o.hits.push(h); o.evidence_refs.push(...h.evidence_refs);
      origins.set(o.origin_id,o);
    }
  }
  const grouped = [...origins.values()].map(o=>({ ...o, evidence_refs:unique(o.evidence_refs).sort(cmp) }));
  const status = !requests.length ? 'not_requested' : aligned.some(b=>b.status==='conflicting_facts') ? 'conflicting_facts' :
    aligned.some(b=>b.status==='memory_unavailable') ? 'memory_unavailable' : grouped.length ? 'ready' : 'no_evidence';
  return { status, batches:aligned, origins:grouped, unique_origin_count:grouped.length };
}

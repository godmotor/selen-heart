import { topK } from './top-k.mjs';

const STEP = 256;
const order = (a,b) => (b[1]-a[1]) || (a[0]-b[0]);

// The block number addresses the same original document-id range for every
// term. Missing blocks contribute zero. Bounds are the very doubles we score.
export function indexLexical(postings, rows, blockSize, mode, k) {
  const lex = new Map();
  const norm = rows.map(r=>Math.sqrt(Math.max(1,r.data.terms.length)));
  for (const [term, pool] of postings) {
    const weight = Math.log(1+rows.length/pool.length);
    const docs = Uint32Array.from(pool,r=>r.index);
    const scores = Float64Array.from(docs,d=>weight/norm[d]);
    const blocks = new Map();
    let max = 0;
    if (mode !== 'exhaustive') for (let i=0; i<docs.length; i++) {
      const block = Math.floor(docs[i]/blockSize), s = scores[i];
      if (s > (blocks.get(block) ?? 0)) blocks.set(block,s);
      if (s > max) max = s;
    }
    lex.set(term,{docs,scores,blocks,max});
  }
  return function* search(terms, eligible) {
    const stats = {mode, candidates_scored:0, postings_visited:0, blocks_skipped:0, wand_jumps:0};
    const lists = [];
    for (const term of terms) if (lex.has(term)) lists.push(lex.get(term));
    const ranked = mode === 'exhaustive' ? yield* exhaustive(lists,eligible,k,stats) :
      yield* wand(lists,eligible,k,blockSize,stats);
    return {ranked:ranked.map(([d,score])=>[rows[d],score]), stats};
  };
}

function* exhaustive(lists, eligible, k, stats) {
  const scores = new Map();
  for (const {docs,scores:impact} of lists) for (let i=0; i<docs.length; i++) {
    const d = docs[i];
    if (eligible(d)) scores.set(d,(scores.get(d) ?? 0)+impact[i]);
    if (++stats.postings_visited % STEP === 0) yield;
  }
  stats.candidates_scored = scores.size;
  return [...scores].sort(order).slice(0,k);
}

function seek(cur, target) {
  let lo = cur.at+1, hi = cur.docs.length;
  while (lo < hi) {
    const mid = lo+Math.floor((hi-lo)/2);
    if (cur.docs[mid] < target) lo = mid+1;
    else hi = mid;
  }
  cur.at = lo;
  cur.d = cur.docs[lo] ?? Infinity;
}

// Prefixes are summed in query-term order, even when pivot IDs are ordered
// differently. Positive, same-order IEEE additions preserve the upper bound
// without an epsilon and preserve the old ranking at near ties.
function prefixMax(cursors, end) {
  let upper = 0;
  for (const cur of cursors) if (cur.d <= end) upper += cur.max;
  return upper;
}

function* wand(lists, eligible, k, blockSize, stats) {
  const cursors = lists.map(list=>({...list,at:0,d:list.docs[0]}));
  const best = topK(k,order);
  let checkedBlock = -1, work = 0;
  for (;;) {
    let d = Infinity;
    for (const cur of cursors) if (cur.d < d) d = cur.d;
    if (d === Infinity) break;
    if (++work % STEP === 0) yield;
    const worst = best.worst();
    if (worst) {
      const block = Math.floor(d/blockSize);
      if (block !== checkedBlock) {
        checkedBlock = block;
        const end = (block+1)*blockSize;
        let upper = 0;
        for (const cur of cursors) if (cur.d < end) upper += cur.blocks.get(block);
        if (upper < worst[1]) {
          for (const cur of cursors) if (cur.d < end) seek(cur,end);
          stats.blocks_skipped++;
          continue;
        }
      }
      if (cursors.length > 1 && prefixMax(cursors,d) < worst[1]) {
        const fronts = cursors.map(cur=>cur.d).filter(front=>front>d && front<Infinity).sort((a,b)=>a-b);
        let lo = 0, hi = fronts.length;
        while (lo < hi) {
          const mid = Math.floor((lo+hi)/2);
          if (prefixMax(cursors,fronts[mid]) < worst[1]) lo = mid+1;
          else hi = mid;
        }
        if (lo === fronts.length) break;
        for (const cur of cursors) if (cur.d < fronts[lo]) seek(cur,fronts[lo]);
        stats.wand_jumps++;
        continue;
      }
    }
    const allowed = eligible(d);
    let score = 0;
    for (const cur of cursors) if (cur.d === d) {
      if (allowed) score += cur.scores[cur.at];
      cur.d = cur.docs[++cur.at] ?? Infinity;
      stats.postings_visited++;
    }
    if (allowed) {
      stats.candidates_scored++;
      // The scan walks ascending doc IDs; an equal score cannot replace the
      // current worst. We still evaluated it; no equality-based block skip.
      if (!worst || score > worst[1]) best.add([d,score]);
    }
  }
  return best.sorted();
}

import { cmp, digest, id, ms, positiveFinite, refs, sameScope, unit } from './contracts.mjs';

export const LIMITS = Object.freeze({ events: 128, sa: 256, chunksPerSA: 16, amountPerSA: 4, expects: 128, successors: 8 });
const MIN_U = .0001;
const K = .45;
const sum = rows => rows.reduce((n, c) => n + c.amount_u, 0);

export function advancePool(chunks, now_ms, dt_s, beat_id, retained = new Set()) {
  const factor = 2 ** (-dt_s / 4);
  return chunks.map(c => ({ ...c, amount_u: c.amount_u * factor,
    eligible_beat: c.deferred === true ? beat_id : null, deferred: false }))
    .filter(c => c.amount_u >= MIN_U || retained.has(c.chunk_id));
}

// Preserve referenced chunks first; divide the per-SA cap proportionately.
export function addCues(chunks, added, retained = new Set()) {
  const groups = new Map();
  for (const c of [...chunks, ...added]) {
    if (!groups.has(c.sa_id)) groups.set(c.sa_id, new Map());
    if (!groups.get(c.sa_id).has(c.chunk_id)) groups.get(c.sa_id).set(c.chunk_id, c);
  }
  const ranked = [...groups].map(([sa_id, rows]) => ({ sa_id, rows: [...rows.values()],
    referenced: [...rows.keys()].some(key => retained.has(key)), touched: Math.max(...[...rows.values()].map(x => x.touched_ms)) }))
    .sort((a,b) => Number(b.referenced) - Number(a.referenced) || b.touched - a.touched || cmp(a.sa_id,b.sa_id));
  return ranked.slice(0,LIMITS.sa).flatMap(({rows}) => {
    const selected = rows.sort((a,b) => Number(retained.has(b.chunk_id)) - Number(retained.has(a.chunk_id)) ||
      b.touched_ms - a.touched_ms || cmp(a.chunk_id,b.chunk_id)).slice(0,LIMITS.chunksPerSA);
    const total = sum(selected);
    return selected.map(c => ({ ...c, amount_u: total > LIMITS.amountPerSA ? c.amount_u / total * LIMITS.amountPerSA : c.amount_u }));
  });
}

function debit(chunks, x, use) {
  const charge = Math.min(x.principal_u, use * x.rho / K);
  const byChunk = new Map();
  for (const {chunk_id,share} of x.shares) byChunk.set(chunk_id,(byChunk.get(chunk_id) ?? 0) + share);
  for (const [key, share] of byChunk) {
    const c = chunks.get(key);
    if (c?.class === 'R') c.amount_u = Math.max(0, c.amount_u - charge * share);
  }
  x.principal_u -= charge;
  x.remaining_v = Math.max(0,x.remaining_v - use);
  return charge;
}

// Callers provide de-duplicated, already-received observations; a missing
// queue/observation watermark is not evidence that an expectation failed.
export function settleExpectations({ chunks, expects, events, now_ms, watermark }) {
  const pool = new Map(chunks.map(c => [c.chunk_id, {...c}]));
  const waiting = expects.map(x => ({...x}));
  const resolutions = [], finished = new Set(), seen = new Set();
  for (const e of events) {
    const p = e.payload;
    if (e.kind !== 'observation' || e.trust !== 'host' || !id(e.event_id) || seen.has(e.event_id) ||
        !id(p?.evidence_ref) || !positiveFinite(p.amount_u) || !ms(e.received_ms) || e.received_ms > now_ms) continue;
    seen.add(e.event_id);
    let available = p.amount_u;
    const eligible = waiting.filter(x => !finished.has(x.expect_id) && sameScope(e.scope,x.scope) && e.turn_id === x.turn_id &&
      p.match_key === x.match_key && p.channel === x.channel && Math.abs(e.received_ms-x.target_ms) <= x.window_ms)
      .sort((a,b)=>Math.abs(e.received_ms-a.target_ms)-Math.abs(e.received_ms-b.target_ms) || a.target_ms-b.target_ms || cmp(a.expect_id,b.expect_id));
    for (const x of eligible) {
      if (!(available > 0)) break;
      const used = Math.min(x.remaining_v, available * Math.exp(-.5*((e.received_ms-x.target_ms)/x.window_ms)**2));
      if (!(used > 0)) continue;
      available -= used;
      const charged_u = debit(pool,x,used);
      if (x.remaining_v <= Number.EPSILON) finished.add(x.expect_id);
      resolutions.push({ expect_id:x.expect_id, status:finished.has(x.expect_id)?'matched':'partial',
        observation_id:e.event_id, evidence_ref:p.evidence_ref, used_u:used, charged_u });
    }
  }
  for (const x of waiting) {
    if (finished.has(x.expect_id)) continue;
    if (watermark?.disconnected_channels?.includes(x.channel)) {
      finished.add(x.expect_id); resolutions.push({expect_id:x.expect_id,status:'unobserved',charged_u:0}); continue;
    }
    const end = x.target_ms + x.window_ms;
    const through = Object.hasOwn(watermark?.observed_through_ms ?? {},x.channel) ? watermark.observed_through_ms[x.channel] : null;
    if (now_ms > end && watermark?.complete === true && ms(through) && through >= end) {
      const charged_u = debit(pool,x,x.remaining_v);
      finished.add(x.expect_id); resolutions.push({expect_id:x.expect_id,status:'expired',charged_u});
    }
  }
  return { chunks:[...pool.values()], expects:waiting.filter(x=>!finished.has(x.expect_id)), resolutions };
}

export function expandAssociations({scope, turn_id, beat_id, now_ms}, batches, chunks) {
  const source = new Map(chunks.map(c=>[c.chunk_id,c]));
  const origins = new Map(), invalid = new Set();
  for (const batch of batches) for (const hit of batch.hits) {
    if (!id(hit.origin_id) || !refs(hit.evidence_refs) || !Array.isArray(hit.next_edges) || !Array.isArray(hit.contributions)) continue;
    const edges = hit.next_edges;
    const fingerprint = digest(edges);
    const row = origins.get(hit.origin_id) ?? { edges, fingerprint, byChunk:new Map(), evidence:new Set() };
    if (row.fingerprint !== fingerprint) { invalid.add(hit.origin_id); continue; }
    for (const ref of hit.evidence_refs) row.evidence.add(ref);
    for (const c of hit.contributions) {
      const original = source.get(c?.chunk_id);
      if (original?.class === c?.class && original && positiveFinite(c.amount_u) && c.amount_u <= original.amount_u) {
        const prior = row.byChunk.get(c.chunk_id);
        if (!prior || c.amount_u > prior.amount_u) row.byChunk.set(c.chunk_id,c);
      }
    }
    origins.set(hit.origin_id,row);
  }
  const added = [], expects = [], excluded = [], action_edges = [];
  for (const [origin, row] of origins) {
    const verdict = e => id(e?.edge_id) && ms(e.lag_ms) && ms(now_ms+e.lag_ms) && unit(e.share) &&
      (e.purpose === 'association' && id(e.target_sa_id) || e.purpose === 'expectation' && id(e.match_key) && id(e.channel) ||
       e.purpose === 'action' && id(e.capability));
    if (invalid.has(origin) || row.edges.some(e=>!verdict(e)) || new Set(row.edges.map(e=>e.edge_id)).size!==row.edges.length ||
        row.edges.reduce((n,e)=>n+e.share,0) > 1 + Number.EPSILON) {
      excluded.push({origin_id:origin,reason:'invalid_successor_snapshot'}); continue;
    }
    const r = [...row.byChunk.values()].filter(c=>c.class==='R'), b_R = sum(r), b = sum([...row.byChunk.values()]);
    if (!(b > 0)) continue;
    const where = { turn_id, origin_id:origin, evidence_refs:[...row.evidence].sort(cmp) };
    for (const e of [...row.edges].sort((a,b)=>cmp(a.edge_id,b.edge_id)).slice(0,LIMITS.successors)) {
      if (e.lag_ms > 12_000 || e.share === 0) continue;
      const delta = K*b*e.share/(1+.35*e.lag_ms/1000);
      const key = digest([scope,beat_id,turn_id,origin,e.edge_id]);
      if (e.purpose === 'association') added.push({ chunk_id:`v:${key}`, sa_id:e.target_sa_id, class:'V', amount_u:delta,
        origin_ref:{...where, edge_id:e.edge_id}, touched_ms:now_ms, eligible_beat:null, deferred:true });
      if (e.purpose === 'expectation') expects.push({ expect_id:`x:${key}`, scope:{...scope}, turn_id, match_key:e.match_key, channel:e.channel,
        target_ms:now_ms+e.lag_ms, window_ms:Math.max(60,.15*e.lag_ms), remaining_v:delta, principal_u:b_R*e.share,
        rho:b_R/b, shares:r.map(c=>({ chunk_id:c.chunk_id, share:c.amount_u/b_R })), origin_ref:{...where,edge_id:e.edge_id} });
      if (e.purpose === 'action') action_edges.push({ capability:e.capability, edge_id:e.edge_id, amount_u:delta, ...where });
    }
    if (row.edges.length > LIMITS.successors) excluded.push({origin_id:origin,reason:'successor_budget', omitted:row.edges.length-LIMITS.successors});
  }
  return { chunks:added, expects, action_edges, excluded };
}

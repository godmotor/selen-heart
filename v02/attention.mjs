import { cmp, id, ms, positiveFinite, unit } from './contracts.mjs';

export const FOCUS_COUNT = 24;
const similarity = (a, b) => {
  const divisor = Math.max(a.size, b.size);
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return divisor ? shared / divisor : 0;
};

/** Ranking parameters must identify an explicit experimental snapshot. The
 * spec defines lexicographic priority, not aggregation, time direction or ties. */
export function selectFocus(candidates, policy) {
  const unavailable = (reason, ranked = []) => ({ status: 'unresolved', reason, focal: [], ranked, required: FOCUS_COUNT });
  if (!id(policy?.version) || !['mean','sum'].includes(policy.aggregate) ||
      !['oldest','newest'].includes(policy.time_order) || policy.tie_break !== 'sa_id_asc') return unavailable('attention_policy_unset');
  if (policy.active_capacity != null && (!ms(policy.active_capacity) || policy.active_capacity < FOCUS_COUNT)) return unavailable('focus_capacity_unresolved');
  if (!Array.isArray(candidates) || candidates.length > 256 || candidates.some(c => !id(c?.sa_id) || !ms(c.touched_ms) ||
      !Number.isFinite(c.global_idf) || c.global_idf < 0 || !Array.isArray(c.features) || !c.features.every(id)) ||
      new Set(candidates.map(c => c.sa_id)).size !== candidates.length) return unavailable('invalid_attention_snapshot');
  if (policy.active_capacity != null && candidates.length > policy.active_capacity) return unavailable('active_capacity_exceeded');
  const rows = candidates.map(({sa_id, features, touched_ms, global_idf}) => ({ sa_id, touched_ms, global_idf, set: new Set(features), sum: 0 }));
  for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
    const s = similarity(rows[i].set, rows[j].set);
    rows[i].sum += s; rows[j].sum += s;
  }
  const sign = policy.time_order === 'oldest' ? 1 : -1;
  const ranked = rows.map(({ sa_id, touched_ms, global_idf, sum }) => ({
    sa_id, touched_ms, global_idf, similarity: policy.aggregate === 'mean' ? sum / Math.max(1, rows.length - 1) : sum,
  })).sort((a, b) => b.similarity - a.similarity || b.global_idf - a.global_idf || sign * (a.touched_ms - b.touched_ms) || cmp(a.sa_id, b.sa_id));
  if (ranked.length < FOCUS_COUNT) return unavailable('insufficient_focus_candidates', ranked);
  return { status: 'ready', reason: null, focal: ranked.slice(0, FOCUS_COUNT), ranked, required: FOCUS_COUNT };
}

/** Separate gain quota N; it never clips the recall focus list. */
export function allocateGain(chunks, dt_s, arousal, policy, eligibleBeat) {
  if (!Array.isArray(chunks) || !Number.isFinite(dt_s) || dt_s < 0 || !unit(arousal) ||
      !id(policy?.version) || !Number.isSafeInteger(policy.N) || policy.N < 1 || !positiveFinite(policy.a_max) ||
      !unit(policy.floor) || !positiveFinite(policy.sigma) || !positiveFinite(policy.w_min)) {
    return { status: 'unavailable', chunks, budget_u: 0, allocations: [] };
  }
  const groups = new Map();
  for (const chunk of chunks) {
    const g = groups.get(chunk.sa_id) ?? { sa_id: chunk.sa_id, amount: 0, fresh: false };
    g.amount += chunk.amount_u;
    g.fresh ||= chunk.eligible_beat === eligibleBeat;
    groups.set(chunk.sa_id, g);
  }
  const scored = [...groups.values()].map(g => {
    const { fatigue = 0, bonus = 0 } = policy.by_sa?.[g.sa_id] ?? {};
    if (!unit(fatigue) || !unit(bonus)) throw new TypeError('Invalid attention gain factor');
    return { ...g, fatigue, weight: g.amount * (1 + bonus) * (1 - fatigue) };
  });
  const eligible = scored.filter(x => x.weight >= policy.w_min);
  const N = eligible.sort((a,b) => b.weight - a.weight || cmp(a.sa_id,b.sa_id)).slice(0,policy.N);
  const total = N.reduce((sum, x) => sum + x.weight, 0);
  const budget_u = total > 0 && eligible.some(x => x.fresh) ? policy.a_max * (policy.floor + (1-policy.floor)*arousal) * Math.min(dt_s,.2) : 0;
  if (budget_u === 0) return { status: 'ready', chunks, budget_u, allocations: [] };
  const allocations = N.map(x => ({ sa_id: x.sa_id, gain_u: Math.max(0, Math.min(4 - x.amount, budget_u * x.weight / total * (1 - x.fatigue))), base_u: x.amount }));
  const selected = new Map(allocations.map(x => [x.sa_id, x]));
  return { status: 'ready', budget_u, allocations, chunks: chunks.map(c => {
    const item = selected.get(c.sa_id);
    return { ...c, amount_u: c.amount_u * (item ? 1 + item.gain_u / item.base_u : Math.exp(-policy.sigma * budget_u)) };
  }) };
}

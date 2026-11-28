import { cmp, halfOpen, id, ms, refs, sameScope, scopeKey } from './contracts.mjs';

const pair = (from, to) => JSON.stringify([from, to]);
const edgeKey = e => pair(e.from_id, e.to_id);
const list = (map, key, value) => {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
};

function reachable(root, links, endpoint) {
  const seen = new Set([root]);
  const queue = [root];
  for (let i = 0; i < queue.length; i++) {
    for (const edge of links.get(queue[i]) ?? []) {
      const next = edge[endpoint];
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return seen;
}

function findPath(from, to, outgoing, needsMiddle = false) {
  const byEnd = new Map([[from, null]]);
  const queue = [from];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    for (const edge of outgoing.get(node) ?? []) {
      const end = edge.to_id;
      if ((needsMiddle && node === from && end === to) || byEnd.has(end)) continue;
      byEnd.set(end, edge);
      if (end === to) {
        const path = [];
        for (let tail = edge; tail; tail = byEnd.get(tail.from_id)) path.push(tail);
        return path.reverse();
      }
      queue.push(end);
    }
  }
  return [];
}

// A strict relation cannot contain a directed cycle. Keep an actual witness,
// not all edges incident on nodes that happen to be downstream of a cycle.
function findCycle(nodes, outgoing) {
  const done = new Set();
  for (const root of nodes) {
    if (done.has(root)) continue;
    const stack = [{ node: root, index: 0, edge: null }];
    const active = new Map([[root, 0]]);
    while (stack.length) {
      const f = stack.at(-1);
      const edge = outgoing.get(f.node)?.[f.index++];
      if (!edge) { done.add(f.node); active.delete(f.node); stack.pop(); continue; }
      const end = edge.to_id;
      if (active.has(end)) return [...stack.slice(active.get(end) + 1).map(x => x.edge), edge];
      if (!done.has(end)) { active.set(end, stack.length); stack.push({ node: end, index: 0, edge }); }
    }
  }
  return [];
}

/** Pure graph deduction; the records are already encoded/verified by a caller.
 * Exact IDs implement 是不是 here. Do not use refer.mjs's label ranking or the
 * permissive same() comparisons for identity. Relation rules declare semantics.
 */
export function inferRelation(input = {}) {
  const { scope, as_of_utc_ms, query, records, relation_rules } = input ?? {};
  const unresolved = (reason, status = 'unresolved', conflicts = []) => ({
    status, reason, claim: null, entity_path: [], steps: [], premise_record_ids: [], evidence_refs: [], conflicts,
  });
  const { from_id, to_id, relation_id, direction } = query ?? {};
  if (!scopeKey(scope) || !ms(as_of_utc_ms) || ![from_id, to_id, relation_id, direction].every(id) ||
      !Array.isArray(records) || !Array.isArray(relation_rules)) return unresolved('invalid_input');
  const rules = relation_rules.filter(r => r?.relation_id === relation_id && r?.direction === direction);
  const rule = rules[0];
  if (rules.length !== 1 || !id(rule?.rule_id) || rule.transitive !== true || typeof rule.asymmetric !== 'boolean') {
    return unresolved('transitive_rule_not_declared', 'not_representable');
  }
  if (from_id === to_id) return unresolved('distinct_endpoints_required');

  const outgoing = new Map(), incoming = new Map(), negatives = new Map(), recordIds = new Set();
  const matching = records.filter(r => {
    const e = r?.conclusion;
    return sameScope(r?.scope, scope) && r.status === 'verified' && id(r.record_id) &&
      halfOpen(as_of_utc_ms, r.valid_from_utc_ms, r.valid_to_utc_ms) &&
      e?.relation_id === relation_id && e.direction === direction && id(e.from_id) && id(e.to_id) &&
      ['positive', 'negative'].includes(e.polarity) && refs(e.evidence_refs);
  }).sort((a, b) => cmp(a.record_id, b.record_id));
  for (const r of matching) {
    if (recordIds.has(r.record_id)) return unresolved('duplicate_record_id');
    recordIds.add(r.record_id);
    const { from_id, to_id, polarity, evidence_refs } = r.conclusion;
    const step = { record_id: r.record_id, rule_id: rule.rule_id, relation_id, direction, from_id, to_id, polarity,
      evidence_refs: [...new Set(evidence_refs)].sort(cmp), valid_from_utc_ms: r.valid_from_utc_ms, valid_to_utc_ms: r.valid_to_utc_ms };
    if (polarity === 'negative') list(negatives, edgeKey(step), step);
    else { list(outgoing, from_id, step); list(incoming, to_id, step); }
  }

  const forward = reachable(from_id, outgoing, 'to_id');
  const backward = reachable(to_id, incoming, 'from_id');
  const relevant = new Map(), conflicts = [];
  const reportConflict = (kind, edges) => ({ kind, premise_record_ids: edges.map(e => e.record_id), steps: edges });
  for (const [start, edges] of outgoing) {
    if (!forward.has(start)) continue;
    for (const edge of edges) {
      if (!backward.has(edge.to_id)) continue;
      list(relevant, start, edge);

    }
  }
  if (rule.asymmetric) {
    const cycle = findCycle(relevant.keys(), relevant);
    if (cycle.length) conflicts.push(reportConflict('strict_cycle', cycle));
  }
  for (const denials of negatives.values()) {
    const [edge] = denials;
    if (!forward.has(edge.from_id) || !backward.has(edge.to_id)) continue;
    const witness = edge.from_id === edge.to_id
      ? (relevant.get(edge.from_id) ?? []).filter(e => e.to_id === edge.to_id).slice(0, 1)
      : findPath(edge.from_id, edge.to_id, relevant);
    if (witness.length) conflicts.push(reportConflict('polarity_conflict', [...witness, ...denials]));
  }
  const steps = findPath(from_id, to_id, relevant, true);
  if (conflicts.length) return unresolved('conflicting_premises', 'conflict', conflicts);
  if (!steps.length) return unresolved('no_verified_path');
  return {
    status: 'derived', reason: null, claim: { relation_id, direction, from_id, to_id },
    entity_path: [from_id, ...steps.map(s => s.to_id)], steps,
    premise_record_ids: steps.map(s => s.record_id), evidence_refs: steps.map(s => [...s.evidence_refs]), conflicts: [],
  };
}

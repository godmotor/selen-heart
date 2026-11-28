import { canonical, cmp, id, keyed, own, positiveFinite, sameScope, scopeKey, unique } from './contracts.mjs';
import { bindReadLines, ORDINAL_PATTERN, ordinal, original, span } from './literals.mjs';
import { supportsReadLines } from './fc.mjs';

const TYPES = new Map([
  ['ordinal', [ORDINAL_PATTERN, ordinal]],
  ['word', ['[\\p{L}\\p{N}_-]+', x => x]],
]);
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const validator = (value, type) => ({
  positive_integer: x => Number.isSafeInteger(x) && x > 0, id, string: x => typeof x === 'string' && x.length > 0,
}[type] ?? (() => false))(value);

function matchEntry(entry, clause, event, raw, context, clauseRef) {
  if (entry.status !== 'approved' || !id(entry.map_id) || !id(entry.source_ref) || !Array.isArray(entry.pattern) || !entry.pattern.length ||
      (entry.scope != null && !sameScope(entry.scope, event.scope))) return null;
  const captures = [], segments = [];
  for (const part of entry.pattern) {
    if (typeof part === 'string' && part.length) { segments.push(escape(part)); continue; }
    if (!id(part?.capture) || !TYPES.has(part.type) || captures.some(x => x.capture === part.capture)) return null;
    captures.push(part);
    segments.push(`(${TYPES.get(part.type)[0]})`);
  }
  const match = new RegExp(`^(?:${segments.join('')})$`, 'du').exec(clause.text);
  if (!match || match[0] !== clause.text) return null;
  const getContext = key => {
    const c = own(context, key) ? context[key] : null;
    return c?.status === 'approved' && sameScope(c.scope, event.scope) && id(c.source_ref) ? c : null;
  };
  if (Object.entries(entry.guards ?? {}).some(([k, v]) => getContext(k)?.value !== v)) return null;
  const vars = new Map(captures.map(({ capture, type }, i) => {
    const [s, e] = match.indices[i + 1];
    return [capture, { value: TYPES.get(type)[1](match[i + 1]), span_refs: [span(event, raw, s + clause.start, e + clause.start)] }];
  }));
  const find = slot => {
    const spec = own(entry.slots, slot) ? entry.slots[slot] : null;
    if (spec == null) return null;
    if (own(spec, 'capture')) return vars.get(spec.capture);
    if (own(spec, 'constant')) return { value: spec.constant, span_refs: [clauseRef] };
    const c = getContext(spec.context);
    return c ? { value: c.value, span_refs: [], context_ref: c.source_ref } : null;
  };
  return { find };
}

function bindClauses(event, raw, readMap, context) {
  if (!id(readMap?.version) || !Array.isArray(readMap.node_defs) || !Array.isArray(readMap.entries)) return [];
  const defs = keyed(readMap.node_defs.filter(d => id(d?.node_id) && id(d.node_version) && Array.isArray(d.slots)), 'node_id');
  const clauses = [...raw.text.matchAll(/[^，,；;。！？!?]+/gu)].filter(m => m[0].trim()).map(m => ({
    text: m[0].trim(), start: m.index + (m[0].length - m[0].trimStart().length),
  }));
  const quoted = /[「」『』“”‘’"`《》]/u.test(raw.text);
  return clauses.map((clause, i) => {
    const literalRef = span(event, raw, clause.start, clause.start + clause.text.length);
    const base = { binding_id: `${event.event_id}:clause:${i}`, event_id: event.event_id, scope: { ...event.scope },
      span_refs: [literalRef], map_version: readMap.version, map_ids: [], slot_values: {} };
    const hits = [];
    if (!quoted) for (const entry of readMap.entries) {
      const def = defs.get(entry?.node_id);
      if (!def || def.slots.some(s => !id(s?.slot_id) || !id(s.type))) continue;
      const match = matchEntry(entry, clause, event, raw, context, literalRef);
      if (!match) continue;
      const slots = [];
      const missing = [];
      for (const s of def.slots) {
        const found = match.find(s.slot_id);
        if (found && validator(found.value, s.type)) slots.push([s.slot_id, found]);
        else if (s.required === true) missing.push(s.slot_id);
      }
      hits.push({ map_id: entry.map_id, source_ref: entry.source_ref, node_id: def.node_id, node_version: def.node_version,
        slot_values: Object.fromEntries(slots), missing_slots: missing });
    }
    if (!hits.length) return { ...base, status: 'unknown' };
    const meanings = unique(hits.map(x => canonical([x.node_id, x.node_version,
      Object.fromEntries(Object.entries(x.slot_values).map(([k,v]) => [k,v.value]))])));
    const map_ids = unique(hits.map(x => x.map_id)).sort(cmp);
    if (meanings.length !== 1) return { ...base, map_ids, status: 'ambiguous', candidate_node_ids: unique(hits.map(x => x.node_id)).sort(cmp) };
    hits.sort((a,b) => cmp(a.map_id,b.map_id));
    const { node_id, node_version, slot_values, missing_slots } = hits[0];
    return { ...base, map_ids, node_id, node_version, slot_values, source_refs: unique(hits.map(x => x.source_ref)).sort(cmp),
      missing_slots, status: missing_slots.length ? 'partial' : 'bound' };
  });
}

export function hearSentence(event, { read_map, context = {}, tool_registry } = {}) {
  const empty = { status: 'unavailable', frame: 'unknown', address: 'ambient', node_bindings: [], cues: [], binding: null };
  const raw = original(event);
  if (!raw || !scopeKey(event.scope) || event.payload.final === false || /[。！？!?][\s\S]*\S/u.test(raw.text)) return empty;
  const address = event.payload.address === 'direct' && event.trust === 'user' ? 'direct' : 'ambient';
  const binding = address === 'direct' && supportsReadLines(tool_registry) ? bindReadLines(event, tool_registry.version) : null;
  const node_bindings = bindClauses(event, raw, read_map, context);
  const map = new Map();
  for (const b of node_bindings.filter(x => x.status === 'bound')) {
    for (const r of read_map?.cue_rules ?? []) {
      if (r?.status !== 'approved' || r.node_id !== b.node_id || !id(r.rule_id) || !id(r.sa_prefix) || !positiveFinite(r.amount_u) ||
          (r.scope != null && !sameScope(r.scope, event.scope))) continue;
      const slot = own(b.slot_values, r.slot_id) ? b.slot_values[r.slot_id] : null;
      if (!slot || !['number','string'].includes(typeof slot.value)) continue;
      const sa_id = r.sa_prefix + slot.value;
      if (!id(sa_id)) continue;
      const key = canonical([event.event_id, sa_id, b.span_refs]);
      const prev = map.get(key);
      if (!prev) map.set(key, { sa_id, binding_id: b.binding_id, amount_u: r.amount_u,
        rule_ids: [r.rule_id], origin_ref: b.span_refs[0] });
      else {
        prev.rule_ids = unique([...prev.rule_ids, r.rule_id]).sort(cmp);
        if (r.amount_u !== prev.amount_u) prev.unresolved = true;
      }
    }
  }
  const frame = binding ? 'command' : /[？?]\s*$/u.test(raw.text) ? 'question' : node_bindings.some(x => x.status === 'bound') ? 'statement' : 'unknown';
  return { status: 'ready', address, frame, node_bindings, cues: [...map.values()].filter(c => !c.unresolved), binding };
}

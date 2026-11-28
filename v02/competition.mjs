import { cmp, id, refs, unit, unique } from './contracts.mjs';

export const SOURCE_TIERS = Object.freeze(['self_composed','teacher_taught','user_confirmed_correct']);
const states = ['pass','unknown','denied'];

function scored(chord, policy) {
  const parts = chord?.confidence_parts;
  if (!id(chord?.chord_id) || chord.scale_id !== policy.scale_id || !Array.isArray(parts) || !parts.length ||
      parts.some(p => !id(p?.part_id) || !id(p.origin_id) || !unit(p.confidence) || !refs(p.evidence_refs) ||
        !SOURCE_TIERS.includes(p.source_tier)) || unique(parts.map(p => p.part_id)).length !== parts.length ||
      unique(parts.map(p => p.origin_id)).length !== parts.length ||
      !Array.isArray(chord.unresolved_slots) || !chord.unresolved_slots.every(id) ||
      !['permission','safety','evidence'].every(k => states.includes(chord.gates?.[k]))) return null;
  const ordered = structuredClone(parts).sort((a,b)=>cmp(a.part_id,b.part_id));
  // Obvious duplication is not independent support. Calibration of correlated
  // but differently sourced parts belongs to the explicitly chosen scale.
  const uses = ordered.flatMap(p=>unique(p.evidence_refs));
  if (unique(uses).length !== uses.length) return null;
  return { chord_id:chord.chord_id, score_at_decision:ordered.reduce((n,p)=>n*p.confidence,1),
    score_version:policy.score_version, scale_id:policy.scale_id, confidence_parts:ordered,
    gates:{...chord.gates}, unresolved_slots:[...chord.unresolved_slots], relation_status:chord.relation_status ?? null };
}

/** Transparent product on an explicitly configured evaluation scale. No innate
 * execution line, source multipliers, tie-breaking winner or fallback winner. */
export function rankChords(chords, policy) {
  const result = (status, reason, ranking = [], selected_id = null) => ({ status, reason, ranking, selected_id,
    policy_version:id(policy?.version) ? policy.version : null, execution_line:unit(policy?.execution_line) ? policy.execution_line : null });
  if (!Array.isArray(chords)) return result('unknown','invalid_chord_batch');
  const conflict = chords.some(c=>c?.relation_status==='conflict');
  const hardDenied = rows => rows.some(c=>c?.gates?.safety==='denied') ? 'safety_denied' :
    rows.some(c=>c?.gates?.permission==='denied') ? 'permission_denied' : null;
  const comparable = id(policy?.version) && id(policy.score_version) && id(policy.scale_id) && unit(policy.execution_line);
  const rows = comparable ? chords.map(c=>scored(c,policy)) : [];
  const ranking = rows.filter(Boolean).sort((a,b)=>b.score_at_decision-a.score_at_decision || cmp(a.chord_id,b.chord_id));
  if (!comparable || ranking.length !== chords.length || unique(ranking.map(x=>x.chord_id)).length!==ranking.length) {
    const denial = hardDenied(chords);
    return denial ? result('denied',denial,ranking) : result('unknown',conflict?'conflicting_premises':
      comparable?'incomparable_chords':'decision_policy_unset',ranking);
  }
  if (!ranking.length) return result('unknown','no_scored_chords');
  const top = ranking[0], tied = ranking.filter(x=>x.score_at_decision===top.score_at_decision);
  const denial = hardDenied(conflict ? chords : tied);
  if (denial) return result('denied',denial,ranking);
  if (conflict) return result('unknown','conflicting_premises',ranking);
  if (tied.length > 1) return result('unknown','tied_chords',ranking);
  if (top.gates.permission!=='pass' || top.gates.safety!=='pass') return result('unknown','hard_gate_unavailable',ranking);
  if (top.gates.evidence!=='pass' || top.unresolved_slots.length) return result('unknown','evidence_unresolved',ranking);
  if (top.score_at_decision < policy.execution_line) return result('unknown','below_execution_line',ranking);
  return result('selected',null,ranking,top.chord_id);
}

import { NATIVE_OPERATOR_IDS, same, relate } from './operators.mjs';

export const TEACHING_STATE_VERSION = 1;
export const MAX_DEFER_HOPS = 16;
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const nonEmpty = (x) => typeof x === 'string' && x.trim().length > 0;
const clone = (x) => JSON.parse(JSON.stringify(x));
const trustedApprovedEdges = new WeakSet();
const trustedAnchors = new WeakSet();
const trustedCandidates = new WeakSet();
const trustedDeferredRequests = new WeakSet();
const trustedAnswerCandidates = new WeakSet();
const trustedAnswerExamples = new WeakSet();
const trustedTransitivePolicy = new WeakMap();
const DIRECTIONS = new Set(['forward', 'reverse']);
const POLARITIES = new Set(['positive', 'negative', 'conditional']);
const SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function cloneTrusted(source, destination, sourceSet, destinationSet) {
  source.forEach((item, index) => {
    if (sourceSet.has(item)) destinationSet.add(destination[index]);
  });
}

function policyFingerprint(state) {
  return JSON.stringify(state.transitive_relation_types);
}

function markTrustedTransitivePolicy(state) {
  trustedTransitivePolicy.set(state, policyFingerprint(state));
}

function assertTrustedState(state) {
  validateState(state);
  if (trustedTransitivePolicy.get(state) !== policyFingerprint(state)) {
    throw new TypeError('teaching state or transitive relation registry is not trusted');
  }
  return state;
}

function cloneTeachingState(state) {
  const copied = clone(state);
  if (trustedTransitivePolicy.get(state) === policyFingerprint(state)) markTrustedTransitivePolicy(copied);
  cloneTrusted(state.approved_edges, copied.approved_edges, trustedApprovedEdges, trustedApprovedEdges);
  cloneTrusted(state.anchors, copied.anchors, trustedAnchors, trustedAnchors);
  cloneTrusted(state.candidates, copied.candidates, trustedCandidates, trustedCandidates);
  cloneTrusted(state.deferred_requests, copied.deferred_requests, trustedDeferredRequests, trustedDeferredRequests);
  cloneTrusted(state.answer_example_candidates, copied.answer_example_candidates, trustedAnswerCandidates, trustedAnswerCandidates);
  cloneTrusted(state.answer_examples, copied.answer_examples, trustedAnswerExamples, trustedAnswerExamples);
  return copied;
}

function trustedEdges(state, scope = null) {
  return state.approved_edges.filter((edge) => trustedApprovedEdges.has(edge) && (scope === null || edge.scope === scope));
}

function time(value, name) {
  if (!finite(value) || value < 0) throw new TypeError(`${name} must be a finite non-negative timestamp`);
}

function validImportedApprovedEdge(edge) {
  return edge !== null && typeof edge === 'object' && !Array.isArray(edge)
    && nonEmpty(edge.edge_id) && nonEmpty(edge.subject_term_id) && nonEmpty(edge.object_term_id)
    && NATIVE_OPERATOR_IDS.includes(edge.operator)
    && (edge.operator === 'relate' ? nonEmpty(edge.relation_type) : edge.relation_type === null || nonEmpty(edge.relation_type))
    && DIRECTIONS.has(edge.direction) && POLARITIES.has(edge.polarity)
    && Array.isArray(edge.conditions) && edge.conditions.every((condition) => typeof condition === 'string')
    && nonEmpty(edge.scope) && finite(edge.valid_from_ms) && edge.valid_from_ms >= 0
    && (edge.valid_until_ms === null || (finite(edge.valid_until_ms) && edge.valid_until_ms >= edge.valid_from_ms))
    && nonEmpty(edge.source_ref) && Array.isArray(edge.evidence_refs) && edge.evidence_refs.length > 0
    && edge.evidence_refs.every(nonEmpty) && nonEmpty(edge.reviewed_by) && nonEmpty(edge.review_ref)
    && nonEmpty(edge.approval_receipt_id) && finite(edge.approved_at_ms) && edge.approved_at_ms >= edge.valid_from_ms
    && (edge.valid_until_ms === null || edge.approved_at_ms <= edge.valid_until_ms);
}

function validImportedAnchor(anchor) {
  return anchor !== null && typeof anchor === 'object' && !Array.isArray(anchor)
    && nonEmpty(anchor.term_id) && nonEmpty(anchor.scope)
    && anchor.source_ref === 'language-prior:我' && anchor.status === 'anchor';
}

function validImportedCandidate(candidate) {
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)
    && nonEmpty(candidate.candidate_id) && nonEmpty(candidate.sentence_id) && nonEmpty(candidate.proposition_id)
    && NATIVE_OPERATOR_IDS.includes(candidate.operator)
    && nonEmpty(candidate.subject_term_id) && nonEmpty(candidate.object_term_id)
    && (candidate.operator === 'relate' ? nonEmpty(candidate.relation_type) : candidate.relation_type === null || nonEmpty(candidate.relation_type))
    && DIRECTIONS.has(candidate.direction) && POLARITIES.has(candidate.polarity)
    && Array.isArray(candidate.conditions) && candidate.conditions.every((condition) => typeof condition === 'string')
    && nonEmpty(candidate.scope) && finite(candidate.valid_from_ms) && candidate.valid_from_ms >= 0
    && (candidate.valid_until_ms === null || (finite(candidate.valid_until_ms) && candidate.valid_until_ms >= candidate.valid_from_ms))
    && nonEmpty(candidate.source_ref) && Array.isArray(candidate.evidence_refs) && candidate.evidence_refs.length > 0
    && candidate.evidence_refs.every(nonEmpty) && Array.isArray(candidate.input_term_ids)
    && ['pending_approval', 'approved'].includes(candidate.status)
    && (candidate.status === 'pending_approval' ? candidate.approval_receipt_id == null : nonEmpty(candidate.approval_receipt_id))
    && typeof candidate.eligible_for_approval === 'boolean';
}

function validImportedDeferredRequest(request) {
  return request !== null && typeof request === 'object' && !Array.isArray(request)
    && nonEmpty(request.deferred_id) && nonEmpty(request.source_sentence_id) && nonEmpty(request.scope)
    && nonEmpty(request.source_ref) && Array.isArray(request.path_candidate_ids) && request.path_candidate_ids.length > 0
    && request.path_candidate_ids.every(nonEmpty) && nonEmpty(request.frontier_term_id)
    && Array.isArray(request.visited_term_ids) && request.visited_term_ids.every(nonEmpty)
    && Number.isInteger(request.hop_count) && request.hop_count >= 1 && request.hop_count <= MAX_DEFER_HOPS
    && (request.anchor_term_id === null || nonEmpty(request.anchor_term_id))
    && ['deferred', 'ready_for_approval', 'connected', 'paused_rejected', 'paused_cycle', 'paused_hop_limit'].includes(request.status)
    && finite(request.updated_at_ms) && request.updated_at_ms >= 0;
}

function validImportedAnswerExampleCandidate(candidate) {
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)
    && nonEmpty(candidate.candidate_id) && nonEmpty(candidate.example_id)
    && nonEmpty(candidate.question) && nonEmpty(candidate.answer) && nonEmpty(candidate.scope)
    && nonEmpty(candidate.source_ref) && Array.isArray(candidate.evidence_refs) && candidate.evidence_refs.length > 0
    && candidate.evidence_refs.every(nonEmpty) && finite(candidate.created_at_ms) && candidate.created_at_ms >= 0
    && ['pending_approval', 'approved'].includes(candidate.status);
}

function validImportedAnswerExample(example) {
  return example !== null && typeof example === 'object' && !Array.isArray(example)
    && nonEmpty(example.example_id) && nonEmpty(example.candidate_id)
    && nonEmpty(example.question) && nonEmpty(example.answer) && nonEmpty(example.scope)
    && nonEmpty(example.source_ref) && Array.isArray(example.evidence_refs) && example.evidence_refs.length > 0
    && example.evidence_refs.every(nonEmpty) && finite(example.created_at_ms) && example.created_at_ms >= 0
    && nonEmpty(example.reviewed_by) && nonEmpty(example.review_ref)
    && example.reviewed_by !== example.source_ref && example.review_ref !== example.source_ref
    && nonEmpty(example.approval_receipt_id) && finite(example.approved_at_ms) && example.approved_at_ms >= example.created_at_ms
    && example.status === 'approved';
}

function sealTeachingState(state) {
  validateState(state);
  if (trustedTransitivePolicy.get(state) !== policyFingerprint(state)) {
    throw new TypeError('cannot seal teaching state with an untrusted transitive relation registry');
  }
  return freezeDeep(state);
}

function validateState(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s) || s.schema_version !== TEACHING_STATE_VERSION) throw new TypeError('invalid teaching state/version');
  for (const key of ['sentences', 'observed_forms', 'anchors', 'candidates', 'approved_edges', 'deferred_requests', 'attention_terms', 'answer_example_candidates', 'answer_examples', 'language_priors', 'transitive_relation_types']) {
    if (!Array.isArray(s[key])) throw new TypeError(`state.${key} must be an array`);
  }
  if (JSON.stringify(s.language_priors) !== JSON.stringify(['我'])) throw new TypeError('the only language prior is 我');
  if (s.transitive_relation_types.some((x) => !nonEmpty(x)) || new Set(s.transitive_relation_types).size !== s.transitive_relation_types.length) throw new TypeError('invalid transitive relation registry');
  if (s.attention_terms.some((x) => !nonEmpty(x)) || new Set(s.attention_terms).size !== s.attention_terms.length) throw new TypeError('invalid attention vocabulary');
  for (const [key, id] of [
    ['sentences', 'sentence_id'], ['candidates', 'candidate_id'], ['approved_edges', 'edge_id'],
    ['deferred_requests', 'deferred_id'], ['answer_example_candidates', 'candidate_id'], ['answer_examples', 'example_id'],
  ]) {
    const ids = s[key].map((item) => item && typeof item === 'object' ? item[id] : undefined);
    if (ids.some((x) => !nonEmpty(x)) || new Set(ids).size !== ids.length) throw new TypeError(`${key} IDs must be unique non-empty strings`);
  }
  const sentenceById = new Map();
  for (const sentence of s.sentences) {
    if (!sentence || typeof sentence !== 'object' || Array.isArray(sentence) || !nonEmpty(sentence.sentence_id)
      || !finite(sentence.at_ms) || !Array.isArray(sentence.tokens)) throw new TypeError('invalid teaching sentence record');
    sentenceById.set(sentence.sentence_id, sentence);
  }
  for (const candidate of s.candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new TypeError('invalid relation candidate record');
    const sentence = sentenceById.get(candidate.sentence_id);
    if (!sentence) throw new TypeError('relation candidate references a missing source sentence');
    const sourceSpans = new Set(sentence.tokens.map((token) => token?.span_id).filter(nonEmpty));
    if (!Array.isArray(candidate.evidence_refs) || candidate.evidence_refs.some((ref) => !sourceSpans.has(ref))) {
      throw new TypeError('relation candidate evidence must reference its source sentence spans');
    }
  }
  const candidateById = new Map(s.candidates.map((candidate) => [candidate.candidate_id, candidate]));
  for (const request of s.deferred_requests) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('invalid deferred request record');
    if (!sentenceById.has(request.source_sentence_id)) throw new TypeError('deferred request references a missing source sentence');
    const path = request.path_candidate_ids.map((id) => candidateById.get(id));
    if (path.some((candidate) => !candidate)) throw new TypeError('deferred path references a missing relation candidate');
    if (path.length !== request.hop_count || path[0].sentence_id !== request.source_sentence_id) throw new TypeError('deferred path candidate count/source sentence mismatch');
    if (path.some((candidate) => candidate.deferred_id !== request.deferred_id || candidate.scope !== request.scope)) {
      throw new TypeError('deferred path candidate identity/scope mismatch');
    }
    let frontier = path[0].object_term_id;
    const visited = new Set([path[0].subject_term_id, path[0].object_term_id]);
    for (const candidate of path.slice(1)) {
      const subjectIsFrontier = candidate.subject_term_id === frontier;
      const objectIsFrontier = candidate.object_term_id === frontier;
      if (subjectIsFrontier === objectIsFrontier) throw new TypeError('deferred path candidates do not form a single-hop chain');
      frontier = subjectIsFrontier ? candidate.object_term_id : candidate.subject_term_id;
      visited.add(frontier);
    }
    if (frontier !== request.frontier_term_id || visited.size !== request.visited_term_ids.length
      || request.visited_term_ids.some((term) => !visited.has(term))) throw new TypeError('deferred path frontier/visited terms do not match its candidates');
    const latestPathTime = Math.max(...path.map((candidate) => sentenceById.get(candidate.sentence_id).at_ms));
    if (request.updated_at_ms < latestPathTime) throw new TypeError('deferred request timestamp predates its path candidates');
  }
  const approvalIds = [...s.approved_edges, ...s.answer_examples].map((record) => record?.approval_receipt_id).filter(nonEmpty);
  if (new Set(approvalIds).size !== approvalIds.length) throw new TypeError('approval receipt IDs must be unique across relation and answer approvals');
  return s;
}

export function createTeachingState({ transitive_relation_types = [] } = {}) {
  if (!Array.isArray(transitive_relation_types) || transitive_relation_types.some((x) => !nonEmpty(x))) throw new TypeError('transitive_relation_types must be non-empty strings');
  const state = {
    schema_version: TEACHING_STATE_VERSION,
    language_priors: ['我'],
    transitive_relation_types: [...new Set(transitive_relation_types)],
    sentences: [], observed_forms: [], anchors: [], candidates: [], approved_edges: [], deferred_requests: [],
    attention_terms: [], answer_example_candidates: [], answer_examples: [],
  };
  markTrustedTransitivePolicy(state);
  return sealTeachingState(state);
}

function normalizeInput(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new TypeError('sentence input must be an object');
  if (!nonEmpty(x.sentence_id) || typeof x.text !== 'string' || !x.text.length || !nonEmpty(x.scope) || !nonEmpty(x.source_ref)) throw new TypeError('sentence_id, text, scope, and source_ref are required');
  time(x.at_ms, 'sentence.at_ms');
  return { sentence_id: x.sentence_id, text: x.text, scope: x.scope, source_ref: x.source_ref, at_ms: x.at_ms };
}

function observe(text, sentenceId) {
  const tokens = [];
  for (const part of SEGMENTER.segment(text)) {
    if (/^\s+$/u.test(part.segment)) continue;
    const start = Buffer.byteLength(text.slice(0, part.index), 'utf8');
    const end = start + Buffer.byteLength(part.segment, 'utf8');
    tokens.push({ span_id: `span:${sentenceId}:${start}:${end}`, start_byte: start, end_byte: end, surface: part.segment, is_word_like: part.isWordLike === true });
  }
  return tokens;
}

function addSentence(state, input, tokens) {
  if (state.sentences.some((s) => s.sentence_id === input.sentence_id)) throw new TypeError(`sentence_id already exists: ${input.sentence_id}`);
  const sentence = { ...input, tokens: clone(tokens), status: 'observed', attempts: 0, analysis: null, proof: null, rejection_reasons: [] };
  state.sentences.push(sentence);
  for (const token of tokens) state.observed_forms.push({ ...input, ...token });
  return sentence;
}

function graphTerms(state, scope, nowMs) {
  const result = new Set(state.anchors.filter((x) => trustedAnchors.has(x) && x.scope === scope).map((x) => x.term_id));
  for (const edge of trustedEdges(state, scope)) {
    if (edge.valid_from_ms > nowMs || (edge.valid_until_ms !== null && edge.valid_until_ms < nowMs)) continue;
    result.add(edge.subject_term_id); result.add(edge.object_term_id);
  }
  return result;
}

function registerSelfAnchor(state, input, bindings) {
  for (const binding of bindings) if (binding.surface === '我' && binding.canonical_term === '我'
    && !state.anchors.some((x) => x.scope === input.scope && x.term_id === binding.term_id)) {
    const anchor = { scope: input.scope, term_id: binding.term_id, source_ref: 'language-prior:我', status: 'anchor' };
    state.anchors.push(anchor);
    trustedAnchors.add(anchor);
  }
}

const issue = (code, message, repairable = true) => ({ code, message, repairable });

function validateAnalysis(a, input, tokens, approvedEdges, transitiveTypes, externalTerms = []) {
  const issues = [];
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { issues: [issue('analysis_type', 'analysis must be an object')], bindings: [], propositions: [], proof: null };
  if (!Array.isArray(a.token_bindings)) issues.push(issue('token_bindings_type', 'token_bindings must be an array'));
  if (!Array.isArray(a.propositions)) issues.push(issue('propositions_type', 'propositions must be an array'));
  if (issues.length) return { issues, bindings: [], propositions: [], proof: null };

  const expected = new Map(tokens.map((t) => [t.span_id, t]));
  const seen = new Set();
  const bindings = [];
  if (a.token_bindings.length !== tokens.length) issues.push(issue('token_coverage_count', 'every non-whitespace span needs exactly one binding'));
  for (const b of a.token_bindings) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) { issues.push(issue('token_binding_type', 'token binding must be an object')); continue; }
    const token = expected.get(b.span_id);
    if (!token || seen.has(b.span_id)) { issues.push(issue('token_span', 'token binding has a foreign or repeated span ID')); continue; }
    if (b.surface !== token.surface) issues.push(issue('token_surface', `surface differs from observed span ${b.span_id}`));
    if (!nonEmpty(b.term_id) || !nonEmpty(b.canonical_term)) { issues.push(issue('token_term', `span ${b.span_id} needs term_id and canonical_term`)); continue; }
    if (token.surface === '我' && b.canonical_term !== '我') issues.push(issue('language_prior', 'the sole language prior 我 must keep its exact canonical form', false));
    seen.add(b.span_id);
    bindings.push({ span_id: b.span_id, surface: token.surface, term_id: b.term_id, canonical_term: b.canonical_term });
  }
  if (seen.size !== tokens.length) issues.push(issue('token_coverage', 'token bindings do not cover every observed span'));

  const terms = new Set([...bindings.map((b) => b.term_id), ...externalTerms]);
  const spanIds = new Set(tokens.map((t) => t.span_id));
  const propositions = [];
  const ids = new Set();
  for (const p of a.propositions) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) { issues.push(issue('proposition_type', 'each proposition must be an object')); continue; }
    if (!nonEmpty(p.proposition_id) || ids.has(p.proposition_id)) issues.push(issue('proposition_id', 'proposition IDs must be unique non-empty strings'));
    ids.add(p.proposition_id);
    if (!terms.has(p.subject_term_id) || !terms.has(p.object_term_id)) issues.push(issue('proposition_terms', `proposition ${p.proposition_id ?? '?'} endpoints must be sentence terms or current frontier`));
    if (!NATIVE_OPERATOR_IDS.includes(p.operator)) issues.push(issue('operator', `proposition ${p.proposition_id ?? '?'} uses an unregistered operator`));
    if (!DIRECTIONS.has(p.direction)) issues.push(issue('direction', 'direction must be forward or reverse'));
    if (!POLARITIES.has(p.polarity)) issues.push(issue('polarity', 'polarity must be positive, negative, or conditional'));
    if (!Array.isArray(p.conditions) || p.conditions.some((x) => typeof x !== 'string')) issues.push(issue('conditions', 'conditions must be strings'));
    if (!finite(p.valid_from_ms) || p.valid_from_ms < 0 || !(p.valid_until_ms === null || (finite(p.valid_until_ms) && p.valid_until_ms >= p.valid_from_ms))) issues.push(issue('valid_time', 'validity interval is malformed'));
    if (p.scope !== input.scope) issues.push(issue('scope', 'proposition scope differs from the input scope', false));
    if (!Array.isArray(p.evidence_refs) || p.evidence_refs.length === 0 || p.evidence_refs.some((ref) => !spanIds.has(ref))) issues.push(issue('evidence', 'proposition must cite exact spans from this sentence', false));
    if (p.operator === 'relate' && !nonEmpty(p.relation_type)) issues.push(issue('relation_type', 'relate needs a relation_type'));
    if (p.operator !== 'relate' && p.relation_type != null && !nonEmpty(p.relation_type)) issues.push(issue('relation_type', 'relation_type must be null or non-empty'));
    propositions.push({
      proposition_id: p.proposition_id, subject_term_id: p.subject_term_id, object_term_id: p.object_term_id,
      operator: p.operator, relation_type: p.relation_type ?? null, direction: p.direction, polarity: p.polarity,
      conditions: Array.isArray(p.conditions) ? [...p.conditions] : [], valid_from_ms: p.valid_from_ms,
      valid_until_ms: p.valid_until_ms, scope: p.scope, evidence_refs: Array.isArray(p.evidence_refs) ? [...p.evidence_refs] : [],
    });
  }
  if (ids.size !== a.propositions.length) issues.push(issue('proposition_coverage', 'invalid propositions were omitted'));

  let proof = null;
  if (a.syllogism != null) {
    const s = a.syllogism;
    if (!s || typeof s !== 'object' || Array.isArray(s) || !nonEmpty(s.major_edge_id) || !nonEmpty(s.minor_edge_id) || !nonEmpty(s.middle_term_id) || s.scope !== input.scope) {
      issues.push(issue('syllogism_shape', 'syllogism requires premise IDs, middle term ID, and exact scope'));
    } else {
      proof = replaySyllogism({ ...s, transitive_relation_types: transitiveTypes, edges: approvedEdges });
      if (proof.status !== 'verified') issues.push(issue('syllogism_unresolved', `syllogism proof is unresolved: ${proof.reason}`, false));
    }
  }
  if (proof?.status === 'verified' && !propositions.filter((p) => p.operator === 'relate').some((p) => matchesSyllogismConclusion(p, proof))) {
    issues.push(issue('syllogism_conclusion', 'verified syllogism does not support any emitted relation claim', false));
  }
  return { issues, bindings, propositions, proof };
}

function endpoints(edge) {
  return edge.direction === 'reverse' ? [edge.object_term_id, edge.subject_term_id] : [edge.subject_term_id, edge.object_term_id];
}

function matchesSyllogismConclusion(proposition, proof) {
  if (proposition.operator !== 'relate' || proposition.polarity !== 'positive' || proposition.relation_type !== proof.conclusion?.kind) return false;
  const [from, to] = endpoints(proposition);
  const claimEnd = proposition.valid_until_ms === null ? Infinity : proposition.valid_until_ms;
  const proofEnd = proof.valid_until_ms === null ? Infinity : proof.valid_until_ms;
  if (proposition.valid_from_ms < proof.valid_from_ms || claimEnd > proofEnd) return false;
  if (JSON.stringify(proposition.conditions ?? []) !== JSON.stringify(proof.conditions ?? [])) return false;
  return same(from, proof.conclusion.a) && same(to, proof.conclusion.b);
}

export function replaySyllogism({ major_edge_id, minor_edge_id, middle_term_id, scope, transitive_relation_types = [], edges = [] } = {}) {
  const unresolved = (reason) => ({ status: 'unresolved', reason, conclusion: null, evidence_refs: [] });
  if (!nonEmpty(major_edge_id) || !nonEmpty(minor_edge_id) || !nonEmpty(middle_term_id) || !nonEmpty(scope) || !Array.isArray(edges) || !Array.isArray(transitive_relation_types)) return unresolved('invalid_input');
  const major = edges.find((e) => e.edge_id === major_edge_id);
  const minor = edges.find((e) => e.edge_id === minor_edge_id);
  if (!major || !minor) return unresolved('premise_missing');
  if (major.operator !== 'relate' || minor.operator !== 'relate') return unresolved('premise_operator_mismatch');
  if (major.scope !== scope || minor.scope !== scope) return unresolved('scope_mismatch');
  if (major.polarity !== 'positive' || minor.polarity !== 'positive') return unresolved('premise_not_positive');
  if (major.relation_type !== minor.relation_type || !transitive_relation_types.includes(major.relation_type)) return unresolved('relation_not_registered_transitive');
  if (major.direction !== minor.direction || !DIRECTIONS.has(major.direction)) return unresolved('direction_mismatch');
  if (JSON.stringify(major.conditions ?? []) !== JSON.stringify(minor.conditions ?? [])) return unresolved('condition_mismatch');
  const [from, middleA] = endpoints(major);
  const [middleB, to] = endpoints(minor);
  if (!same({ id: middleA }, { id: middle_term_id }, 'id') || !same({ id: middleB }, { id: middle_term_id }, 'id')) return unresolved('middle_term_mismatch');
  if (!finite(major.valid_from_ms) || !finite(minor.valid_from_ms)) return unresolved('premise_time_missing');
  const start = Math.max(major.valid_from_ms, minor.valid_from_ms);
  const end = Math.min(major.valid_until_ms == null ? Infinity : major.valid_until_ms, minor.valid_until_ms == null ? Infinity : minor.valid_until_ms);
  if (start > end) return unresolved('valid_time_disjoint');
  const evidence_refs = [...new Set([...(major.evidence_refs ?? []), ...(minor.evidence_refs ?? [])])];
  if (evidence_refs.length < 2 || evidence_refs.some((x) => !nonEmpty(x))) return unresolved('premise_evidence_missing');
  return { status: 'verified', premises: [major.edge_id, minor.edge_id], middle_term_id, scope, valid_from_ms: start, valid_until_ms: Number.isFinite(end) ? end : null, conditions: [...(major.conditions ?? [])], conclusion: relate(from, to, major.relation_type, 1), evidence_refs };
}

function candidateFor(input, p, bindings, deferredId = null, proof = null) {
  const bindingTerms = new Set(bindings.map((b) => b.term_id));
  const derivation = proof?.status === 'verified' && matchesSyllogismConclusion(p, proof) ? {
    status: 'verified', premise_edge_ids: [...proof.premises], middle_term_id: proof.middle_term_id,
    scope: proof.scope, valid_from_ms: proof.valid_from_ms, valid_until_ms: proof.valid_until_ms,
    conclusion: clone(proof.conclusion), evidence_refs: [...proof.evidence_refs],
  } : null;
  return {
    candidate_id: `relation:${input.sentence_id}:${p.proposition_id}`,
    sentence_id: input.sentence_id, proposition_id: p.proposition_id, operator: p.operator,
    subject_term_id: p.subject_term_id, object_term_id: p.object_term_id, relation_type: p.relation_type,
    direction: p.direction, polarity: p.polarity, conditions: [...p.conditions], scope: p.scope,
    valid_from_ms: p.valid_from_ms, valid_until_ms: p.valid_until_ms, source_ref: input.source_ref,
    evidence_refs: [...p.evidence_refs], derivation,
    input_term_ids: [p.subject_term_id, p.object_term_id].filter((term) => bindingTerms.has(term)),
    deferred_id: deferredId, eligible_for_approval: deferredId === null,
    status: 'pending_approval', reviewed_by: null, review_ref: null, approval_receipt_id: null, approved_at_ms: null,
  };
}

function createDeferred(state, input, candidate) {
  const request = {
    deferred_id: `defer:${candidate.candidate_id}`, source_sentence_id: input.sentence_id, scope: input.scope,
    source_ref: input.source_ref, path_candidate_ids: [candidate.candidate_id], frontier_term_id: candidate.object_term_id,
    visited_term_ids: [...new Set([candidate.subject_term_id, candidate.object_term_id])], hop_count: 1,
    anchor_term_id: null, status: 'deferred', last_reason: null, updated_at_ms: input.at_ms,
  };
  trustedCandidates.add(candidate);
  trustedDeferredRequests.add(request);
  candidate.deferred_id = request.deferred_id;
  candidate.eligible_for_approval = false;
  state.deferred_requests.push(request);
  return request;
}

async function processSentence(previous, rawInput, teacher, { externalTerms = [], deferredId = null } = {}) {
  assertTrustedState(previous);
  if (typeof teacher !== 'function') throw new TypeError('teacher must be an injected function');
  const input = normalizeInput(rawInput);
  const state = cloneTeachingState(previous);
  const tokens = observe(input.text, input.sentence_id);
  const sentence = addSentence(state, input, tokens);
  if (!tokens.length) {
    sentence.status = 'rejected'; sentence.rejection_reasons = ['no non-whitespace spans'];
    return { state: sealTeachingState(state), receipt: { status: 'rejected', reasons: sentence.rejection_reasons }, candidate_ids: [] };
  }
  let feedback = [];
  let result = null;
  let attempts = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    attempts += 1;
    let output;
    try {
      output = await teacher({
        mode: deferredId ? 'defer_one_hop' : 'analyze_sentence', sentence: input.text, sentence_id: input.sentence_id,
        scope: input.scope, source_ref: input.source_ref, at_ms: input.at_ms, tokens: clone(tokens),
        current_frontier_term_id: externalTerms[0] ?? null,
        known_approved_edges: clone(trustedEdges(state, input.scope)),
        attempt, repair_feedback: clone(feedback),
      });
    } catch (error) {
      sentence.attempts = attempts; sentence.status = 'rejected';
      sentence.rejection_reasons = [`teacher_error: ${error instanceof Error ? error.message : String(error)}`];
      return { state: sealTeachingState(state), receipt: { status: 'rejected', reasons: sentence.rejection_reasons }, candidate_ids: [] };
    }
    const analysis = output?.analysis ?? output;
    result = validateAnalysis(analysis, input, tokens, trustedEdges(state), state.transitive_relation_types, externalTerms);
    if (!result.issues.length) {
      sentence.analysis = { token_bindings: clone(result.bindings), propositions: clone(result.propositions), syllogism: analysis.syllogism ?? null };
      sentence.proof = clone(result.proof);
      break;
    }
    feedback = result.issues.map(({ code, message }) => ({ code, message }));
    if (!result.issues.every((x) => x.repairable) || attempt === 1) break;
  }
  sentence.attempts = attempts;
  if (!result || result.issues.length) {
    sentence.status = 'rejected'; sentence.rejection_reasons = (result?.issues ?? []).map((x) => `${x.code}: ${x.message}`);
    return { state: sealTeachingState(state), receipt: { status: 'rejected', reasons: sentence.rejection_reasons }, candidate_ids: [] };
  }
  registerSelfAnchor(state, input, sentence.analysis.token_bindings);
  sentence.status = 'analyzed';
  const propositions = sentence.analysis.propositions;
  const created = [];
  for (const p of propositions) {
    const candidate = candidateFor(input, p, sentence.analysis.token_bindings, deferredId, sentence.proof);
    if (state.candidates.some((x) => x.candidate_id === candidate.candidate_id)) {
      sentence.status = 'rejected'; sentence.rejection_reasons.push(`duplicate candidate ID: ${candidate.candidate_id}`); continue;
    }
    state.candidates.push(candidate);
    trustedCandidates.add(candidate);
    created.push(candidate);
  }
  if (deferredId === null) {
    const known = graphTerms(state, input.scope, input.at_ms);
    for (const candidate of created) if (known.has(candidate.subject_term_id) || known.has(candidate.object_term_id)) candidate.eligible_for_approval = true;
    else createDeferred(state, input, candidate);
  }
  return {
    state: sealTeachingState(state),
    receipt: {
      status: sentence.status === 'rejected' ? 'rejected' : 'candidate', sentence_id: input.sentence_id,
      attempts, proposition_count: sentence.analysis.propositions.length, relation_candidate_count: created.length,
      proof: clone(sentence.proof), reasons: [...sentence.rejection_reasons],
    },
    candidate_ids: created.map((x) => x.candidate_id),
  };
}

export async function teachSentence(state, input, teacher) {
  return processSentence(state, input, teacher);
}

export async function advanceDeferred(previous, deferredId, rawInput, teacher) {
  assertTrustedState(previous);
  const state = cloneTeachingState(previous);
  const request = state.deferred_requests.find((x) => x.deferred_id === deferredId);
  if (!request) throw new TypeError(`unknown deferred request: ${deferredId}`);
  if (!trustedDeferredRequests.has(request)) throw new TypeError('deferred request is not trusted by the host import/runtime path');
  if (request.status !== 'deferred') throw new TypeError(`deferred request is not active: ${request.status}`);
  if (request.hop_count >= MAX_DEFER_HOPS) {
    request.status = 'paused_hop_limit'; request.last_reason = 'maximum 16 relation hops reached';
    return { state: sealTeachingState(state), receipt: { status: request.status, deferred_id: deferredId }, candidate_ids: [] };
  }
  const input = normalizeInput(rawInput);
  if (input.scope !== request.scope) throw new TypeError('defer continuation must remain in the original scope');
  if (input.at_ms < request.updated_at_ms) throw new RangeError('defer continuation timestamp precedes the prior update');
  const result = await processSentence(state, input, teacher, { externalTerms: [request.frontier_term_id], deferredId });
  const next = cloneTeachingState(result.state);
  const active = next.deferred_requests.find((x) => x.deferred_id === deferredId);
  const sentence = next.sentences.find((x) => x.sentence_id === input.sentence_id);
  if (result.receipt.status !== 'candidate' || result.candidate_ids.length !== 1) {
    const rejectedIds = new Set(result.candidate_ids);
    next.candidates = next.candidates.filter((candidate) => !rejectedIds.has(candidate.candidate_id));
    active.status = 'paused_rejected'; active.last_reason = result.receipt.reasons.join('; ') || 'exactly one relation hop is required';
    if (sentence) sentence.status = 'deferred_rejected';
    return { state: sealTeachingState(next), receipt: { ...result.receipt, status: active.status, deferred_id: deferredId }, candidate_ids: [] };
  }
  const candidateId = result.candidate_ids[0];
  const candidate = next.candidates.find((x) => x.candidate_id === candidateId);
  const subject = candidate.subject_term_id === active.frontier_term_id;
  const object = candidate.object_term_id === active.frontier_term_id;
  if (subject === object) {
    next.candidates = next.candidates.filter((x) => x.candidate_id !== candidateId);
    active.status = 'paused_rejected'; active.last_reason = 'hop must touch current frontier exactly once'; sentence.status = 'deferred_rejected';
    return { state: sealTeachingState(next), receipt: { status: active.status, deferred_id: deferredId, reasons: [active.last_reason] }, candidate_ids: [] };
  }
  const target = subject ? candidate.object_term_id : candidate.subject_term_id;
  const known = graphTerms(next, request.scope, input.at_ms);
  if (active.visited_term_ids.includes(target) && !known.has(target)) {
    next.candidates = next.candidates.filter((x) => x.candidate_id !== candidateId);
    active.status = 'paused_cycle'; active.last_reason = `cycle returned to ${target}`; sentence.status = 'deferred_cycle';
    return { state: sealTeachingState(next), receipt: { status: active.status, deferred_id: deferredId, reasons: [active.last_reason] }, candidate_ids: [] };
  }
  active.path_candidate_ids.push(candidateId);
  active.hop_count += 1;
  active.frontier_term_id = target;
  active.visited_term_ids = [...new Set([...active.visited_term_ids, target])];
  active.updated_at_ms = input.at_ms;
  candidate.deferred_id = deferredId;
  candidate.eligible_for_approval = false;
  if (known.has(target)) {
    active.anchor_term_id = target; active.status = 'ready_for_approval';
    for (const id of active.path_candidate_ids) {
      const item = next.candidates.find((x) => x.candidate_id === id);
      if (item) item.eligible_for_approval = true;
    }
  } else if (active.hop_count >= MAX_DEFER_HOPS) {
    active.status = 'paused_hop_limit'; active.last_reason = 'maximum 16 hops reached without an approved cognition anchor';
  } else active.status = 'deferred';
  return { state: sealTeachingState(next), receipt: { ...result.receipt, status: active.status, deferred_id: deferredId, hop_count: active.hop_count, frontier_term_id: active.frontier_term_id }, candidate_ids: [candidateId] };
}

function requireApprovalReceipt(state, action, candidate, review, verifier) {
  if (!nonEmpty(review.approval_receipt_id)) throw new TypeError('approval_receipt_id is required');
  const used = [...state.approved_edges, ...state.answer_examples].some((record) => record.approval_receipt_id === review.approval_receipt_id);
  if (used) throw new TypeError('approval receipt has already been consumed');
  if (typeof verifier !== 'function') throw new TypeError('a trusted host approval receipt verifier is required');
  let request;
  let accepted = false;
  try {
    request = freezeDeep({ action, candidate: clone(candidate), review: clone(review) });
    accepted = verifier(request) === true;
  } catch (error) {
    throw new TypeError(`approval receipt verifier failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!accepted) throw new TypeError('approval receipt rejected by trusted host verifier');
  return request.review;
}

function finishDeferredIfApproved(state, candidate) {
  if (!candidate.deferred_id) return;
  const request = state.deferred_requests.find((x) => x.deferred_id === candidate.deferred_id);
  if (!request || request.status !== 'ready_for_approval') return;
  if (request.anchor_term_id !== null && request.path_candidate_ids.every((id) => state.candidates.find((x) => x.candidate_id === id)?.status === 'approved')) {
    request.status = 'connected'; request.last_reason = null;
    const path = request.path_candidate_ids.map((id) => state.candidates.find((x) => x.candidate_id === id)).filter(Boolean);
    const visited = request.visited_term_ids;
    const endpoints = new Set([visited[0], visited.at(-1)]);
    const inputTerms = new Set(path.flatMap((item) => item.input_term_ids));
    for (const term of endpoints) {
      if (term && inputTerms.has(term) && !state.attention_terms.includes(term)) state.attention_terms.push(term);
    }
  }
}

export function approveRelationCandidate(previous, candidateId, review, { verifyApprovalReceipt } = {}) {
  assertTrustedState(previous);
  if (!review || typeof review !== 'object' || Array.isArray(review)) throw new TypeError('independent review receipt is required');
  const state = cloneTeachingState(previous);
  const candidate = state.candidates.find((x) => x.candidate_id === candidateId);
  if (!candidate) throw new TypeError(`unknown relation candidate: ${candidateId}`);
  if (!trustedCandidates.has(candidate)) throw new TypeError('relation candidate was not produced by the trusted teaching or host import path');
  if (candidate.status === 'approved') throw new TypeError('candidate was already approved');
  if (candidate.status !== 'pending_approval' || !candidate.eligible_for_approval) throw new TypeError('candidate is not eligible until its path reaches an approved cognition anchor');
  if (!nonEmpty(review.reviewed_by) || !nonEmpty(review.review_ref)) throw new TypeError('reviewer identity and review_ref are required');
  if (review.reviewed_by === candidate.source_ref || review.review_ref === candidate.source_ref) throw new TypeError('approval must be independent from the candidate source/teacher');
  time(review.approved_at_ms, 'review.approved_at_ms');
  const sourceSentence = state.sentences.find((sentence) => sentence.sentence_id === candidate.sentence_id);
  if (!sourceSentence) throw new TypeError('candidate source sentence is missing');
  if (review.approved_at_ms < sourceSentence.at_ms) throw new RangeError('approval predates the candidate source sentence');
  if (review.approved_at_ms < candidate.valid_from_ms) throw new RangeError('approval precedes candidate validity');
  if (candidate.valid_until_ms !== null && review.approved_at_ms > candidate.valid_until_ms) throw new RangeError('candidate validity expired before approval');
  if (review.scope !== candidate.scope) throw new TypeError('review scope must exactly match candidate scope');
  const edgeId = `approved:${candidate.candidate_id}`;
  if (state.approved_edges.some((x) => x.edge_id === edgeId)) throw new TypeError('approved edge already exists');
  const verifiedReview = requireApprovalReceipt(state, 'relation_candidate', candidate, review, verifyApprovalReceipt);
  const edge = {
    edge_id: edgeId, operator: candidate.operator,
    subject_term_id: candidate.subject_term_id,
    object_term_id: candidate.object_term_id, relation_type: candidate.relation_type, direction: candidate.direction,
    polarity: candidate.polarity, conditions: [...candidate.conditions], scope: candidate.scope,
    valid_from_ms: candidate.valid_from_ms, valid_until_ms: candidate.valid_until_ms,
    source_ref: candidate.source_ref, evidence_refs: [...candidate.evidence_refs],
    derivation: candidate.derivation ? clone(candidate.derivation) : null,
    reviewed_by: verifiedReview.reviewed_by, review_ref: verifiedReview.review_ref,
    approval_receipt_id: verifiedReview.approval_receipt_id, approved_at_ms: verifiedReview.approved_at_ms,
  };
  state.approved_edges.push(edge);
  trustedApprovedEdges.add(edge);
  candidate.status = 'approved'; candidate.reviewed_by = verifiedReview.reviewed_by;
  candidate.review_ref = verifiedReview.review_ref;
  candidate.approval_receipt_id = verifiedReview.approval_receipt_id;
  candidate.approved_at_ms = verifiedReview.approved_at_ms;
  if (!candidate.deferred_id) {
    for (const term of candidate.input_term_ids) {
      if ((term === candidate.subject_term_id || term === candidate.object_term_id) && !state.attention_terms.includes(term)) state.attention_terms.push(term);
    }
  }
  finishDeferredIfApproved(state, candidate);
  return {
    state: sealTeachingState(state),
    receipt: {
      status: 'approved', candidate_id: candidate.candidate_id, edge_id: edge.edge_id,
      reviewed_by: verifiedReview.reviewed_by, review_ref: verifiedReview.review_ref,
      approval_receipt_id: verifiedReview.approval_receipt_id,
      approved_at_ms: verifiedReview.approved_at_ms, scope: candidate.scope,
    },
  };
}

export function addAnswerExampleCandidate(previous, sample) {
  assertTrustedState(previous);
  if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw new TypeError('answer example input must be an object');
  const { example_id, question, answer, scope, source_ref, evidence_refs, created_at_ms } = sample;
  if (!nonEmpty(example_id) || !nonEmpty(question) || !nonEmpty(answer) || !nonEmpty(scope) || !nonEmpty(source_ref)) {
    throw new TypeError('example_id, question, answer, scope, and source_ref are required');
  }
  if (!Array.isArray(evidence_refs) || evidence_refs.length === 0 || evidence_refs.some((ref) => !nonEmpty(ref))) {
    throw new TypeError('answer example needs one or more evidence references');
  }
  time(created_at_ms, 'answer_example.created_at_ms');
  const state = cloneTeachingState(previous);
  const candidateId = `answer-example:${example_id}`;
  if (state.answer_example_candidates.some((x) => x.candidate_id === candidateId || x.example_id === example_id)
    || state.answer_examples.some((x) => x.candidate_id === candidateId || x.example_id === example_id)) {
    throw new TypeError(`answer example already exists: ${example_id}`);
  }
  const candidate = {
    candidate_id: candidateId, example_id, question, answer, scope, source_ref,
    evidence_refs: [...evidence_refs], created_at_ms, status: 'pending_approval',
    reviewed_by: null, review_ref: null, approval_receipt_id: null, approved_at_ms: null,
  };
  state.answer_example_candidates.push(candidate);
  trustedAnswerCandidates.add(candidate);
  return {
    state: sealTeachingState(state),
    receipt: { status: 'candidate', candidate_id: candidateId, example_id },
  };
}

export function approveAnswerExample(previous, candidateId, review, { verifyApprovalReceipt } = {}) {
  assertTrustedState(previous);
  if (!review || typeof review !== 'object' || Array.isArray(review)) throw new TypeError('independent answer-example review receipt is required');
  const state = cloneTeachingState(previous);
  const candidate = state.answer_example_candidates.find((x) => x.candidate_id === candidateId);
  if (!candidate) throw new TypeError(`unknown answer example candidate: ${candidateId}`);
  if (!trustedAnswerCandidates.has(candidate)) throw new TypeError('answer example candidate was not produced by the trusted host runtime/import path');
  if (candidate.status === 'approved') throw new TypeError('answer example candidate was already approved');
  if (candidate.status !== 'pending_approval') throw new TypeError('answer example candidate is not pending approval');
  if (!nonEmpty(review.reviewed_by) || !nonEmpty(review.review_ref)) throw new TypeError('reviewer identity and review_ref are required');
  if (review.reviewed_by === candidate.source_ref || review.review_ref === candidate.source_ref) throw new TypeError('answer example approval must be independent from its source');
  time(review.approved_at_ms, 'review.approved_at_ms');
  if (review.approved_at_ms < candidate.created_at_ms) throw new RangeError('approval precedes answer example creation');
  if (review.scope !== candidate.scope) throw new TypeError('review scope must exactly match answer example scope');
  if (state.answer_examples.some((x) => x.example_id === candidate.example_id)) throw new TypeError('answer example already exists in corpus');
  const verifiedReview = requireApprovalReceipt(state, 'answer_example', candidate, review, verifyApprovalReceipt);
  const example = {
    candidate_id: candidate.candidate_id, example_id: candidate.example_id,
    question: candidate.question, answer: candidate.answer, scope: candidate.scope,
    source_ref: candidate.source_ref, evidence_refs: [...candidate.evidence_refs],
    created_at_ms: candidate.created_at_ms, status: 'approved',
    reviewed_by: verifiedReview.reviewed_by, review_ref: verifiedReview.review_ref,
    approval_receipt_id: verifiedReview.approval_receipt_id, approved_at_ms: verifiedReview.approved_at_ms,
  };
  state.answer_examples.push(example);
  trustedAnswerExamples.add(example);
  candidate.status = 'approved'; candidate.reviewed_by = verifiedReview.reviewed_by;
  candidate.review_ref = verifiedReview.review_ref; candidate.approval_receipt_id = verifiedReview.approval_receipt_id;
  candidate.approved_at_ms = verifiedReview.approved_at_ms;
  return {
    state: sealTeachingState(state),
    receipt: { status: 'approved', candidate_id: candidate.candidate_id, example_id: example.example_id, reviewed_by: verifiedReview.reviewed_by, review_ref: verifiedReview.review_ref, approval_receipt_id: verifiedReview.approval_receipt_id, approved_at_ms: verifiedReview.approved_at_ms, scope: candidate.scope },
  };
}

export function exportTeachingState(state) {
  assertTrustedState(state);
  return JSON.stringify(state);
}

function verifyImportedRecords(records, state, { label, verifier, validate, trust }) {
  if (records.length && typeof verifier !== 'function') throw new TypeError(`a trusted host verifier is required to import ${label}`);
  for (const record of records) {
    if (!validate(record)) throw new TypeError(`invalid imported ${label} record`);
    let verified = false;
    try { verified = verifier(record, state) === true; }
    catch (error) { throw new TypeError(`${label} verifier failed: ${error instanceof Error ? error.message : String(error)}`); }
    if (!verified) throw new TypeError(`${label} rejected by trusted verifier`);
    trust.add(record);
  }
}

export function importTeachingState(serialized, {
  verifyTransitiveRegistry, verifyApprovedEdge, verifyAnchor, verifyRelationCandidate, verifyDeferredRequest,
  verifyAnswerExampleCandidate, verifyAnswerExample,
} = {}) {
  if (typeof serialized !== 'string') throw new TypeError('serialized teaching state must be JSON text');
  let state;
  try { state = JSON.parse(serialized); }
  catch (error) { throw new SyntaxError(`invalid teaching state JSON: ${error.message}`); }
  validateState(state);
  if (state.transitive_relation_types.length) {
    if (typeof verifyTransitiveRegistry !== 'function') throw new TypeError('a trusted host verifier is required to import the transitive relation registry');
    let verified = false;
    try { verified = verifyTransitiveRegistry(Object.freeze([...state.transitive_relation_types])) === true; }
    catch (error) { throw new TypeError(`transitive relation registry verifier failed: ${error instanceof Error ? error.message : String(error)}`); }
    if (!verified) throw new TypeError('transitive relation registry rejected by trusted verifier');
  }
  freezeDeep(state);
  verifyImportedRecords(state.approved_edges, state, { label: 'approved edge', verifier: verifyApprovedEdge, validate: validImportedApprovedEdge, trust: trustedApprovedEdges });
  verifyImportedRecords(state.anchors, state, { label: 'anchor', verifier: verifyAnchor, validate: validImportedAnchor, trust: trustedAnchors });
  verifyImportedRecords(state.candidates, state, { label: 'relation candidate', verifier: verifyRelationCandidate, validate: validImportedCandidate, trust: trustedCandidates });
  verifyImportedRecords(state.deferred_requests, state, { label: 'deferred request', verifier: verifyDeferredRequest, validate: validImportedDeferredRequest, trust: trustedDeferredRequests });
  verifyImportedRecords(state.answer_example_candidates, state, { label: 'answer example candidate', verifier: verifyAnswerExampleCandidate, validate: validImportedAnswerExampleCandidate, trust: trustedAnswerCandidates });
  verifyImportedRecords(state.answer_examples, state, { label: 'approved answer example', verifier: verifyAnswerExample, validate: validImportedAnswerExample, trust: trustedAnswerExamples });
  markTrustedTransitivePolicy(state);
  return sealTeachingState(cloneTeachingState(state));
}

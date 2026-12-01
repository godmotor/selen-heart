import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  createTeachingState,
  teachSentence,
  advanceDeferred,
  approveRelationCandidate as rawApproveRelationCandidate,
  addAnswerExampleCandidate,
  approveAnswerExample,
  exportTeachingState,
  importTeachingState,
  replaySyllogism,
} from './teaching.mjs';
import { NATIVE_OPERATOR_IDS } from './operators.mjs';

const input = (overrides = {}) => ({
  sentence_id: 's1',
  text: '我喜欢茶。',
  scope: 'private:user-1',
  source_ref: 'user:turn-1',
  at_ms: 1_000,
  ...overrides,
});

function analysisFor(request, {
  operator = 'relate',
  relation_type = 'likes',
  subject_term_id = 'term:i',
  object_term_id = 'term:tea',
  direction = 'forward',
  polarity = 'positive',
  conditions = [],
  evidence_refs = request.tokens.map((token) => token.span_id),
  scope = request.scope,
  valid_from_ms = request.at_ms,
  valid_until_ms = null,
  syllogism = null,
} = {}) {
  return {
    token_bindings: request.tokens.map((token, index) => ({
      span_id: token.span_id,
      surface: token.surface,
      term_id: index === 0 ? subject_term_id : index === 1 ? object_term_id : `term:token-${index}`,
      canonical_term: token.surface,
    })),
    propositions: [{
      proposition_id: 'p1',
      subject_term_id,
      object_term_id,
      operator,
      relation_type,
      direction,
      polarity,
      conditions: [...conditions],
      valid_from_ms,
      valid_until_ms,
      scope,
      evidence_refs,
    }],
    syllogism,
  };
}

const teacherWith = (options = {}) => async (request) => analysisFor(request, options);
const mutableState = (state) => JSON.parse(JSON.stringify(state));
function approveInTest(state, candidateId, review) {
  const candidate = state.candidates.find((item) => item.candidate_id === candidateId);
  return rawApproveRelationCandidate(state, candidateId, {
    approval_receipt_id: `test-receipt:${review.review_ref}`,
    scope: candidate?.scope,
    ...review,
  }, { verifyApprovalReceipt: () => true });
}

function importWithTestApprovalLedger(state) {
  const fixture = {
    ...state,
    approved_edges: state.approved_edges.map((edge) => ({
      ...edge,
      operator: edge.operator ?? 'relate',
      reviewed_by: edge.reviewed_by ?? 'human:test',
      review_ref: edge.review_ref ?? `review:${edge.edge_id}`,
      approval_receipt_id: edge.approval_receipt_id ?? `receipt:${edge.edge_id}`,
      approved_at_ms: edge.approved_at_ms ?? edge.valid_from_ms,
    })),
  };
  return importTeachingState(JSON.stringify(fixture), {
    verifyTransitiveRegistry: () => true,
    verifyApprovedEdge: () => true,
    verifyAnchor: () => true,
    verifyRelationCandidate: () => true,
    verifyDeferredRequest: () => true,
    verifyAnswerExampleCandidate: () => true,
    verifyAnswerExample: () => true,
  });
}

function seedApprovedGraph(state, { scope = 'private:user-1' } = {}) {
  const copy = mutableState(state);
  copy.approved_edges.push({
    edge_id: 'approved:tea-drink',
    subject_term_id: 'term:tea',
    object_term_id: 'term:drink',
    relation_type: 'is_a',
    direction: 'forward',
    polarity: 'positive',
    conditions: [],
    scope,
    valid_from_ms: 0,
    valid_until_ms: null,
    source_ref: 'user:review-1',
    evidence_refs: ['doc:1'],
    reviewed_by: 'human:1',
    review_ref: 'review:1',
    approved_at_ms: 1,
  });
  return importWithTestApprovalLedger(copy);
}

test('cold start keeps attention vocabulary and answer examples empty', () => {
  const state = createTeachingState();
  assert.deepEqual(state.attention_terms, []);
  assert.deepEqual(state.answer_examples, []);
  assert.throws(() => state.attention_terms.push('term:forged'), TypeError);
  assert.throws(() => { state.answer_examples = [{}]; }, TypeError);
  assert.deepEqual(state.observed_forms, []);
  assert.deepEqual(state.approved_edges, []);
  assert.deepEqual(state.deferred_requests, []);
  assert.deepEqual(state.language_priors, ['我']);
});

test('sentence and every non-whitespace UTF-8 span survive teacher rejection', async () => {
  const result = await teachSentence(createTeachingState(), input({ text: '我，𠮷！' }), async () => ({}));
  assert.equal(result.state.sentences[0].text, '我，𠮷！');
  assert.equal(result.state.sentences[0].status, 'rejected');
  assert.deepEqual(result.state.observed_forms.map(({ surface }) => surface), ['我', '，', '𠮷', '！']);
  const bytes = Buffer.from('我，𠮷！', 'utf8');
  for (const token of result.state.observed_forms) {
    assert.equal(bytes.subarray(token.start_byte, token.end_byte).toString('utf8'), token.surface);
  }
  assert.equal(result.state.approved_edges.length, 0);
});

test('teacher receives at most one constrained regeneration for malformed structure', async () => {
  let calls = 0;
  const result = await teachSentence(createTeachingState(), input(), async (request) => {
    calls += 1;
    return calls === 1 ? {} : analysisFor(request);
  });
  assert.equal(calls, 2);
  assert.equal(result.receipt.status, 'candidate');
  assert.equal(result.state.sentences[0].attempts, 2);
});

test('a second structural failure is rejected without retrying again', async () => {
  let calls = 0;
  const result = await teachSentence(createTeachingState(), input(), async () => { calls += 1; return {}; });
  assert.equal(calls, 2);
  assert.equal(result.receipt.status, 'rejected');
  assert.equal(result.state.sentences[0].status, 'rejected');
  assert.equal(result.state.observed_forms.length > 0, true);
  assert.deepEqual(result.state.candidates, []);
});

test('only fixed native operators pass the hard structural gate', async () => {
  assert.equal(NATIVE_OPERATOR_IDS.length, 8);
  const result = await teachSentence(createTeachingState(), input(), teacherWith({ operator: 'causes' }));
  assert.equal(result.receipt.status, 'rejected');
  assert.match(result.receipt.reasons.join(' '), /operator/);
});

test('teacher output remains a candidate and cannot approve its own relation', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith());
  assert.equal(result.receipt.status, 'candidate');
  assert.equal(result.state.candidates.length, 1);
  assert.equal(result.state.approved_edges.length, 0);
  assert.deepEqual(result.state.attention_terms, []);
  assert.deepEqual(result.state.answer_examples, []);
});

test('UTF-8 token coverage includes whitespace-separated punctuation and supplementary characters', async () => {
  const result = await teachSentence(createTeachingState(), input({ text: '  元宇宙 → 区块链！  ' }), async (request) => analysisFor(request, {
    subject_term_id: 'term:metaverse', object_term_id: 'term:blockchain',
  }));
  assert.equal(result.receipt.status, 'candidate');
  const original = Buffer.from(result.state.sentences[0].text, 'utf8');
  let previousEnd = 0;
  for (const token of result.state.sentences[0].tokens) {
    assert.ok(token.start_byte >= previousEnd);
    assert.equal(original.subarray(token.start_byte, token.end_byte).toString('utf8'), token.surface);
    previousEnd = token.end_byte;
  }
  const nonWhitespace = [...result.state.sentences[0].text].filter((c) => !/\s/u.test(c)).join('');
  assert.equal(result.state.sentences[0].tokens.map((t) => t.surface).join(''), nonWhitespace);
});

test('candidate evidence must point to spans from this exact sentence', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith({ evidence_refs: ['span:other-sentence'] }));
  assert.equal(result.receipt.status, 'rejected');
  assert.match(result.receipt.reasons.join(' '), /evidence/);
});

test('a relation in the wrong scope cannot be learned as a candidate', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith({ scope: 'private:other-user' }));
  assert.equal(result.receipt.status, 'rejected');
  assert.match(result.receipt.reasons.join(' '), /scope/);
});

test('proposition polarity, direction, conditions, and validity are preserved', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith({
    direction: 'reverse', polarity: 'negative', valid_from_ms: 500,
  }));
  assert.equal(result.receipt.status, 'candidate');
  const proposition = result.state.sentences[0].analysis.propositions[0];
  assert.equal(proposition.direction, 'reverse');
  assert.equal(proposition.polarity, 'negative');
  assert.deepEqual(proposition.conditions, []);
  assert.equal(proposition.valid_from_ms, 500);
});

test('a valid transitive syllogism is independently replayed from approved edges', () => {
  const edges = [
    { edge_id: 'e1', operator: 'relate', subject_term_id: 'term:tea', object_term_id: 'term:drink', relation_type: 'is_a', direction: 'forward', polarity: 'positive', scope: 's', valid_from_ms: 0, valid_until_ms: 100, conditions: [], evidence_refs: ['d1'] },
    { edge_id: 'e2', operator: 'relate', subject_term_id: 'term:drink', object_term_id: 'term:liquid', relation_type: 'is_a', direction: 'forward', polarity: 'positive', scope: 's', valid_from_ms: 50, valid_until_ms: 150, conditions: [], evidence_refs: ['d2'] },
  ];
  const proof = replaySyllogism({
    major_edge_id: 'e1', minor_edge_id: 'e2', middle_term_id: 'term:drink',
    scope: 's', transitive_relation_types: ['is_a'], edges,
  });
  assert.equal(proof.status, 'verified');
  assert.deepEqual(proof.conclusion, { a: 'term:tea', b: 'term:liquid', kind: 'is_a', w: 1 });
  assert.deepEqual(proof.evidence_refs, ['d1', 'd2']);
});

test('a syllogism cannot join homonymous but distinct middle-term IDs', () => {
  const edges = [
    { edge_id: 'e1', operator: 'relate', subject_term_id: 'term:tea', object_term_id: 'term:drink-A', relation_type: 'is_a', direction: 'forward', polarity: 'positive', scope: 's', valid_from_ms: 0, valid_until_ms: null, conditions: [], evidence_refs: ['d1'] },
    { edge_id: 'e2', operator: 'relate', subject_term_id: 'term:drink-B', object_term_id: 'term:liquid', relation_type: 'is_a', direction: 'forward', polarity: 'positive', scope: 's', valid_from_ms: 0, valid_until_ms: null, conditions: [], evidence_refs: ['d2'] },
  ];
  const proof = replaySyllogism({ major_edge_id: 'e1', minor_edge_id: 'e2', middle_term_id: 'term:drink-A', scope: 's', transitive_relation_types: ['is_a'], edges });
  assert.equal(proof.status, 'unresolved');
});

test('non-relate operator edges cannot be used as transitive syllogism premises', () => {
  const edges = [
    { edge_id: 'e1', operator: 'same', subject_term_id: 'a', object_term_id: 'b', relation_type: 'is_a', direction: 'forward', polarity: 'positive', scope: 's', valid_from_ms: 0, valid_until_ms: null, conditions: [], evidence_refs: ['d1'] },
    { edge_id: 'e2', operator: 'same', subject_term_id: 'b', object_term_id: 'c', relation_type: 'is_a', direction: 'forward', polarity: 'positive', scope: 's', valid_from_ms: 0, valid_until_ms: null, conditions: [], evidence_refs: ['d2'] },
  ];
  assert.equal(replaySyllogism({
    major_edge_id: 'e1', minor_edge_id: 'e2', middle_term_id: 'b',
    scope: 's', transitive_relation_types: ['is_a'], edges,
  }).status, 'unresolved');
});

test('non-transitive relation types cannot produce a derived conclusion', () => {
  const edges = [
    { edge_id: 'e1', operator: 'relate', subject_term_id: 'a', object_term_id: 'b', relation_type: 'near', direction: 'forward', polarity: 'positive', scope: 's', valid_from_ms: 0, valid_until_ms: null, conditions: [], evidence_refs: ['d1'] },
    { edge_id: 'e2', operator: 'relate', subject_term_id: 'b', object_term_id: 'c', relation_type: 'near', direction: 'forward', polarity: 'positive', scope: 's', valid_from_ms: 0, valid_until_ms: null, conditions: [], evidence_refs: ['d2'] },
  ];
  assert.equal(replaySyllogism({ major_edge_id: 'e1', minor_edge_id: 'e2', middle_term_id: 'b', scope: 's', transitive_relation_types: [], edges }).status, 'unresolved');
});

test('different scope or disjoint valid time prevents syllogism composition', () => {
  const base = { operator: 'relate', relation_type: 'is_a', direction: 'forward', polarity: 'positive', valid_until_ms: 10, conditions: [], evidence_refs: ['doc'] };
  const edges = [
    { ...base, edge_id: 'e1', subject_term_id: 'a', object_term_id: 'b', scope: 's1', valid_from_ms: 0 },
    { ...base, edge_id: 'e2', subject_term_id: 'b', object_term_id: 'c', scope: 's2', valid_from_ms: 11 },
  ];
  assert.equal(replaySyllogism({ major_edge_id: 'e1', minor_edge_id: 'e2', middle_term_id: 'b', scope: 's1', transitive_relation_types: ['is_a'], edges }).status, 'unresolved');
});

test('an unresolved teacher syllogism cannot produce a relation candidate', async () => {
  const result = await teachSentence(createTeachingState(), input(), async (request) => analysisFor(request, {
    syllogism: {
      major_edge_id: 'missing:major', minor_edge_id: 'missing:minor',
      middle_term_id: 'term:middle', scope: request.scope,
    },
  }));
  assert.equal(result.receipt.status, 'rejected');
  assert.match(result.receipt.reasons.join(' '), /syllogism_unresolved/);
  assert.deepEqual(result.state.candidates, []);
});

test('a verified syllogism cannot approve a different relation claim', async () => {
  let state = mutableState(createTeachingState({ transitive_relation_types: ['is_a'] }));
  state.approved_edges.push(
    { edge_id: 'edge:tea-drink', subject_term_id: 'term:tea', object_term_id: 'term:drink', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:tea', evidence_refs: ['span:tea'] },
    { edge_id: 'edge:drink-liquid', subject_term_id: 'term:drink', object_term_id: 'term:liquid', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:drink', evidence_refs: ['span:drink'] },
  );
  state = importWithTestApprovalLedger(state);
  const result = await teachSentence(state, input(), async (request) => analysisFor(request, {
    relation_type: 'is_a', subject_term_id: 'term:tea', object_term_id: 'term:money',
    syllogism: {
      major_edge_id: 'edge:tea-drink', minor_edge_id: 'edge:drink-liquid',
      middle_term_id: 'term:drink', scope: request.scope,
    },
  }));
  assert.equal(result.receipt.status, 'rejected');
  assert.match(result.receipt.reasons.join(' '), /syllogism_conclusion/);
  assert.deepEqual(result.state.candidates, []);
});

test('a positive syllogism cannot support a negative relation claim', async () => {
  let state = mutableState(createTeachingState({ transitive_relation_types: ['is_a'] }));
  state.approved_edges.push(
    { edge_id: 'edge:tea-drink', subject_term_id: 'term:tea', object_term_id: 'term:drink', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:tea', evidence_refs: ['span:tea'] },
    { edge_id: 'edge:drink-liquid', subject_term_id: 'term:drink', object_term_id: 'term:liquid', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:drink', evidence_refs: ['span:drink'] },
  );
  state = importWithTestApprovalLedger(state);
  const result = await teachSentence(state, input(), async (request) => analysisFor(request, {
    relation_type: 'is_a', subject_term_id: 'term:tea', object_term_id: 'term:liquid', polarity: 'negative',
    syllogism: {
      major_edge_id: 'edge:tea-drink', minor_edge_id: 'edge:drink-liquid',
      middle_term_id: 'term:drink', scope: request.scope,
    },
  }));
  assert.equal(result.receipt.status, 'rejected');
  assert.match(result.receipt.reasons.join(' '), /syllogism_conclusion/);
  assert.deepEqual(result.state.candidates, []);
});

test('a syllogism cannot support a claim outside its valid interval', async () => {
  let state = mutableState(createTeachingState({ transitive_relation_types: ['is_a'] }));
  state.approved_edges.push(
    { edge_id: 'edge:tea-drink-time', subject_term_id: 'term:tea', object_term_id: 'term:drink', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: 100, source_ref: 'doc:tea-time', evidence_refs: ['span:tea-time'] },
    { edge_id: 'edge:drink-liquid-time', subject_term_id: 'term:drink', object_term_id: 'term:liquid', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 50, valid_until_ms: 150, source_ref: 'doc:drink-time', evidence_refs: ['span:drink-time'] },
  );
  state = importWithTestApprovalLedger(state);
  const result = await teachSentence(state, input(), async (request) => analysisFor(request, {
    relation_type: 'is_a', subject_term_id: 'term:tea', object_term_id: 'term:liquid',
    valid_from_ms: 200, valid_until_ms: 300,
    syllogism: {
      major_edge_id: 'edge:tea-drink-time', minor_edge_id: 'edge:drink-liquid-time',
      middle_term_id: 'term:drink', scope: request.scope,
    },
  }));
  assert.equal(result.receipt.status, 'rejected');
  assert.match(result.receipt.reasons.join(' '), /syllogism_conclusion/);
  assert.deepEqual(result.state.candidates, []);
});

test('a syllogism cannot support a claim with unsupported conditions', async () => {
  let state = mutableState(createTeachingState({ transitive_relation_types: ['is_a'] }));
  state.approved_edges.push(
    { edge_id: 'edge:tea-drink-condition', subject_term_id: 'term:tea', object_term_id: 'term:drink', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:tea-condition', evidence_refs: ['span:tea-condition'] },
    { edge_id: 'edge:drink-liquid-condition', subject_term_id: 'term:drink', object_term_id: 'term:liquid', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:drink-condition', evidence_refs: ['span:drink-condition'] },
  );
  state = importWithTestApprovalLedger(state);
  const result = await teachSentence(state, input(), async (request) => analysisFor(request, {
    relation_type: 'is_a', subject_term_id: 'term:tea', object_term_id: 'term:liquid', conditions: ['season:winter'],
    syllogism: {
      major_edge_id: 'edge:tea-drink-condition', minor_edge_id: 'edge:drink-liquid-condition',
      middle_term_id: 'term:drink', scope: request.scope,
    },
  }));
  assert.equal(result.receipt.status, 'rejected');
  assert.match(result.receipt.reasons.join(' '), /syllogism_conclusion/);
  assert.deepEqual(result.state.candidates, []);
});

test('a derived relation preserves the proof chain alongside word-to-word memory', async () => {
  let state = mutableState(createTeachingState({ transitive_relation_types: ['is_a'] }));
  state.approved_edges.push(
    { edge_id: 'edge:tea-drink', subject_term_id: 'term:tea', object_term_id: 'term:drink', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:tea', evidence_refs: ['span:tea'] },
    { edge_id: 'edge:drink-liquid', subject_term_id: 'term:drink', object_term_id: 'term:liquid', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:drink', evidence_refs: ['span:drink'] },
  );
  state = importWithTestApprovalLedger(state);
  const result = await teachSentence(state, input(), async (request) => analysisFor(request, {
    relation_type: 'is_a', subject_term_id: 'term:tea', object_term_id: 'term:liquid',
    syllogism: {
      major_edge_id: 'edge:tea-drink', minor_edge_id: 'edge:drink-liquid',
      middle_term_id: 'term:drink', scope: request.scope,
    },
  }));
  const candidate = result.state.candidates[0];
  assert.equal(result.receipt.status, 'candidate');
  assert.deepEqual(candidate.derivation.premise_edge_ids, ['edge:tea-drink', 'edge:drink-liquid']);
  assert.deepEqual(candidate.derivation.evidence_refs, ['span:tea', 'span:drink']);
  const approval = approveInTest(result.state, candidate.candidate_id, {
    reviewed_by: 'human:reviewer', review_ref: 'review:derived', approved_at_ms: 2_000,
  });
  assert.deepEqual(approval.state.approved_edges.at(-1).derivation, candidate.derivation);
});

test('unanchored concepts defer and each teacher continuation contributes exactly one hop', async () => {
  let result = await teachSentence(createTeachingState(), input({ text: '元宇宙连接区块链。' }), async (request) => analysisFor(request, {
    subject_term_id: 'term:metaverse', object_term_id: 'term:blockchain',
  }));
  const deferred = result.state.deferred_requests[0];
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.path_candidate_ids.length, 1);
  const hop = input({ sentence_id: 's2', text: '区块链用于数字货币。', source_ref: 'teacher:source-2', at_ms: 2_000 });
  result = await advanceDeferred(result.state, deferred.deferred_id, hop, async (request) => analysisFor(request, {
    subject_term_id: 'term:blockchain', object_term_id: 'term:money',
  }));
  const next = result.state.deferred_requests[0];
  assert.equal(next.path_candidate_ids.length, 2);
  assert.equal(next.hop_count, 2);
  assert.equal(next.status, 'deferred');
  assert.equal(result.state.approved_edges.length, 0);
});

test('defer never moves its updated timestamp backwards', async () => {
  const first = await teachSentence(createTeachingState(), input({ sentence_id: 's-time-2', at_ms: 2_000, text: '元宇宙连接区块链。' }), async (request) => analysisFor(request, {
    subject_term_id: 'term:metaverse', object_term_id: 'term:blockchain',
  }));
  const deferred = first.state.deferred_requests[0];
  await assert.rejects(advanceDeferred(first.state, deferred.deferred_id, input({
    sentence_id: 's-time-1', at_ms: 1_000, text: '区块链连接茶。',
  }), async (request) => analysisFor(request, { subject_term_id: 'term:blockchain', object_term_id: 'term:tea' })), /timestamp|earlier|precede/i);
});

test('deferred continuation rejects multiple relation hops without retaining orphan candidates', async () => {
  const first = await teachSentence(createTeachingState(), input({ text: '元宇宙连接区块链。' }), async (request) => analysisFor(request, {
    subject_term_id: 'term:metaverse', object_term_id: 'term:blockchain',
  }));
  const deferred = first.state.deferred_requests[0];
  const result = await advanceDeferred(first.state, deferred.deferred_id, input({
    sentence_id: 's2', text: '区块链连接茶。', at_ms: 2_000,
  }), async (request) => {
    const analysis = analysisFor(request, { subject_term_id: 'term:blockchain', object_term_id: 'term:tea' });
    return { ...analysis, propositions: [...analysis.propositions, { ...analysis.propositions[0], proposition_id: 'p2' }] };
  });
  assert.equal(result.state.deferred_requests[0].status, 'paused_rejected');
  assert.deepEqual(result.state.candidates.filter((candidate) => candidate.sentence_id === 's2'), []);
});

test('defer stops only when the frontier reaches an existing approved same-scope graph node', async () => {
  let state = seedApprovedGraph(createTeachingState());
  let result = await teachSentence(state, input({ text: '元宇宙连接区块链。' }), async (request) => analysisFor(request, {
    subject_term_id: 'term:metaverse', object_term_id: 'term:blockchain',
  }));
  const deferred = result.state.deferred_requests[0];
  const hop = input({ sentence_id: 's2', text: '区块链用于茶。', source_ref: 'teacher:source-2', at_ms: 2_000 });
  result = await advanceDeferred(result.state, deferred.deferred_id, hop, async (request) => analysisFor(request, {
    subject_term_id: 'term:blockchain', object_term_id: 'term:tea',
  }));
  assert.equal(result.state.deferred_requests[0].status, 'ready_for_approval');
  assert.equal(result.state.approved_edges.length, 1);
  assert.equal(result.state.deferred_requests[0].path_candidate_ids.length, 2);
});

test('defer detects cycles and never turns a repeated frontier into progress', async () => {
  const first = await teachSentence(createTeachingState(), input({ text: '甲连接乙。' }), async (request) => analysisFor(request, { subject_term_id: 'term:a', object_term_id: 'term:b' }));
  const deferred = first.state.deferred_requests[0];
  const result = await advanceDeferred(first.state, deferred.deferred_id, input({ sentence_id: 's2', text: '乙连接甲。', at_ms: 2_000 }), async (request) => analysisFor(request, { subject_term_id: 'term:b', object_term_id: 'term:a' }));
  assert.equal(result.state.deferred_requests[0].status, 'paused_cycle');
  assert.equal(result.state.deferred_requests[0].hop_count, 1);
});

test('defer enforces the 16-hop engineering limit', async () => {
  const first = await teachSentence(createTeachingState(), input({ text: '甲连接乙。' }), async (request) => analysisFor(request, { subject_term_id: 'term:a', object_term_id: 'term:b' }));
  let state = first.state;
  const deferredId = state.deferred_requests[0].deferred_id;
  for (let i = 0; i < 15; i += 1) {
    const current = state.deferred_requests[0];
    const hop = input({ sentence_id: `hop-${i}`, text: `节点${i}连接节点${i + 1}。`, at_ms: 2_000 + i });
    const nextTerm = `term:bridge-${i + 1}`;
    const result = await advanceDeferred(state, deferredId, hop, async (request) => analysisFor(request, {
      subject_term_id: current.frontier_term_id,
      object_term_id: nextTerm,
    }));
    state = result.state;
  }
  assert.equal(state.deferred_requests[0].hop_count, 16);
  assert.equal(state.deferred_requests[0].status, 'paused_hop_limit');
});

test('independent approval adds only source-input terms, never bridge terms or answer examples', async () => {
  let result = await teachSentence(createTeachingState(), input({ text: '我喜欢茶。' }), teacherWith({ subject_term_id: 'term:i', object_term_id: 'term:tea' }));
  const candidate = result.state.candidates[0];
  result = approveInTest(result.state, candidate.candidate_id, {
    reviewed_by: 'human:reviewer', review_ref: 'review:ticket-1', approved_at_ms: 2_000,
  });
  assert.equal(result.state.approved_edges.length, 1);
  assert.deepEqual([...result.state.attention_terms].sort(), ['term:i', 'term:tea']);
  assert.deepEqual(result.state.answer_examples, []);
});

test('deferred path approval adds only endpoint input terms after every edge is approved', async () => {
  const start = await teachSentence(seedApprovedGraph(createTeachingState()), input({ text: '元宇宙连接区块链。' }), async (request) => analysisFor(request, {
    subject_term_id: 'term:metaverse', object_term_id: 'term:blockchain',
  }));
  const deferred = start.state.deferred_requests[0];
  const continuation = await advanceDeferred(start.state, deferred.deferred_id, input({
    sentence_id: 's2', text: '区块链连接茶。', source_ref: 'teacher:source-2', at_ms: 2_000,
  }), async (request) => analysisFor(request, {
    subject_term_id: 'term:blockchain', object_term_id: 'term:tea',
  }));
  const [firstId, secondId] = continuation.state.deferred_requests[0].path_candidate_ids;
  const afterFirst = approveInTest(continuation.state, firstId, {
    reviewed_by: 'human:reviewer', review_ref: 'review:path-1', approved_at_ms: 3_000,
  });
  assert.deepEqual(afterFirst.state.attention_terms, []);
  const afterSecond = approveInTest(afterFirst.state, secondId, {
    reviewed_by: 'human:reviewer', review_ref: 'review:path-2', approved_at_ms: 3_000,
  });
  assert.deepEqual([...afterSecond.state.attention_terms].sort(), ['term:metaverse', 'term:tea']);
  assert.equal(afterSecond.state.attention_terms.includes('term:blockchain'), false);
  assert.equal(afterSecond.state.deferred_requests[0].status, 'connected');
});

test('approval requires a trusted one-time verifier bound to the candidate receipt', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith());
  const candidate = result.state.candidates[0];
  const review = {
    reviewed_by: 'human:reviewer', review_ref: 'review:receipt-1', approval_receipt_id: 'ledger:receipt-1',
    approved_at_ms: 2_000, scope: candidate.scope,
  };
  assert.throws(() => rawApproveRelationCandidate(result.state, candidate.candidate_id, review), /verifier|receipt/i);
  assert.throws(() => rawApproveRelationCandidate(result.state, candidate.candidate_id, review, {
    verifyApprovalReceipt: (request) => request.candidate.candidate_id === 'candidate:other' && request.action === 'relation_candidate',
  }), /receipt/i);
  const approved = rawApproveRelationCandidate(result.state, candidate.candidate_id, review, {
    verifyApprovalReceipt: (request) => request.candidate.candidate_id === candidate.candidate_id
      && request.action === 'relation_candidate' && request.review.scope === candidate.scope,
  });
  assert.equal(approved.receipt.approval_receipt_id, 'ledger:receipt-1');
});

test('an existing edge is rejected before consuming an approval receipt', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith());
  const snapshot = JSON.parse(exportTeachingState(result.state));
  const candidate = snapshot.candidates[0];
  snapshot.approved_edges.push({
    edge_id: `approved:${candidate.candidate_id}`, operator: candidate.operator,
    subject_term_id: candidate.subject_term_id, object_term_id: candidate.object_term_id,
    relation_type: candidate.relation_type, direction: candidate.direction, polarity: candidate.polarity,
    conditions: candidate.conditions, scope: candidate.scope,
    valid_from_ms: candidate.valid_from_ms, valid_until_ms: candidate.valid_until_ms,
    source_ref: candidate.source_ref, evidence_refs: candidate.evidence_refs,
    reviewed_by: 'human:prior', review_ref: 'review:prior', approval_receipt_id: 'ledger:prior',
    approved_at_ms: candidate.valid_from_ms, derivation: candidate.derivation,
  });
  const restored = importTeachingState(JSON.stringify(snapshot), {
    verifyAnchor: () => true, verifyRelationCandidate: () => true, verifyApprovedEdge: () => true,
  });
  let verifierCalls = 0;
  assert.throws(() => rawApproveRelationCandidate(restored, candidate.candidate_id, {
    reviewed_by: 'human:reviewer', review_ref: 'review:new', approval_receipt_id: 'ledger:new',
    approved_at_ms: 2_000, scope: candidate.scope,
  }, { verifyApprovalReceipt: () => { verifierCalls += 1; return true; } }), /approved edge already exists/);
  assert.equal(verifierCalls, 0);
});

test('approval stores the exact immutable review receipt that the host verified', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith());
  const candidate = result.state.candidates[0];
  const review = {
    reviewed_by: 'human:reviewer', review_ref: 'review:bound', approval_receipt_id: 'ledger:bound',
    approved_at_ms: 2_000, scope: candidate.scope,
  };
  const approved = rawApproveRelationCandidate(result.state, candidate.candidate_id, review, {
    verifyApprovalReceipt: (request) => {
      assert.equal(request.review.approval_receipt_id, 'ledger:bound');
      review.review_ref = 'review:mutated';
      review.approval_receipt_id = 'ledger:mutated';
      return true;
    },
  });
  assert.equal(approved.receipt.review_ref, 'review:bound');
  assert.equal(approved.receipt.approval_receipt_id, 'ledger:bound');
  assert.equal(approved.state.approved_edges[0].review_ref, 'review:bound');
  assert.equal(approved.state.approved_edges[0].approval_receipt_id, 'ledger:bound');
});

test('an approval receipt cannot be replayed for another candidate', async () => {
  const first = await teachSentence(createTeachingState(), input(), teacherWith());
  const second = await teachSentence(first.state, input({ sentence_id: 's2', text: '我喜欢水。', at_ms: 1_500 }), teacherWith({ object_term_id: 'term:water' }));
  const [one, two] = second.state.candidates;
  const firstReview = {
    reviewed_by: 'human:reviewer', review_ref: 'review:one', approval_receipt_id: 'ledger:one',
    approved_at_ms: 2_000, scope: one.scope,
  };
  const firstApproved = rawApproveRelationCandidate(second.state, one.candidate_id, firstReview, { verifyApprovalReceipt: () => true });
  assert.throws(() => rawApproveRelationCandidate(firstApproved.state, two.candidate_id, {
    ...firstReview, review_ref: 'review:two', scope: two.scope,
  }, { verifyApprovalReceipt: () => true }), /already been consumed|replay/i);
  const answer = addAnswerExampleCandidate(firstApproved.state, {
    example_id: 'receipt-replay', question: '什么是茶？', answer: '一种饮品。',
    scope: one.scope, source_ref: 'teacher:example', evidence_refs: ['span:tea'], created_at_ms: 2_100,
  });
  assert.throws(() => approveAnswerExample(answer.state, answer.receipt.candidate_id, {
    ...firstReview, review_ref: 'review:answer', approved_at_ms: 2_200, scope: one.scope,
  }, { verifyApprovalReceipt: () => true }), /already been consumed|replay/i);
});

test('teacher cannot approve a candidate with its own source identity', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith());
  assert.throws(() => approveInTest(result.state, result.state.candidates[0].candidate_id, {
    reviewed_by: 'teacher:source', review_ref: 'user:turn-1', approved_at_ms: 2_000,
  }), /independent/i);
});

test('approval is scope-bound, evidence-preserving, and idempotently blocked on duplicates', async () => {
  let result = await teachSentence(createTeachingState(), input(), teacherWith());
  const id = result.state.candidates[0].candidate_id;
  assert.throws(() => approveInTest(result.state, id, {
    reviewed_by: 'human:1', review_ref: 'review:1', approved_at_ms: 2_000, scope: 'private:other',
  }), /scope/i);
  result = approveInTest(result.state, id, { reviewed_by: 'human:1', review_ref: 'review:1', approved_at_ms: 2_000 });
  assert.deepEqual(result.state.approved_edges[0].evidence_refs, result.state.candidates[0].evidence_refs);
  assert.throws(() => approveInTest(result.state, id, { reviewed_by: 'human:1', review_ref: 'review:1', approved_at_ms: 3_000 }), /already/i);
});

test('expired relation candidates cannot be approved', async () => {
  const result = await teachSentence(createTeachingState(), input({ at_ms: 1_000 }), teacherWith({ valid_until_ms: 1_500 }));
  const id = result.state.candidates[0].candidate_id;
  assert.throws(() => approveInTest(result.state, id, {
    reviewed_by: 'human:1', review_ref: 'review:expired', approved_at_ms: 1_501,
  }), /expired|validity/i);
});

test('relation approval cannot predate the source sentence', async () => {
  const result = await teachSentence(createTeachingState(), input({ at_ms: 1_000 }), teacherWith({ valid_from_ms: 0 }));
  const id = result.state.candidates[0].candidate_id;
  assert.throws(() => approveInTest(result.state, id, {
    reviewed_by: 'human:1', review_ref: 'review:backdated', approved_at_ms: 500,
  }), /source sentence|source time|predate/i);
});

test('expired approved edges are not graph anchors for later sentences', async () => {
  const state = mutableState(createTeachingState());
  state.approved_edges.push({
    edge_id: 'approved:expired', subject_term_id: 'term:tea', object_term_id: 'term:drink',
    relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [],
    scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: 1_500,
    source_ref: 'teacher:old', evidence_refs: ['doc:old'], reviewed_by: 'human:old',
    review_ref: 'review:old', approved_at_ms: 1_000,
  });
  const trusted = importWithTestApprovalLedger(state);
  const result = await teachSentence(trusted, input({
    sentence_id: 's-expired-anchor', text: '茶 茶', at_ms: 2_000,
  }), teacherWith({ subject_term_id: 'term:juice', object_term_id: 'term:tea' }));
  assert.equal(result.state.deferred_requests.length, 1);
  assert.equal(result.state.deferred_requests[0].status, 'deferred');
});

test('native operator candidates stay separate from the answer corpus', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith({ operator: 'amount', relation_type: null }));
  assert.equal(result.receipt.status, 'candidate');
  assert.equal(result.state.candidates.length, 1);
  assert.equal(result.state.candidates[0].operator, 'amount');
  assert.deepEqual(result.state.approved_edges, []);
  assert.deepEqual(result.state.attention_terms, []);
  assert.deepEqual(result.state.answer_examples, []);
});

test('all eight native operators produce typed word-to-word candidates and approved edges', async () => {
  const observed = [];
  for (const operator of NATIVE_OPERATOR_IDS) {
    const result = await teachSentence(createTeachingState(), input({ sentence_id: `s-${operator}` }), teacherWith({
      operator, relation_type: operator === 'relate' ? 'likes' : null,
    }));
    assert.equal(result.candidate_ids.length, 1, operator);
    const candidate = result.state.candidates[0];
    assert.equal(candidate.operator, operator);
    const approval = approveInTest(result.state, candidate.candidate_id, {
      reviewed_by: 'human:1', review_ref: `review:${operator}`, approved_at_ms: 2_000,
    });
    assert.equal(approval.state.approved_edges[0].operator, operator);
    assert.deepEqual(approval.state.answer_examples, []);
    observed.push(candidate.operator);
  }
  assert.deepEqual(observed, NATIVE_OPERATOR_IDS);
});

test('answer examples enter the corpus only through explicit independent approval', async () => {
  const api = await import('./teaching.mjs');
  assert.equal(typeof api.addAnswerExampleCandidate, 'function');
  assert.equal(typeof api.approveAnswerExample, 'function');
  const proposed = api.addAnswerExampleCandidate(createTeachingState(), {
    example_id: 'example:tea', question: '什么是茶？', answer: '一种饮品。',
    scope: 'private:user-1', source_ref: 'user:example-1', evidence_refs: ['span:example-1'], created_at_ms: 1_000,
  });
  assert.deepEqual(proposed.state.answer_examples, []);
  assert.equal(proposed.state.answer_example_candidates[0].status, 'pending_approval');
  const approved = api.approveAnswerExample(proposed.state, proposed.receipt.candidate_id, {
    reviewed_by: 'human:reviewer', review_ref: 'review:example-1', approval_receipt_id: 'ledger:answer-1',
    approved_at_ms: 2_000, scope: 'private:user-1',
  }, { verifyApprovalReceipt: (request) => request.candidate.candidate_id === proposed.receipt.candidate_id && request.action === 'answer_example' });
  assert.equal(approved.receipt.status, 'approved');
  assert.equal(approved.state.answer_examples.length, 1);
  assert.equal(approved.state.answer_examples[0].question, '什么是茶？');
  const serialized = exportTeachingState(approved.state);
  assert.throws(() => importTeachingState(serialized), /verifier/i);
  const restored = importTeachingState(serialized, {
    verifyAnswerExampleCandidate: (candidate) => candidate.example_id === 'example:tea',
    verifyAnswerExample: (example) => example.review_ref === 'review:example-1',
  });
  assert.equal(restored.answer_examples.length, 1);
  const replayed = api.addAnswerExampleCandidate(restored, {
    example_id: 'example:juice', question: '什么是果汁？', answer: '水果制成的饮品。',
    scope: 'private:user-1', source_ref: 'user:example-2', evidence_refs: ['span:example-2'], created_at_ms: 2_500,
  });
  assert.equal(replayed.state.answer_examples.length, 1);
  assert.throws(() => api.approveAnswerExample(approved.state, proposed.receipt.candidate_id, {
    reviewed_by: 'human:reviewer', review_ref: 'review:example-2', approved_at_ms: 3_000,
  }), /already/i);
});

test('import cross-validates candidate sentence and deferred path references', async () => {
  const first = await teachSentence(createTeachingState(), input({ text: '元宇宙连接区块链。' }), async (request) => analysisFor(request, {
    subject_term_id: 'term:metaverse', object_term_id: 'term:blockchain',
  }));
  const serialized = exportTeachingState(first.state);
  const options = { verifyRelationCandidate: () => true, verifyDeferredRequest: () => true };

  const missingSentence = JSON.parse(serialized);
  missingSentence.candidates[0].sentence_id = 'sentence:missing';
  assert.throws(() => importTeachingState(JSON.stringify(missingSentence), options), /candidate.*sentence|sentence.*candidate/i);

  const missingPathCandidate = JSON.parse(serialized);
  missingPathCandidate.deferred_requests[0].path_candidate_ids = ['candidate:missing'];
  assert.throws(() => importTeachingState(JSON.stringify(missingPathCandidate), options), /deferred.*candidate|path.*candidate/i);
});

test('transitive registry import requires host verification and rejects altered state copies', async () => {
  const serialized = exportTeachingState(createTeachingState({ transitive_relation_types: ['is_a'] }));
  assert.throws(() => importTeachingState(serialized), /transitive.*verifier|verifier.*transitive/i);
  const restored = importTeachingState(serialized, { verifyTransitiveRegistry: (types) => types.includes('is_a') });
  const altered = { ...restored, transitive_relation_types: ['likes'] };
  await assert.rejects(teachSentence(altered, input(), teacherWith()), /trusted.*state|transitive.*trusted|trusted.*transitive/i);
});

test('import refuses injected approved answer examples without a trusted verifier', () => {
  const state = mutableState(createTeachingState());
  state.answer_examples.push({
    candidate_id: 'answer-example:forged', example_id: 'example:forged',
    question: '什么是信任？', answer: '未经批准的答案。', scope: 'private:user-1',
    source_ref: 'teacher:forged', evidence_refs: ['span:forged'], created_at_ms: 0,
    reviewed_by: 'human:forged', review_ref: 'review:forged', approval_receipt_id: 'receipt:answer-forged', approved_at_ms: 1, status: 'approved',
  });
  const serialized = JSON.stringify(state);
  assert.throws(() => importTeachingState(serialized), /verifier/i);
  assert.throws(() => importTeachingState(serialized, {
    verifyAnswerExampleCandidate: () => true, verifyAnswerExample: () => false,
  }), /answer example/i);
  const trusted = importTeachingState(serialized, {
    verifyAnswerExampleCandidate: () => true,
    verifyAnswerExample: (example) => example.review_ref === 'review:forged',
  });
  assert.equal(trusted.answer_examples.length, 1);
});

test('unverified state snapshots and injected relation candidates cannot be used for cognition or approval', async () => {
  const forged = mutableState(createTeachingState());
  forged.anchors.push({ scope: 'private:user-1', term_id: 'term:tea', source_ref: 'language-prior:我', status: 'anchor' });
  await assert.rejects(teachSentence(forged, input({
    sentence_id: 's-untrusted-anchor', text: '茶 茶',
  }), teacherWith({ subject_term_id: 'term:juice', object_term_id: 'term:tea' })), /trusted.*state|transitive.*trusted/i);

  const candidateResult = await teachSentence(createTeachingState(), input(), teacherWith());
  const forgedCandidateState = mutableState(candidateResult.state);
  forgedCandidateState.candidates[0].candidate_id = 'candidate:forged';
  assert.throws(() => approveInTest(forgedCandidateState, 'candidate:forged', {
    reviewed_by: 'human:reviewer', review_ref: 'review:forged', approved_at_ms: 2_000,
  }), /trusted/i);
});

test('import refuses approved edges unless the trusted host verifier accepts them', () => {
  const state = mutableState(createTeachingState());
  state.approved_edges.push({
    edge_id: 'approved:forged', operator: 'relate', subject_term_id: 'term:known', object_term_id: 'term:injected',
    relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [],
    scope: 'private:user-1', valid_from_ms: 0, valid_until_ms: null,
    source_ref: 'teacher:forged', evidence_refs: ['doc:forged'], reviewed_by: 'human:forged',
    review_ref: 'review:forged', approval_receipt_id: 'receipt:forged', approved_at_ms: 1,
  });
  const serialized = JSON.stringify(state);
  assert.throws(() => importTeachingState(serialized), /verifier/i);
  assert.throws(() => importTeachingState(serialized, { verifyApprovedEdge: () => false }), /approved edge/i);
  const trusted = importTeachingState(serialized, {
    verifyApprovedEdge: (edge, importedState) => edge.edge_id === 'approved:forged' && importedState.approved_edges.includes(edge),
  });
  assert.equal(trusted.approved_edges.length, 1);
  assert.throws(() => { trusted.approved_edges[0].relation_type = 'forged_after_import'; }, TypeError);
});

test('state survives JSON export/import and a separate Node process', async () => {
  const result = await teachSentence(createTeachingState(), input(), teacherWith());
  const serialized = exportTeachingState(result.state);
  const restored = importTeachingState(serialized, {
    verifyTransitiveRegistry: () => true,
    verifyAnchor: () => true,
    verifyRelationCandidate: () => true,
  });
  assert.deepEqual(restored, result.state);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import { importTeachingState } from './v03/teaching.mjs'; const s=importTeachingState(${JSON.stringify(serialized)}, {verifyAnchor:()=>true, verifyRelationCandidate:()=>true}); console.log(JSON.stringify({sentences:s.sentences.length,forms:s.observed_forms.length,attention:s.attention_terms.length,answers:s.answer_examples.length}));`], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { sentences: 1, forms: result.state.observed_forms.length, attention: 0, answers: 0 });
});

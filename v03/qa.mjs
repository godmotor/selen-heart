import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NATIVE_OPERATOR_IDS, alike, same, amount, order, together, replace, relate, space, good,
} from './operators.mjs';
import {
  NATIVE_FEELINGS, createFeelingState, advanceFeelingState,
  exportFeelingState, importFeelingState,
} from './feelings.mjs';
import {
  createTeachingState, teachSentence, advanceDeferred,
  approveRelationCandidate as rawApproveRelationCandidate,
  exportTeachingState, importTeachingState,
} from './teaching.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const rows = [];
const body = (overrides = {}, sampled_at_ms = 1_000, fresh_until_ms = 10_000) => ({
  version: 1, sampled_at_ms, fresh_until_ms,
  fields: {
    arousal: { status: 'unavailable' }, energy: { status: 'unavailable' },
    hunger: { status: 'unavailable' }, stamina: { status: 'unavailable' },
    sleep_pressure: { status: 'unavailable' }, sleep_stage: { status: 'unavailable' },
    ...overrides,
  },
});
const input = (overrides = {}) => ({
  sentence_id: 'qa-s1', text: '我喜欢茶。', scope: 'private:qa',
  source_ref: 'user:qa-turn', at_ms: 1_000, ...overrides,
});
const mutableState = (state) => JSON.parse(JSON.stringify(state));
function approveInQa(state, candidateId, review) {
  const candidate = state.candidates.find((item) => item.candidate_id === candidateId);
  return rawApproveRelationCandidate(state, candidateId, {
    approval_receipt_id: `qa-receipt:${review.review_ref}`,
    scope: candidate?.scope,
    ...review,
  }, { verifyApprovalReceipt: (request) => request.candidate.candidate_id === candidateId
    && request.action === 'relation_candidate' && request.review.scope === candidate?.scope });
}
function analysisFor(request, options = {}) {
  const {
    operator = 'relate', relation_type = 'likes', subject_term_id = 'term:i',
    object_term_id = 'term:tea', direction = 'forward', polarity = 'positive',
    scope = request.scope, valid_from_ms = request.at_ms, syllogism = null,
  } = options;
  return {
    token_bindings: request.tokens.map((token, index) => ({
      span_id: token.span_id, surface: token.surface,
      term_id: index === 0 ? subject_term_id : index === 1 ? object_term_id : `term:token-${index}`,
      canonical_term: token.surface,
    })),
    propositions: [{
      proposition_id: 'p1', subject_term_id, object_term_id, operator, relation_type,
      direction, polarity, conditions: [], valid_from_ms, valid_until_ms: null,
      scope, evidence_refs: request.tokens.map((token) => token.span_id),
    }],
    syllogism,
  };
}
function seedGraph(state) {
  const copy = mutableState(state);
  copy.approved_edges.push({
    edge_id: 'approved:tea-drink', operator: 'relate', subject_term_id: 'term:tea', object_term_id: 'term:drink',
    relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [],
    scope: 'private:qa', valid_from_ms: 0, valid_until_ms: null,
    source_ref: 'review:seed', evidence_refs: ['span:tea'], reviewed_by: 'human:seed',
    review_ref: 'review:seed', approval_receipt_id: 'qa-receipt:seed', approved_at_ms: 1,
  });
  return importTeachingState(JSON.stringify(copy), { verifyApprovedEdge: () => true });
}
function addRow({ id, layer, title, input: qaInput, expected, actual, check, evidence }) {
  let passed = false;
  try {
    passed = check ? Boolean(check(actual)) : assert.deepStrictEqual(actual, expected) === undefined;
  } catch { passed = false; }
  rows.push({ id, layer, title, input: qaInput, expected, actual, status: passed ? '通过' : '失败', evidence });
}
async function scenario({ id, layer, title, input: qaInput, expected, run, check, evidence }) {
  try {
    addRow({ id, layer, title, input: qaInput, expected, actual: await run(), check, evidence });
  } catch (error) {
    addRow({ id, layer, title, input: qaInput, expected, actual: { error: `${error.name}: ${error.message}` }, check: () => false, evidence });
  }
}

async function runScenarios() {
  const opEvidence = 'v03/operators.mjs + v03/operators.test.mjs';
  await scenario({ id: 'OP-01', layer: '算子', title: '算子注册表固定为八个原语', input: '读取 NATIVE_OPERATOR_IDS', expected: ['alike','same','amount','order','together_replace','relate','space','good'], run: () => NATIVE_OPERATOR_IDS, evidence: opEvidence });
  await scenario({ id: 'OP-02', layer: '算子', title: '相似度不替代身份判断', input: "alike('区块链','区块链')；same('term:tea','term:money')", expected: { similarity: 1, same_identity: false }, run: () => ({ similarity: alike('区块链', '区块链'), same_identity: same('term:tea', 'term:money') }), evidence: opEvidence });
  await scenario({ id: 'OP-03', layer: '算子', title: '数量按 Unicode 码点计数', input: "amount('元宇宙')", expected: 3, run: () => amount('元宇宙'), evidence: opEvidence });
  await scenario({ id: 'OP-04', layer: '算子', title: '先后比较时间戳，不把缺失时间猜成顺序', input: 'order({at:10},{at:20})；order({}, {at:20})', expected: { known: -1, missing: null }, run: () => ({ known: order({ at: 10 }, { at: 20 }), missing: order({}, { at: 20 }) }), evidence: opEvidence });
  await scenario({ id: 'OP-05', layer: '算子', title: '一起替换家族分开计算共现与身份替换', input: "['甲','乙','甲']；统计甲乙共现并按身份把甲换成丙", expected: { cooccurrence_pairs: 2, replaced: ['丙','乙','丙'] }, run: () => ({ cooccurrence_pairs: together(['甲','乙','甲'], '甲', '乙'), replaced: replace(['甲','乙','甲'], '甲', '丙') }), evidence: opEvidence });
  await scenario({ id: 'OP-06', layer: '算子', title: '关系算子只造带类型的边，不批准事实', input: "relate('term:tea','term:drink','is_a',1)", expected: { a: 'term:tea', b: 'term:drink', kind: 'is_a', w: 1 }, run: () => relate('term:tea', 'term:drink', 'is_a', 1), evidence: opEvidence });
  await scenario({ id: 'OP-07', layer: '算子', title: '空间算子返回距离与近度', input: 'space([0,0],[3,4])', expected: { dist: 5, near: 1 / 6 }, run: () => space([0,0], [3,4]), check: (actual) => actual.dist === 5 && Math.abs(actual.near - 1 / 6) < 1e-12, evidence: opEvidence });
  await scenario({ id: 'OP-08', layer: '算子', title: '好坏只从显式数值或正负计数读取', input: 'good({pos:3,neg:1})', expected: 0.5, run: () => good({ pos: 3, neg: 1 }), evidence: opEvidence });

  const feelingEvidence = 'v03/feelings.mjs + v03/feelings.test.mjs';
  await scenario({ id: 'FE-01', layer: '具身感受', title: '冷启动不伪造身体读数或感受', input: 'createFeelingState({at_ms:1000})', expected: { native_labels: 9, unresolved_labels: 9, unavailable_body_fields: 6, valence: 0 }, run: () => {
    const state = createFeelingState({ at_ms: 1_000 });
    return { native_labels: NATIVE_FEELINGS.length, unresolved_labels: Object.values(state.feelings).filter((x) => x.status === 'unresolved').length, unavailable_body_fields: Object.values(state.body.fields).filter((x) => x.status === 'unavailable').length, valence: state.valence };
  }, evidence: feelingEvidence });
  await scenario({ id: 'FE-02', layer: '具身感受', title: '有效零值与分类睡眠阶段保持原样', input: 'arousal=0；sleep_stage=N2', expected: { arousal: { status: 'available', value: 0, source_ref: 'sensor:arousal' }, sleep_stage: { status: 'available', value: 'N2', source_ref: 'sensor:sleep-stage' } }, run: () => {
    const state = advanceFeelingState(createFeelingState({ at_ms: 0 }), { now_ms: 1_000, body_snapshot: body({ arousal: { status: 'available', value: 0, source_ref: 'sensor:arousal' }, sleep_stage: { status: 'available', value: 'N2', source_ref: 'sensor:sleep-stage' } }) });
    return { arousal: state.body.fields.arousal, sleep_stage: state.body.fields.sleep_stage };
  }, evidence: feelingEvidence });
  await scenario({ id: 'FE-03', layer: '具身感受', title: '清醒一小时按契约公式更新睡眠压力', input: '初值0.5；清醒1小时；S′=1−(1−S)×2^(−h/16)', expected: { formula: '1 - (1 - 0.5) * 2^(-1/16)', value: 1 - 0.5 * 2 ** (-1 / 16) }, run: () => {
    const state = createFeelingState({ at_ms: 0, sleep_pressure: { status: 'available', value: 0.5, source_ref: 'scheduler:qa', sampled_at_ms: 0, fresh_until_ms: 10_000_000 } });
    const next = advanceFeelingState(state, { now_ms: 3_600_000, body_snapshot: body({ sleep_stage: { status: 'available', value: 'awake', source_ref: 'sensor:sleep-stage' } }, 3_600_000, 3_610_000), sleep_window_open: false });
    return { formula: '1 - (1 - 0.5) * 2^(-1/16)', value: next.sleep.pressure.value };
  }, check: (actual) => actual.formula === '1 - (1 - 0.5) * 2^(-1/16)' && Math.abs(actual.value - (1 - 0.5 * 2 ** (-1 / 16))) < 1e-12, evidence: feelingEvidence });
  await scenario({ id: 'FE-04', layer: '具身感受', title: '有来源的情绪事件只应用一次并按半衰期回中性', input: '效价−0.6；10分钟；一次+0.2事件；重复提交同事件', expected: { after_first: -0.1, after_duplicate: -0.1, seen_event_count: 1 }, run: () => {
    const initial = { ...createFeelingState({ at_ms: 0 }), valence: -0.6 };
    const event = { event_id: 'event:qa', at_ms: 600_000, signed_delta: 0.2, direction: 'positive', scope: 'private:qa', source_ref: 'input:qa', evidence_refs: ['span:qa'] };
    const first = advanceFeelingState(initial, { now_ms: 600_000, body_snapshot: body(), valuation_events: [event] });
    const duplicate = advanceFeelingState(first, { now_ms: 600_000, body_snapshot: body(), valuation_events: [event] });
    return { after_first: first.valence, after_duplicate: duplicate.valence, seen_event_count: duplicate.seen_event_ids.length };
  }, check: (actual) => Math.abs(actual.after_first + 0.1) < 1e-12 && Math.abs(actual.after_duplicate + 0.1) < 1e-12 && actual.seen_event_count === 1, evidence: feelingEvidence });
  await scenario({ id: 'FE-05', layer: '具身感受', title: '感受状态可精确导出并恢复', input: 'novelty事件后 JSON export/import', expected: true, run: () => {
    const state = advanceFeelingState(createFeelingState({ at_ms: 0 }), { now_ms: 1_000, body_snapshot: body(), novelty: { dR: 0.3, confidence: 0.5, source_ref: 'input:qa', evidence_refs: ['span:qa'] } });
    return JSON.stringify(importFeelingState(exportFeelingState(state))) === JSON.stringify(state);
  }, evidence: feelingEvidence });

  const teachingEvidence = 'v03/teaching.mjs + v03/teaching.test.mjs';
  await scenario({ id: 'TE-01', layer: '逐句教学', title: '注意词表与回答语料从空集开始', input: 'createTeachingState()', expected: { attention_terms: 0, answer_examples: 0, observed_forms: 0, approved_edges: 0, language_priors: ['我'] }, run: () => {
    const state = createTeachingState();
    return { attention_terms: state.attention_terms.length, answer_examples: state.answer_examples.length, observed_forms: state.observed_forms.length, approved_edges: state.approved_edges.length, language_priors: state.language_priors };
  }, evidence: teachingEvidence });
  await scenario({ id: 'TE-02', layer: '逐句教学', title: '结构错误最多触发一次受限重生成', input: '首答缺结构；第二答给出合格的结构化关系分析；teacher=deterministic fixture', expected: { calls: 2, attempts: 2, status: 'candidate', candidate_count: 1 }, run: async () => {
    let calls = 0;
    const result = await teachSentence(createTeachingState(), input(), async (request) => { calls += 1; return calls === 1 ? {} : analysisFor(request); });
    return { calls, attempts: result.state.sentences[0].attempts, status: result.receipt.status, candidate_count: result.state.candidates.length };
  }, evidence: teachingEvidence });
  await scenario({ id: 'TE-03', layer: '逐句教学', title: '缺失前提的三段论保持 unresolved 且不产候选', input: '老师声称由缺失的两条边推出关系；teacher=deterministic fixture', expected: { status: 'rejected', candidate_count: 0, proof_blocked: true }, run: async () => {
    const result = await teachSentence(createTeachingState(), input(), async (request) => analysisFor(request, { syllogism: { major_edge_id: 'missing:major', minor_edge_id: 'missing:minor', middle_term_id: 'term:middle', scope: request.scope } }));
    return { status: result.receipt.status, candidate_count: result.state.candidates.length, proof_blocked: result.receipt.reasons.some((x) => x.includes('syllogism_unresolved')) };
  }, evidence: teachingEvidence });
  const proofSeed = () => {
    const state = mutableState(createTeachingState({ transitive_relation_types: ['is_a'] }));
    state.approved_edges.push(
      { edge_id: 'edge:tea-drink', operator: 'relate', subject_term_id: 'term:tea', object_term_id: 'term:drink', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:qa', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:tea', evidence_refs: ['span:tea'], reviewed_by: 'human:seed', review_ref: 'review:tea', approval_receipt_id: 'qa-receipt:tea', approved_at_ms: 1 },
      { edge_id: 'edge:drink-liquid', operator: 'relate', subject_term_id: 'term:drink', object_term_id: 'term:liquid', relation_type: 'is_a', direction: 'forward', polarity: 'positive', conditions: [], scope: 'private:qa', valid_from_ms: 0, valid_until_ms: null, source_ref: 'doc:drink', evidence_refs: ['span:drink'], reviewed_by: 'human:seed', review_ref: 'review:drink', approval_receipt_id: 'qa-receipt:drink', approved_at_ms: 1 },
    );
    return importTeachingState(JSON.stringify(state), { verifyTransitiveRegistry: () => true, verifyApprovedEdge: () => true });
  };
  const proof = (request) => ({ major_edge_id: 'edge:tea-drink', minor_edge_id: 'edge:drink-liquid', middle_term_id: 'term:drink', scope: request.scope });
  await scenario({ id: 'TE-04', layer: '逐句教学', title: '有效证明不能支撑不匹配的关系结论', input: '已批准 tea→drink→liquid；老师同时声称 tea→money；teacher=deterministic fixture', expected: { status: 'rejected', candidate_count: 0, mismatch_blocked: true }, run: async () => {
    const result = await teachSentence(proofSeed(), input(), async (request) => analysisFor(request, { relation_type: 'is_a', subject_term_id: 'term:tea', object_term_id: 'term:money', syllogism: proof(request) }));
    return { status: result.receipt.status, candidate_count: result.state.candidates.length, mismatch_blocked: result.receipt.reasons.some((x) => x.includes('syllogism_conclusion')) };
  }, evidence: teachingEvidence });
  await scenario({ id: 'TE-05', layer: '逐句教学', title: '推导候选与批准边都保留前提与证据链', input: 'tea→drink 与 drink→liquid；对齐 same middle ID 后推导 tea→liquid', expected: { premises: ['edge:tea-drink','edge:drink-liquid'], evidence_refs: ['span:tea','span:drink'], approved_relation: ['term:tea','term:liquid','is_a'] }, run: async () => {
    const result = await teachSentence(proofSeed(), input(), async (request) => analysisFor(request, { relation_type: 'is_a', subject_term_id: 'term:tea', object_term_id: 'term:liquid', syllogism: proof(request) }));
    const candidate = result.state.candidates[0];
    const approval = approveInQa(result.state, candidate.candidate_id, { reviewed_by: 'human:qa', review_ref: 'review:qa-proof', approved_at_ms: 2_000 });
    const edge = approval.state.approved_edges.at(-1);
    return { premises: edge.derivation.premise_edge_ids, evidence_refs: edge.derivation.evidence_refs, approved_relation: [edge.subject_term_id, edge.object_term_id, edge.relation_type] };
  }, evidence: teachingEvidence });
  await scenario({ id: 'TE-06', layer: '逐句教学', title: 'defer 每次只走一跳；批准完整路径后桥接词不自动入词表', input: '用户句子：元宇宙→区块链；下一跳：区块链→茶；茶已在同域已批准图；teacher=deterministic fixture', expected: { defer_status: 'ready_for_approval', hop_count: 2, terms_before_final_approval: [], terms_after: ['term:metaverse','term:tea'], bridge_added: false, answer_examples: 0 }, run: async () => {
    const start = await teachSentence(seedGraph(createTeachingState()), input({ sentence_id: 'qa-path-1', text: '元宇宙连接区块链。' }), async (request) => analysisFor(request, { subject_term_id: 'term:metaverse', object_term_id: 'term:blockchain' }));
    const request = start.state.deferred_requests[0];
    const next = await advanceDeferred(start.state, request.deferred_id, input({ sentence_id: 'qa-path-2', text: '区块链连接茶。', source_ref: 'teacher:qa-hop', at_ms: 2_000 }), async (ask) => analysisFor(ask, { subject_term_id: 'term:blockchain', object_term_id: 'term:tea' }));
    const defer = next.state.deferred_requests[0];
    const [firstId, secondId] = defer.path_candidate_ids;
    const firstApproval = approveInQa(next.state, firstId, { reviewed_by: 'human:qa', review_ref: 'review:qa-1', approved_at_ms: 3_000 });
    const before = [...firstApproval.state.attention_terms];
    const finalApproval = approveInQa(firstApproval.state, secondId, { reviewed_by: 'human:qa', review_ref: 'review:qa-2', approved_at_ms: 3_000 });
    const terms = [...finalApproval.state.attention_terms].sort();
    return { defer_status: defer.status, hop_count: defer.hop_count, terms_before_final_approval: before, terms_after: terms, bridge_added: terms.includes('term:blockchain'), answer_examples: finalApproval.state.answer_examples.length };
  }, evidence: teachingEvidence });
  await scenario({ id: 'TE-07', layer: '逐句教学', title: '逐句学习状态经 JSON 导出导入可精确恢复', input: '已批准关系图及词表状态 JSON export/import', expected: true, run: async () => {
    const result = await teachSentence(createTeachingState(), input(), async (request) => analysisFor(request));
    const serialized = exportTeachingState(result.state);
    const restored = importTeachingState(serialized, {
      verifyAnchor: () => true,
      verifyRelationCandidate: () => true,
    });
    return JSON.stringify(restored) === JSON.stringify(result.state);
  }, evidence: teachingEvidence });
}

function parseTestReport() {
  const testFiles = readdirSync(here).filter((name) => name.endsWith('.test.mjs')).sort();
  const args = ['--test', '--test-concurrency=1', '--test-reporter=spec', ...testFiles.map((name) => `v03/${name}`)];
  const run = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  const summaryNumber = (label) => Number(output.match(new RegExp(`^ℹ ${label} (\\d+)$`, 'm'))?.[1] ?? 0);
  const summary = { tests: summaryNumber('tests'), pass: summaryNumber('pass'), fail: summaryNumber('fail'), skipped: summaryNumber('skipped'), exit_code: run.status ?? 1 };
  const details = [...output.matchAll(/^[\t ]*([✔✖]) (.+?) \((\d+(?:\.\d+)?ms)\)$/gm)];
  const files = testFiles.map((name) => ({ name, content: readFileSync(resolve(here, name), 'utf8') }));
  for (const match of details) {
    const title = match[2];
    const file = files.find((item) => item.content.includes(`test('${title}'`) || item.content.includes(`test(\"${title}\"`))?.name ?? 'v03/*.test.mjs';
    addRow({
      id: `UT-${String(rows.filter((row) => row.id.startsWith('UT-')).length + 1).padStart(2, '0')}`,
      layer: '单元测试', title,
      input: `运行场景：${title}`,
      expected: '该用例全部断言通过', actual: match[1] === '✔' ? 'PASS' : 'FAIL',
      check: (value) => value === 'PASS', evidence: `v03/${file} · node --test --test-reporter=spec`,
    });
  }
  addRow({
    id: 'UT-SUMMARY', layer: '单元测试', title: 'v03 全部单元测试汇总',
    input: `测试文件：${testFiles.map((name) => `v03/${name}`).join(', ')}`,
    expected: '退出码=0 且 fail=0', actual: summary,
    check: (value) => value.exit_code === 0 && value.tests > 0 && value.pass === value.tests && value.fail === 0,
    evidence: `node ${args.join(' ')}`,
  });
  return { summary, output };
}

function escapeHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\"', '&quot;').replaceAll("'", '&#39;');
}
function show(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}
function buildHtml(testSummary) {
  const passCount = rows.filter((row) => row.status === '通过').length;
  const failCount = rows.length - passCount;
  const tests = rows.filter((row) => row.layer === '单元测试' && row.id !== 'UT-SUMMARY').length;
  const generated = new Date().toISOString();
  const tableRows = rows.map((row) => `<tr data-search="${escapeHtml(`${row.id} ${row.layer} ${row.title} ${show(row.input)} ${show(row.expected)} ${show(row.actual)} ${row.evidence}`.toLowerCase())}">
    <td data-label="ID / 层"><code>${escapeHtml(row.id)}</code><small>${escapeHtml(row.layer)}</small></td>
    <td data-label="题目与输入"><strong>${escapeHtml(row.title)}</strong><pre>${escapeHtml(show(row.input))}</pre></td>
    <td data-label="预期"><pre>${escapeHtml(show(row.expected))}</pre></td>
    <td data-label="实际（本次运行）"><pre>${escapeHtml(show(row.actual))}</pre></td>
    <td data-label="判定"><span class="status ${row.status === '通过' ? 'ok' : 'bad'}">${escapeHtml(row.status)}</span></td>
    <td data-label="证据" class="evidence">${escapeHtml(row.evidence)}</td>
  </tr>`).join('\n');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Selen 的心 v0.3dev · 逐题 QA</title>
<style>
:root{color-scheme:dark;--bg:#0c1018;--panel:#141b26;--line:#263244;--text:#e8eef7;--muted:#91a0b5;--accent:#7dd3fc;--green:#86efac;--red:#fca5a5}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 15% 0%,#102438 0,transparent 42%),var(--bg);color:var(--text);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.wrap{max-width:1500px;margin:0 auto;padding:28px 26px 56px}header{display:flex;gap:24px;align-items:flex-end;justify-content:space-between;border-bottom:1px solid var(--line);padding-bottom:20px}h1{font-size:26px;margin:0 0 4px;letter-spacing:-.03em}.eyebrow{color:var(--accent);font-size:12px;text-transform:uppercase;letter-spacing:.14em}.sub,.meta{color:var(--muted)}.meta{font:12px ui-monospace,monospace;text-align:right}.summary{display:grid;grid-template-columns:repeat(4,minmax(120px,1fr));gap:10px;margin:20px 0}.tile,.notice{border:1px solid var(--line);border-radius:12px;background:linear-gradient(145deg,#151e2b,#10151e);padding:13px 15px}.tile b{display:block;font-size:22px;font-variant-numeric:tabular-nums}.tile span{font-size:12px;color:var(--muted)}.tile.pass b{color:var(--green)}.tile.fail b{color:var(--red)}.notice{margin:12px 0 18px;color:#bfd0e5}.notice strong{color:#fff}.toolbar{display:flex;gap:12px;align-items:center;justify-content:space-between;margin:18px 0 8px}.toolbar input{width:min(430px,100%);background:#101722;border:1px solid var(--line);border-radius:8px;color:var(--text);padding:9px 12px;outline:none}.toolbar input:focus{border-color:var(--accent)}.toolbar label{font-size:12px;color:var(--muted)}.table-wrap{overflow:auto;border:1px solid var(--line);border-radius:12px}table{width:100%;border-collapse:collapse;min-width:1160px;background:#10151e}thead{position:sticky;top:0;z-index:1}th{background:#182130;color:#a8bad0;text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.09em;padding:11px 12px;border-bottom:1px solid var(--line)}td{padding:12px;border-bottom:1px solid #202b3b;vertical-align:top}tbody tr:hover{background:#141d29}td:first-child{width:90px}td:nth-child(2){width:250px}td:nth-child(3),td:nth-child(4){width:280px}td:nth-child(5){width:76px}td:nth-child(6){min-width:180px}.status{display:inline-block;border-radius:20px;padding:3px 9px;font-size:12px;font-weight:700}.status.ok{color:var(--green);background:#12331f}.status.bad{color:var(--red);background:#3c1c21}small{display:block;color:var(--muted);margin-top:3px}pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:7px 0 0;color:#ced9e7;font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}code{color:#b9e7ff;font:12px ui-monospace,monospace}.evidence{color:var(--muted);font:11px/1.5 ui-monospace,monospace}.footer{margin-top:14px;color:var(--muted);font-size:12px}.hidden{display:none}@media(max-width:900px){.wrap{padding:18px 12px 40px}header{display:block}.meta{text-align:left;margin-top:10px}.summary{grid-template-columns:repeat(2,minmax(0,1fr))}.toolbar{align-items:stretch;flex-direction:column}.toolbar label{display:block}.toolbar input{display:block;width:100%;margin-top:5px}.table-wrap{overflow:visible;border:0}table{min-width:0;border-collapse:separate;border-spacing:0;background:transparent}thead{display:none}tbody{display:grid;gap:12px}tbody tr{display:block;border:1px solid var(--line);border-radius:12px;overflow:hidden;background:#10151e}tbody td{display:block;width:auto!important;min-width:0!important;border-bottom:1px solid #202b3b}tbody td::before{content:attr(data-label);display:block;color:#a8bad0;font-size:11px;font-weight:700;letter-spacing:.04em;margin-bottom:4px}tbody td:last-child{border-bottom:0}tbody td pre{max-height:320px;overflow:auto}}
</style></head><body><main class="wrap">
<header><div><div class="eyebrow">offline · v03dev</div><h1>Selen 的心 · 逐题 QA</h1><div class="sub">算子 × 具身感受 × 逐句教学闭环</div></div><div class="meta">生成时间 ${escapeHtml(generated)}<br>命令：npm run qa:v03</div></header>
<section class="summary"><div class="tile"><b>${rows.length}</b><span>QA 行（场景 + 单测）</span></div><div class="tile pass"><b>${passCount}</b><span>通过</span></div><div class="tile fail"><b>${failCount}</b><span>失败</span></div><div class="tile"><b>${testSummary.pass}/${testSummary.tests}</b><span>Node v03 单元测试</span></div></section>
<div class="notice"><strong>范围说明：</strong>QA 使用本地确定性 fixture，无网络、无外部教师/模型。通过只证明这些模块与契约案例的行为；不证明开放中文 NLP 准确率、线上接线或长期存储服务。逐句测试里的 teacher 是注入的 fixture，不是模型实测。</div>
<div class="toolbar"><label>逐项筛选：<input id="filter" type="search" placeholder="输入算子、defer、三段论、标签或用例名"></label><label>展示 ${rows.length} 行；筛选不改变本次测量结果。</label></div>
<div class="table-wrap"><table><thead><tr><th>ID / 层</th><th>题目与输入</th><th>预期</th><th>实际（本次运行）</th><th>判定</th><th>证据</th></tr></thead><tbody>${tableRows}</tbody></table></div>
<div class="footer">场景数 ${rows.filter((row) => row.layer !== '单元测试').length} · 单元测试 ${tests} · 失败 ${failCount}。报告由 v03/qa.mjs 在运行中调用模块生成，实际值不是手填结果。</div>
</main><script>const f=document.getElementById('filter');f.addEventListener('input',()=>{const q=f.value.toLowerCase();for(const r of document.querySelectorAll('tbody tr'))r.classList.toggle('hidden',!r.dataset.search.includes(q));});</script></body></html>`;
}

await runScenarios();
const { summary, output } = parseTestReport();
const html = buildHtml(summary);
const reportPath = resolve(here, 'qa.html');
writeFileSync(reportPath, html, 'utf8');
const failed = rows.filter((row) => row.status !== '通过');
console.log(`QA rows=${rows.length} pass=${rows.length - failed.length} fail=${failed.length} scenarios=${rows.filter((row) => row.layer !== '单元测试').length} unit_tests=${summary.pass}/${summary.tests} test_exit=${summary.exit_code}`);
console.log(`HTML=${reportPath}`);
if (failed.length) console.error(`Failed QA IDs: ${failed.map((row) => row.id).join(', ')}`);
if (summary.exit_code !== 0 && !failed.length) console.error(output.slice(-1200));
process.exitCode = failed.length === 0 && summary.exit_code === 0 ? 0 : 1;

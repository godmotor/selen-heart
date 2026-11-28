import test from 'node:test';
import assert from 'node:assert/strict';
import { hearSentence } from './hearing.mjs';
import { encodeFc, READ_LINES } from './fc.mjs';
import { digest, sha256 } from './contracts.mjs';

const scope = { profile_id: 'p', account_id: 'a', conversation_id: 'c', workspace_id: 'w' };
const sentence = (text, extra = {}) => ({ event_id: 'e', turn_id: 't', scope, actor_id: 'u', trust: 'user',
  content_ref: 'utterance:e', payload: { text, address: 'direct', ...extra } });
const registry = { version: 'tools1', capabilities: [READ_LINES] };
const map = { version: 'm1', node_defs: [
  { node_id: 'val.line_ordinal', node_version: 'n1', slots: [{ slot_id: 'ordinal', type: 'positive_integer', required: true }] },
  { node_id: 'ev.move', node_version: 'n1', slots: [{ slot_id: 'actor_ref', type: 'id', required: true }, { slot_id: 'direction', type: 'id', required: true }] },
], entries: [
  { map_id: 'ordinal', node_id: 'val.line_ordinal', status: 'approved', pattern: ['第', { capture: 'n', type: 'ordinal' }, '行'],
    slots: { ordinal: { capture: 'n' } }, source_ref: 'spec:ordinal' },
  { map_id: 'forward', node_id: 'ev.move', status: 'approved', pattern: ['往前行'],
    slots: { direction: { constant: 'forward' }, actor_ref: { context: 'actor' } }, source_ref: 'spec:forward' },
], cue_rules: [{ rule_id: 'line', status: 'approved', node_id: 'val.line_ordinal', sa_prefix: 'line:', slot_id: 'ordinal', amount_u: .1 }] };

test('one sentence may have multiple exact clause bindings with original UTF-8 spans', () => {
  const event = sentence('𠮷，第三行，往前行。');
  const heard = hearSentence(event, { read_map: map });
  assert.deepEqual(heard.node_bindings.map(x => x.status), ['unknown', 'bound', 'partial']);
  const b = heard.node_bindings[1];
  const n = b.slot_values.ordinal;
  assert.equal(n.value, 3);
  const { start_byte, end_byte, raw_sha256 } = n.span_refs[0];
  assert.equal(Buffer.from(event.payload.text).subarray(start_byte, end_byte).toString(), '三');
  assert.equal(raw_sha256, sha256(event.payload.text));
  assert.deepEqual(heard.cues.map(x => x.sa_id), ['line:3']);
  assert.equal(heard.binding, null);
});

test('ambiguous, unapproved and substring matches produce no certain SA', () => {
  const aliases = [...map.entries, { ...map.entries[0], map_id: 'competing', slots: { ordinal: { constant: 4 } } }];
  assert.equal(hearSentence(sentence('第三行。'), { read_map: { ...map, entries: aliases } }).node_bindings[0].status, 'ambiguous');
  for (const text of ['不是第三行。', '第三行的牛奶。', '读到「第三行」。']) {
    assert.deepEqual(hearSentence(sentence(text), { read_map: map }).cues, []);
  }
});

test('fc consumes only approved literal bindings; style is not an input', () => {
  const event = sentence('读 清单.txt 的第 3 行。');
  const result = hearSentence(event, { read_map: map, tool_registry: registry });
  assert.equal(result.frame, 'command');
  const { binding } = result;
  const approval = { status: 'approved', turn_id: 't', scope, registry_version: 'tools1', binding_digest: digest(binding) };
  const encode = extra => encodeFc({ binding, event, registry, approval, ...extra });
  const expected = '{"name":"read_lines","args":{"path":"清单.txt","start":3,"count":1}}';
  assert.equal(encode().call.bytes, expected);
  assert.equal(encode({ style: { register: -1 }, lexicon: {} }).call.bytes, expected);
  const forged = structuredClone(binding);
  forged.args.start.value = 4;
  assert.equal(encode({ binding: forged, approval: { ...approval, binding_digest: digest(forged) } }).status, 'rejected');
  for (const payload of [
    { text: '不要读 清单.txt 的第 3 行。', address: 'direct' },
    { text: '「读 清单.txt 的第 3 行」', address: 'direct' },
    { text: '读 清单.txt 的第 3 行。读 另一份.txt 的第 1 行。', address: 'direct' },
    { text: '读 ../清单.txt 的第 3 行。', address: 'direct' },
    { ...event.payload, address: 'ambient' },
  ]) {
    const input = { ...event, payload };
    assert.equal(hearSentence(input, { tool_registry: registry, read_map: map }).binding, null);
    assert.equal(encode({ event: input }).status, 'rejected');
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./replay.mjs', import.meta.url));
const invoke = doc => spawnSync(process.execPath, [cli, '-'], {input: JSON.stringify(doc), encoding:'utf8'});
const suite = (...cases) => ({schema_version:'selen-heart-replay/1', cases});
const scope = {profile_id:'fixture',account_id:'fixture',conversation_id:'fixture'};
const relation = {relation_id:'inside', direction:'inner_to_outer'};
const rule = {...relation, rule_id:'inside-v1', transitive:true, asymmetric:true};
const record = (record_id, from_id, to_id) => ({scope, record_id, status:'verified', valid_from_utc_ms:0, valid_to_utc_ms:null,
  conclusion:{...relation,from_id,to_id,polarity:'positive',evidence_refs:[`src:${record_id}`]}});
const relationCase = {case_id:'proof',mode:'relation',input:{scope,as_of_utc_ms:0,
  query:{...relation,from_id:'key',to_id:'room'}, records:[record('minor','key','box'),record('major','box','room')],relation_rules:[rule]},
  expect:[{path:'/status',equals:'derived'},{path:'/claim',equals:{...relation,from_id:'key',to_id:'room'}},
    {path:'/entity_path',equals:['key','box','room']},
    {path:'/steps/0/evidence_refs',equals:['src:minor']},{path:'/steps/1/evidence_refs',equals:['src:major']}]};

test('CLI scores the isolated relation proof, including ordered path and per-edge provenance', () => {
  const doc = suite(relationCase);
  const r = invoke(doc);
  assert.equal(r.status,0,r.stderr);
  assert.equal(r.stderr,'');
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema_version,'selen-heart-replay-result/1');
  assert.equal(report.cases[0].verdict,'pass');
  assert.deepEqual(report.summary,{cases:1,passed:1,failed:0,unscored:0});
  assert.deepEqual(report.cases[0].actual.premise_record_ids,['minor','major']);
  assert.equal(invoke(doc).stdout,r.stdout);
});

test('CLI counts failed assertions and unscored cases separately from an expected unresolved relation', () => {
  const {expect, ...unscored} = relationCase;
  const noProof = {...unscored,case_id:'gap',input:{...relationCase.input,records:relationCase.input.records.slice(0,1)}};
  const r = invoke(suite(
    {...noProof,expect:[{path:'/status',equals:'unresolved'},{path:'/claim',equals:null}]},
    {...relationCase,case_id:'bad-gold',expect:[{path:'/steps/0/evidence_refs',equals:['src:wrong']}]},
    {...noProof,case_id:'missing',expect:[{path:'/steps/0',equals:null}]},
    {...unscored,case_id:'inspect'},
  ));
  assert.equal(r.status,1,r.stderr);
  const report = JSON.parse(r.stdout);
  assert.deepEqual(report.summary,{cases:4,passed:1,failed:2,unscored:1});
  assert.deepEqual(report.cases.map(c=>c.verdict),['pass','fail','fail','unscored']);
  assert.deepEqual(report.cases[2].checks[0],{path:'/steps/0',expected:null,found:false,actual:null,pass:false});
});

test('CLI rejects malformed relation input rather than scoring it as unknown', () => {
  const invalid = {...relationCase,case_id:'invalid',input:{...relationCase.input,as_of_utc_ms:'0'},
    expect:[{path:'/status',equals:'unresolved'}]};
  const r = invoke(suite(relationCase, invalid));
  assert.equal(r.status,2,r.stderr || r.stdout);
  assert.equal(r.stdout,'');
  assert.match(r.stderr,/replay_input_invalid at \/cases\/1\/input/u);
});

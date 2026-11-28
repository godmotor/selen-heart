import test from 'node:test';
import assert from 'node:assert/strict';
import { rankChords } from './competition.mjs';

const policy = { version:'policy', score_version:'score-v1', scale_id:'offline-unit-v1', execution_line:.6 };
const passes = { evidence:'pass', permission:'pass', safety:'pass' };
const part = (i,confidence) => ({part_id:`p${i}`, origin_id:`o${i}`, confidence, evidence_refs:[`src:${i}`], source_tier:'self_composed'});
const chord = (chord_id, scores, extra = {}) => ({chord_id, scale_id:policy.scale_id, confidence_parts:scores.map((c,i)=>part(i,c)),
  gates:passes, unresolved_slots:[], ...extra});

test('competition multiplies frozen parts and uses only the versioned independent line', () => {
  const choices = [chord('x',[.9,.5]),chord('y',[.8,.8])];
  const ranked = rankChords(choices,policy);
  assert.equal(ranked.status,'selected');
  assert.equal(ranked.selected_id,'y');
  assert.equal(ranked.ranking[0].score_at_decision,.8*.8);
  assert.equal(ranked.ranking[0].score_version,policy.score_version);
  choices[1].confidence_parts[0].confidence = .01;
  assert.equal(ranked.ranking[0].confidence_parts[0].confidence,.8);
  assert.equal(rankChords([chord('x',[.9,.5])],policy).reason,'below_execution_line');
  assert.equal(rankChords([chord('x',[.9,.5])],{...policy,execution_line:undefined}).reason,'decision_policy_unset');
});

test('ties, incomparable parts and unresolved conflicts never elect a substitute', () => {
  assert.equal(rankChords([chord('x',[.8]),chord('y',[.8])],policy).reason,'tied_chords');
  assert.equal(rankChords([chord('x',[.8]),chord('y',[.9],{scale_id:'different'})],policy).reason,'incomparable_chords');
  assert.equal(rankChords([chord('x',[.8]),chord('y',[],{confidence_parts:[part(1,.9), {...part(2,.9),origin_id:'o1'}]})],policy).reason,'incomparable_chords');
  const blocked = rankChords([chord('x',[.9],{relation_status:'conflict'}),chord('y',[.8])],policy);
  assert.equal(blocked.reason,'conflicting_premises');
  assert.equal(blocked.selected_id,null);
});

test('a denied top chord stops without fallback even below line', () => {
  const blocked = rankChords([chord('x',[.95],{gates:{...passes,permission:'denied'}}),chord('y',[.8])],policy);
  assert.equal(blocked.status,'denied');
  assert.equal(blocked.reason,'permission_denied');
  assert.equal(blocked.selected_id,null);
  assert.equal(rankChords([chord('x',[.2],{gates:{...passes,safety:'denied'}})],policy).status,'denied');
});

import { readFileSync } from 'node:fs';
import { inferRelation } from './relation.mjs';
import { canonical, id } from './contracts.mjs';

const INPUT = 'selen-heart-replay/1';
const OUTPUT = 'selen-heart-replay-result/1';
const usage = 'Usage: node v02/replay.mjs <cases.json | ->';
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const pointer = /^(?:\/(?:[^~/]|~[01])*)*$/u;
const missing = Symbol('missing');
class InvalidInput extends Error {}

function check(condition, location) {
  if (!condition) throw new InvalidInput(location);
}

function shape(value, required, optional, at) {
  check(object(value) && required.every(k => Object.hasOwn(value, k)) &&
    Object.keys(value).every(k => required.includes(k) || optional.includes(k)), at);
}

function assertions(rows, at) {
  check(Array.isArray(rows) && rows.length > 0, at);
  rows.forEach((row, i) => {
    const loc = `${at}/${i}`;
    shape(row, ['path','equals'], [], loc);
    check(typeof row.path === 'string' && pointer.test(row.path), `${loc}/path`);
  });
}

function get(actual, path) {
  if (path === '') return actual;
  for (const token of path.slice(1).split('/')) {
    const key = token.replace(/~1/gu,'/').replace(/~0/gu,'~');
    if (actual === null || typeof actual !== 'object' || !Object.hasOwn(actual, key) ||
        (Array.isArray(actual) && !/^(?:0|[1-9]\d*)$/u.test(key))) return missing;
    actual = actual[key];
  }
  return actual;
}

function compare(actual, rows) {
  return (rows ?? []).map(({path,equals}) => {
    const value = get(actual, path);
    return {path, expected:equals, found:value !== missing, actual:value === missing ? null : value,
      pass:value !== missing && canonical(value) === canonical(equals)};
  });
}

function replay(doc) {
  shape(doc, ['schema_version','cases'], [], '/');
  check(doc.schema_version === INPUT, '/schema_version');
  check(Array.isArray(doc.cases) && doc.cases.length > 0, '/cases');
  const ids = new Set();
  const cases = doc.cases.map((row, i) => {
    const at = `/cases/${i}`;
    shape(row, ['case_id','mode','input'], ['expect'], at);
    check(id(row.case_id) && !ids.has(row.case_id), `${at}/case_id`);
    ids.add(row.case_id);
    check(row.mode === 'relation', `${at}/mode`);
    shape(row.input, ['scope','as_of_utc_ms','query','records','relation_rules'], [], `${at}/input`);
    if (Object.hasOwn(row, 'expect')) assertions(row.expect, `${at}/expect`);
    const actual = inferRelation(row.input);
    // Invalid case data is not a legitimate abstention and must not earn credit.
    check(actual.reason !== 'invalid_input', `${at}/input`);
    const checks = compare(actual, row.expect);
    const verdict = !checks.length ? 'unscored' : checks.every(c => c.pass) ? 'pass' : 'fail';
    return {case_id:row.case_id, mode:row.mode, verdict, checks, actual};
  });
  const summary = {cases:cases.length, passed:0, failed:0, unscored:0};
  const counts = {pass:'passed', fail:'failed', unscored:'unscored'};
  for (const {verdict} of cases) summary[counts[verdict]]++;
  return {schema_version:OUTPUT, summary, cases};
}

function main(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return 0; }
  if (args.length !== 1 || (args[0].startsWith('-') && args[0] !== '-')) { console.error(usage); return 2; }
  let doc;
  try {
    const bytes = readFileSync(args[0] === '-' ? 0 : args[0]);
    doc = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
    canonical(doc); // Reject out-of-range JSON numbers rather than serializing them as null.
  } catch {
    console.error('replay_input_unreadable_or_invalid_json');
    return 2;
  }
  try {
    const report = replay(doc);
    console.log(JSON.stringify(report, null, 2));
    return report.summary.failed ? 1 : 0;
  } catch (error) {
    if (error instanceof InvalidInput) { console.error(`replay_input_invalid at ${error.message}`); return 2; }
    console.error('replay_execution_error');
    return 3;
  }
}

process.exitCode = main(process.argv.slice(2));

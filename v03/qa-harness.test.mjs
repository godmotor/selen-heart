import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');

test('qa:v03 exits nonzero when a discovered unit test fails', () => {
  const temporaryRoot = mkdtempSync(resolve(tmpdir(), 'selen-v03-qa-red-'));
  const temporaryV03 = resolve(temporaryRoot, 'v03');
  mkdirSync(temporaryV03);
  try {
    for (const name of ['qa.mjs', 'operators.mjs', 'feelings.mjs', 'teaching.mjs']) {
      cpSync(resolve(here, name), resolve(temporaryV03, name));
    }
    writeFileSync(resolve(temporaryV03, 'intentional.test.mjs'), `
      import test from 'node:test';
      test('injected failure must fail the QA command', () => { throw new Error('intentional QA harness probe'); });
    `);
    const run = spawnSync(process.execPath, ['v03/qa.mjs'], {
      cwd: temporaryRoot, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(run.error, undefined, run.error?.message);
    assert.notEqual(run.status, 0, `QA incorrectly exited 0. stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.match(run.stdout, /fail=1/);
    assert.match(run.stderr, /Failed QA IDs/);
    const report = readFileSync(resolve(temporaryV03, 'qa.html'), 'utf8');
    assert.match(report, /@media\s*\(max-width:\s*900px\)/);
    assert.match(report, /<td data-label="实际（本次运行）">/);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

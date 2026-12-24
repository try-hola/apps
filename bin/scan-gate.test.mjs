import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { describeGate, findingsOf, gate } from './scan-gate.mjs';

const BIN = dirname(fileURLToPath(import.meta.url));
const REPORTS = join(BIN, 'fixtures', 'supply-chain', 'reports');
const report = (name) => JSON.parse(readFileSync(join(REPORTS, `${name}.json`), 'utf8'));
const TODAY = '2026-12-22';

const entry = (name, extra = {}) => ({
  app: 'demo',
  service: 'web',
  ref: `ghcr.io/example/app:1@sha256:${'a'.repeat(64)}`,
  repository: 'ghcr.io/example/app',
  platform: 'linux/amd64',
  report: report(name),
  ...extra,
});
const waiver = (changes = {}) => ({
  id: 'CVE-2026-0001',
  repository: 'ghcr.io/example/app',
  reason: 'Upstream fix pending in the next minor release.',
  owner: '@pofallon',
  created: '2026-12-22',
  expires: '2027-01-21',
  ...changes,
});

test('a fixable CRITICAL without a waiver fails, naming app, image, platform and id', () => {
  const g = gate([entry('critical-fixable')], [], TODAY);
  assert.equal(g.result, 'fail');
  assert.equal(g.blocking.length, 1, 'one finding, though two result targets report it');
  const text = describeGate(g);
  for (const part of ['demo', 'ghcr.io/example/app', 'linux/amd64', 'CVE-2026-0001'])
    assert.ok(text.includes(part), text);
});

test('a valid waiver passes and is listed, with its reviewed reason and issue', () => {
  const g = gate([entry('critical-fixable')], [waiver()], TODAY);
  assert.equal(g.result, 'pass');
  const applied = { id: 'CVE-2026-0001', repository: 'ghcr.io/example/app', expires: '2027-01-21' };
  assert.deepEqual(g.applied, [{ ...applied, reason: 'Upstream fix pending in the next minor release.' }]);
  const issue = 'https://github.com/try-hola/apps/issues/1';
  assert.deepEqual(gate([entry('critical-fixable')], [waiver({ issue })], TODAY).applied, [
    { ...applied, reason: 'Upstream fix pending in the next minor release.', issue },
  ]);
});

test('a not-affected justification rides along on the applied entry and changes nothing else (spec 024)', () => {
  const g = gate([entry('critical-fixable')], [waiver({ notAffected: 'component_not_present' })], TODAY);
  assert.equal(g.result, 'pass');
  assert.equal(g.applied[0].notAffected, 'component_not_present');
  assert.equal(gate([entry('critical-fixable')], [waiver()], TODAY).applied[0].notAffected, undefined);
});

test('an expired waiver, another repository or another id does not waive', () => {
  for (const w of [
    waiver({ created: '2026-11-01', expires: '2026-12-21' }),
    waiver({ repository: 'ghcr.io/example/other' }),
    waiver({ id: 'CVE-2026-0009' }),
  ]) {
    const g = gate([entry('critical-fixable')], [w], TODAY);
    assert.equal(g.result, 'fail', JSON.stringify(w));
    assert.deepEqual(g.applied, []);
  }
});

test('HIGH only passes with a warning count of distinct advisories', () => {
  const g = gate([entry('high-only')], [], TODAY);
  assert.equal(g.result, 'pass');
  assert.equal(g.warnings[0].fixableHigh, 2);
  assert.match(describeGate(g), /WARN 2 fixable HIGH/);
});

test('unfixed CRITICAL findings and a clean report pass', () => {
  assert.equal(gate([entry('critical-unfixed')], [], TODAY).result, 'pass');
  assert.equal(gate([entry('clean')], [], TODAY).result, 'pass');
});

test('something that is not a Trivy report is an error, not a clean image', () => {
  assert.throws(() => findingsOf({}), /not a Trivy JSON report/);
  assert.throws(() => findingsOf({ SchemaVersion: 2, Results: [{ Vulnerabilities: [{}] }] }), /VulnerabilityID/);
});

test('the CLI exits 1 on a gate failure and 2 when it cannot gate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  writeFileSync(join(dir, 'r.json'), JSON.stringify(report('critical-fixable')));
  const index = join(dir, 'index.json');
  writeFileSync(index, JSON.stringify([{ ...entry('clean'), report: 'r.json' }]));
  const waivers = join(dir, 'w.json');
  writeFileSync(waivers, '{"waivers": []}');
  const run = (...args) => spawnSync('node', [join(BIN, 'scan-gate.mjs'), ...args], { encoding: 'utf8' });
  assert.equal(run('--reports', index, '--waivers', waivers).status, 1);
  writeFileSync(waivers, JSON.stringify({ waivers: [waiver({ created: '2020-01-01', expires: '2020-02-01' })] }));
  assert.equal(run('--reports', index, '--waivers', waivers).status, 2, 'an expired waiver file is not usable');
  writeFileSync(index, '[]');
  writeFileSync(waivers, '{"waivers": []}');
  assert.equal(run('--reports', index, '--waivers', waivers).status, 2);
});

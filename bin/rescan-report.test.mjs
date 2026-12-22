import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { applyScript, FOOTER, issueBody, plan, summarize } from './rescan-report.mjs';

const BIN = dirname(fileURLToPath(import.meta.url));
const TODAY = '2026-12-28';
const D = (c) => `sha256:${c.repeat(64)}`;
const image = ({ critical = [], high = [], unfixed = 0 } = {}) => ({
  service: 'web',
  ref: `ghcr.io/example/app:1@${D('a')}`,
  platform: 'linux/amd64',
  counts: { critical: critical.length + unfixed },
  fixable: { critical: critical.length, high: high.length },
  fixableIds: { critical, high },
});
const report = (images, { app = 'demo', version = '1.0.0' } = {}) => ({
  bundle: { app, ref: `ghcr.io/try-hola/${app}:${version}`, version, digest: D('b') },
  result: {
    db: { ref: `mirror.gcr.io/aquasec/trivy-db@${D('c')}`, updatedAt: '2026-12-28T00:00:00Z' },
    scannedAt: '2026-12-28T03:40:00Z',
    images,
  },
});
const issue = (state, extra = {}) => ({ number: 7, state, title: 'Supply-chain rescan: demo', ...extra });
const waiver = {
  id: 'CVE-2026-0001',
  repository: 'ghcr.io/example/app',
  reason: 'Upstream fix pending in the next minor release.',
  owner: '@pofallon',
  created: '2026-12-22',
  expires: '2027-01-21',
};
const run = (images, issues = [], waivers = []) => plan({ reports: [report(images)], waivers, issues, today: TODAY });
const actionsOf = (...args) => run(...args).map((a) => a.action);

test('a new finding creates one issue with the exact title', () => {
  const [a, ...rest] = run([image({ critical: ['CVE-2026-0001'] })]);
  assert.equal(rest.length, 0);
  assert.equal(a.action, 'create');
  assert.equal(a.title, 'Supply-chain rescan: demo');
  for (const part of ['1.0.0', D('b'), 'linux/amd64', 'CVE-2026-0001', 'trivy-db@', FOOTER])
    assert.ok(a.body.includes(part), part);
  assert.deepEqual(actionsOf([image({ high: ['CVE-2026-0002'] })]), ['create']);
});

test('an open issue is updated, a closed one reopened, a clean app closed', () => {
  const found = [image({ high: ['CVE-2026-0002'] })];
  assert.deepEqual(
    run(found, [issue('open')]).map((a) => [a.action, a.number]),
    [['update', 7]],
  );
  assert.deepEqual(actionsOf(found, [issue('closed')]), ['reopen']);
  assert.deepEqual(actionsOf([image()], [issue('open')]), ['close']);
  assert.deepEqual(actionsOf([image()], [issue('closed')]), []);
  assert.deepEqual(actionsOf([image()]), []);
});

test('another title, or a pull request, is not the tracking issue', () => {
  const found = [image({ high: ['CVE-2026-0002'] })];
  assert.deepEqual(actionsOf(found, [issue('open', { title: 'Supply-chain rescan: demo-2' })]), ['create']);
  assert.deepEqual(actionsOf(found, [issue('open', { pull_request: {} })]), ['create']);
});

test('waived-only and unfixed-only need no issue; an expired waiver waives nothing', () => {
  const critical = [image({ critical: ['CVE-2026-0001'] })];
  assert.deepEqual(actionsOf(critical, [], [waiver]), []);
  assert.deepEqual(actionsOf([image({ unfixed: 3 })]), []);
  assert.deepEqual(actionsOf(critical, [], [{ ...waiver, expires: '2026-12-27' }]), ['create']);
  // A waiver never hides a HIGH.
  const high = [image({ high: ['CVE-2026-0001'] })];
  assert.deepEqual(actionsOf(high, [], [waiver]), ['create']);
});

test('a reference that was not scanned never closes the issue', () => {
  const failed = {
    bundle: { app: 'demo', ref: 'r', version: '0.9.0', digest: D('d') },
    error: 'oras pull failed',
  };
  const actions = plan({ reports: [report([image()]), failed], waivers: [], issues: [issue('open')], today: TODAY });
  assert.deepEqual(actions, []);
});

test('several references of one app share one issue, and a long report is shortened', () => {
  const many = Array.from({ length: 900 }, (_, n) => `CVE-2026-${10000 + n}`);
  const images = Array.from({ length: 6 }, () => image({ high: many }));
  const reports = [report(images), report(images, { version: '1.1.0-rc.1' })];
  const [a, ...rest] = plan({ reports, waivers: [], issues: [], today: TODAY });
  assert.equal(rest.length, 0);
  assert.ok(a.body.includes('1.1.0-rc.1') && a.body.length <= 60_000 && a.body.endsWith(FOOTER));
  assert.match(issueBody(summarize([report([image({ high: many })])], [], TODAY)[0]), /and 860 more/);
});

test('apply writes bodies as files and only gh api calls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rescan-'));
  const actions = run([image({ critical: ['CVE-2026-0001'] })], [issue('open')]);
  const script = applyScript(actions, 'try-hola/apps', dir);
  assert.match(script, /gh api -X PATCH 'repos\/try-hola\/apps\/issues\/7' --input /);
  assert.doesNotMatch(script, /CVE-/);
  assert.match(JSON.parse(readFileSync(join(dir, 'action-0.json'), 'utf8')).body, /CVE-2026-0001/);
  assert.throws(() => applyScript(actions, 'a/b; true', dir), /bad repository/);
});

test('the CLI plans from a reports directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rescan-'));
  const sub = join(dir, 'reports', 'demo-1.0.0');
  mkdirSync(sub, { recursive: true });
  const r = report([image({ high: ['CVE-2026-0002'] })]);
  writeFileSync(join(sub, 'bundle.json'), JSON.stringify(r.bundle));
  writeFileSync(join(sub, 'scan-result.json'), JSON.stringify(r.result));
  writeFileSync(join(dir, 'issues.json'), '[]');
  const res = spawnSync(
    'node',
    [join(BIN, 'rescan-report.mjs'), '--reports', join(dir, 'reports'), '--issues', join(dir, 'issues.json')],
    { encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout)[0].action, 'create');
});

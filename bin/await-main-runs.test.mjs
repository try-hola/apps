import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { BUNDLE_PATHSPECS, blockers, runPhase } from './await-main-runs.mjs';

const BIN = dirname(fileURLToPath(import.meta.url));
const WORKFLOW = readFileSync(join(BIN, '..', '.github', 'workflows', 'build-and-publish.yml'), 'utf8');

/** The text of one top-level job, from its key to the next job's. */
function jobBlock(name) {
  const start = WORKFLOW.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `job ${name} not found`);
  const rest = WORKFLOW.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

const sha = (c) => c.repeat(40);
const run = (n, over = {}) => ({
  id: 1000 + n,
  run_number: n,
  event: 'push',
  head_branch: 'main',
  head_sha: sha(String(n % 10)),
  status: 'in_progress',
  ...over,
});
const job = (name, status = 'completed') => ({ name, status });
const published = [job('detect-changes'), job('build-and-publish (backrest)'), job('build-catalog', 'in_progress')];
const self = { id: 1765, runNumber: 765, event: 'push', sha: sha('5') };
const base = { self, branch: 'main', bundleCommit: null, isAncestor: () => true };

// The incident of 2026-12-23: 764 published three apps; 765 and 766 published nothing.
test('a run waits while an earlier run on main is still running (the 2026-12-23 race)', () => {
  const runs = [run(764), run(765), run(766)];
  const jobsByRunId = { 1766: [job('detect-changes'), job('build-and-publish', 'completed'), job('build-catalog')] };
  const waiting = blockers({ ...base, runs, jobsByRunId });
  assert.equal(waiting.length, 1);
  assert.match(waiting[0], /^run 764 .* is earlier and still in_progress$/);
  assert.deepEqual(
    blockers({ ...base, runs: [run(764, { status: 'completed' }), run(765), run(766)], jobsByRunId }),
    [],
  );
});

test('a run waits for a LATER run only while it publishes, never for its catalog job', () => {
  const s = { ...base, self: { ...self, id: 1764, runNumber: 764 } };
  const runs = [run(764), run(765)];
  assert.match(blockers({ ...s, runs, jobsByRunId: {} })[0], /run 765 .* is still publishing/);
  const publishing = [job('detect-changes'), job('build-and-publish (backrest)', 'in_progress')];
  assert.match(blockers({ ...s, runs, jobsByRunId: { 1765: publishing } })[0], /still publishing/);
  assert.deepEqual(blockers({ ...s, runs, jobsByRunId: { 1765: published } }), []);
});

test('the publish phase is over only once detect-changes, every leg and a listed catalog job say so', () => {
  assert.equal(runPhase(run(1, { status: 'completed' }), undefined), 'complete');
  assert.equal(runPhase(run(1), []), 'publishing');
  assert.equal(runPhase(run(1), [job('detect-changes', 'in_progress')]), 'publishing');
  // detect-changes done, matrix legs not created yet: the catalog job is not listed either.
  assert.equal(runPhase(run(1), [job('detect-changes')]), 'publishing');
  assert.equal(
    runPhase(run(1), [job('detect-changes'), job('build-and-publish', 'queued'), job('build-catalog', 'queued')]),
    'publishing',
  );
  assert.equal(runPhase(run(1), published), 'published');
  // A skipped matrix (nothing to publish) is completed too.
  assert.equal(
    runPhase(run(1), [job('detect-changes'), job('build-and-publish'), job('build-catalog', 'queued')]),
    'published',
  );
});

test('pull request runs and other branches never block the catalog', () => {
  const runs = [
    run(760, { event: 'pull_request' }),
    run(761, { head_branch: 'feat/x' }),
    run(762, { event: 'workflow_dispatch', status: 'queued' }),
  ];
  assert.equal(blockers({ ...base, runs }).length, 1);
  assert.match(blockers({ ...base, runs })[0], /run 762 \(workflow_dispatch/);
});

test('the newest bundle commit must be covered by a listed push run before generating', () => {
  const P = sha('a');
  const later = run(766, { head_sha: sha('b') });
  const ancestors = new Set([`${P} ${sha('b')}`]);
  const isAncestor = (a, b) => a === b || ancestors.has(`${a} ${b}`);
  const opts = { ...base, bundleCommit: P, isAncestor, jobsByRunId: { 1766: published } };
  // Merged after this run, and its run is not listed yet.
  assert.match(blockers({ ...opts, runs: [] })[0], /^aaaaaaa changes a bundle and no push run for it is listed yet$/);
  // Its push run is listed (and has published).
  assert.deepEqual(blockers({ ...opts, runs: [later] }), []);
  // A dispatch run on the same commit publishes only what it was asked to: it does not cover it.
  assert.equal(blockers({ ...opts, runs: [run(766, { event: 'workflow_dispatch', head_sha: P })] }).length, 1);
  // This run's own push covers it.
  assert.deepEqual(blockers({ ...opts, self: { ...self, sha: P }, runs: [] }), []);
  // A commit GitHub will never run for cannot be waited for; the held-out check decides.
  assert.deepEqual(blockers({ ...opts, runs: [], skipsCi: () => true }), []);
});

test('the bundle pathspecs pick the newest commit that changes a published file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'await-main-runs-'));
  const git = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '--quiet');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'user.name', 't');
  const commit = (path, msg) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), msg);
    git('add', '.');
    git('commit', '--quiet', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  commit('src/app/package.json', 'version');
  const layer = commit('src/app/src/compose.yaml', 'compose');
  commit('src/app/README.md', 'readme');
  commit('catalog.json', 'catalog [skip ci]');
  assert.equal(git('log', '-1', '--format=%H', 'HEAD', '--', ...BUNDLE_PATHSPECS), layer);
});

test('build-catalog waits for the other main runs instead of joining a concurrency group', () => {
  const catalog = jobBlock('build-catalog');
  // No group anywhere: one would cancel a waiting catalog job (and its scan summaries),
  // or a waiting run (and its publish).
  assert.doesNotMatch(WORKFLOW, /^\s*concurrency:/m);
  assert.match(catalog, /\n {6}actions: read\n/);
  assert.match(catalog, /fetch-depth: 0/);
  const order = [
    'node bin/await-main-runs.mjs --timeout-minutes 60',
    'git checkout --quiet --detach "$HEAD_SHA"',
    'run: ./bin/build-catalog.sh "$OWNER"',
    'name: Commit catalog.json and qualification records if changed',
    'name: Fail on versions that are not published',
  ].map((needle) => {
    const at = catalog.indexOf(needle);
    assert.notEqual(at, -1, `missing in build-catalog: ${needle}`);
    return at;
  });
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  assert.match(catalog, /HEAD_SHA: \$\{\{ steps\.await\.outputs\.head \}\}/);
  assert.match(catalog, /timeout-minutes: 90/);
});

test('the held-out check is unchanged: a version that is not published still fails the job', () => {
  const catalog = jobBlock('build-catalog');
  assert.match(catalog, /CATALOG_PRERELEASES: require/);
  assert.match(catalog, /CATALOG_HELD_OUT: \$\{\{ runner\.temp \}\}\/held\.txt/);
  const held = catalog.slice(catalog.indexOf('name: Fail on versions that are not published'));
  assert.match(held, /if: \$\{\{ !cancelled\(\) && steps\.await\.outcome == 'success' \}\}/);
  assert.match(held, /\[ -s "\$HELD" \] \|\| exit 0/);
  assert.match(held, /::error title=Not in the catalog::\$line/);
  assert.match(held, /done < "\$HELD"\n\s+exit 1\n/);
});

test('each push publishes its own before..after range, so no run may be dropped', () => {
  const detect = jobBlock('detect-changes');
  assert.match(detect, /PUSH_BEFORE: \$\{\{ github\.event\.before \}\}/);
  assert.match(detect, /git diff --name-only "\$BASE_SHA" "\$HEAD_SHA"/);
  assert.doesNotMatch(jobBlock('build-and-publish'), /concurrency:/);
});

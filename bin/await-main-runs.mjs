#!/usr/bin/env node
// Wait, before the catalog is regenerated on main, until no other run of this workflow
// on main can still change what bin/build-catalog.sh is about to read (docs/publishing-trust.md,
// "Concurrent merges to main"). Run by the `build-catalog` job of build-and-publish.yml.
//
// Two conditions, for every other push / workflow_dispatch run of the workflow on the branch:
//
//   an EARLIER run (lower run number)  has COMPLETED. Catalog regenerations therefore run
//                                      one at a time, in run order, and none is ever
//                                      cancelled (a `concurrency` group would drop a
//                                      waiting one, and with it the scan summaries that
//                                      only its own run can record).
//   a LATER run                        has finished PUBLISHING: its detect-changes and
//                                      build-and-publish jobs are complete and its
//                                      build-catalog job exists (which it does only once
//                                      every publish leg it needs has finished). Never
//                                      its catalog job: that one waits for this run.
//
// An earlier run never waits for a later run's catalog job, so the waits cannot form a
// cycle. On top of that, the newest commit on the branch that changes a bundle
// (src/<app>/package.json or src/<app>/src/**) must be covered by a push run listed here
// (or by this one, when this run is a push), so a merge whose run GitHub has not created
// yet cannot slip past the check: its version would otherwise be looked up before its
// publish started.
//
// When every condition holds, the commit the branch was at is written as `head=<sha>` to
// $GITHUB_OUTPUT and the catalog is generated from exactly that commit: anything that
// lands later has a later run, which regenerates after this one. When they do not hold
// within the bound, the script exits 1 naming what it waited for. It never skips the
// check and never decides that a missing version is "probably still publishing": once it
// returns, a version that is not in the registry is held back and fails the job as before.
//
// Usage: node bin/await-main-runs.mjs [--timeout-minutes 60] [--interval-seconds 20]
// Env (set by GitHub Actions): GH_TOKEN, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID,
//   GITHUB_RUN_NUMBER, GITHUB_EVENT_NAME, GITHUB_SHA, GITHUB_REF, GITHUB_OUTPUT.

import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The jobs whose completion means a run has published everything it will. */
export const PUBLISH_JOB_RE = /^(detect-changes|build-and-publish)( \(.*\))?$/;
export const CATALOG_JOB = 'build-catalog';
/** What a bundle is made of (the paths detect-changes counts). */
export const BUNDLE_PATHSPECS = [':(glob)src/*/package.json', ':(glob)src/*/src/**'];
const SKIP_CI_RE = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/i;

/** Runs that can publish to, or regenerate, the catalog of `branch`: pull requests never do. */
export function branchRuns(runs, branch) {
  return runs.filter((r) => r.head_branch === branch && (r.event === 'push' || r.event === 'workflow_dispatch'));
}

/** `complete`, `publishing`, or `published` (publish phase over, catalog job pending or running). Pure. */
export function runPhase(run, jobs) {
  if (run.status === 'completed') return 'complete';
  if (!jobs) return 'publishing';
  const publishJobs = jobs.filter((j) => PUBLISH_JOB_RE.test(j.name));
  if (!publishJobs.some((j) => j.name === 'detect-changes')) return 'publishing';
  if (publishJobs.some((j) => j.status !== 'completed')) return 'publishing';
  if (!jobs.some((j) => j.name === CATALOG_JOB)) return 'publishing';
  return 'published';
}

/**
 * What this run still has to wait for: one line per blocking run, or for an
 * uncovered bundle commit. Pure; `jobsByRunId` holds the jobs of the later runs
 * that are not completed, and `isAncestor(a, b)` says whether a is b or an ancestor.
 */
export function blockers({ runs, jobsByRunId = {}, self, branch, bundleCommit, isAncestor, skipsCi = () => false }) {
  const out = [];
  const others = branchRuns(runs, branch).filter((r) => r.id !== self.id);
  for (const run of others.sort((a, b) => a.run_number - b.run_number)) {
    const label = `run ${run.run_number} (${run.event} of ${run.head_sha.slice(0, 7)}, ${run.html_url ?? run.id})`;
    if (run.run_number < self.runNumber) {
      if (run.status !== 'completed') out.push(`${label} is earlier and still ${run.status}`);
    } else if (runPhase(run, jobsByRunId[run.id]) === 'publishing') {
      out.push(`${label} is still publishing`);
    }
  }
  if (bundleCommit && !skipsCi(bundleCommit)) {
    const covered =
      (self.event === 'push' && isAncestor(bundleCommit, self.sha)) ||
      others.some((r) => r.event === 'push' && isAncestor(bundleCommit, r.head_sha));
    if (!covered) out.push(`${bundleCommit.slice(0, 7)} changes a bundle and no push run for it is listed yet`);
  }
  return out;
}

function git(...args) {
  return spawnSync('git', args, { encoding: 'utf8' });
}

function gitOut(...args) {
  const r = git(...args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

async function api(path) {
  const base = process.env.GITHUB_API_URL || 'https://api.github.com';
  const res = await fetch(`${base}${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${process.env.GH_TOKEN}`,
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function need(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (this script runs in the build-catalog job)`);
  return v;
}

function parseArgs(argv) {
  const opts = { timeoutMinutes: 60, intervalSeconds: 20 };
  for (let i = 0; i < argv.length; i++) {
    const value = Number(argv[i + 1]);
    if (argv[i] === '--timeout-minutes' && value > 0) opts.timeoutMinutes = value;
    else if (argv[i] === '--interval-seconds' && value > 0) opts.intervalSeconds = value;
    else throw new Error(`unknown or invalid argument: ${argv[i]} ${argv[i + 1] ?? ''}`);
    i++;
  }
  return opts;
}

async function main() {
  const { timeoutMinutes, intervalSeconds } = parseArgs(process.argv.slice(2));
  need('GH_TOKEN');
  const repo = need('GITHUB_REPOSITORY');
  const ref = need('GITHUB_REF');
  if (!ref.startsWith('refs/heads/')) throw new Error(`${ref} is not a branch`);
  const branch = ref.slice('refs/heads/'.length);
  const self = {
    id: Number(need('GITHUB_RUN_ID')),
    runNumber: Number(need('GITHUB_RUN_NUMBER')),
    event: need('GITHUB_EVENT_NAME'),
    sha: need('GITHUB_SHA'),
  };
  const { workflow_id: workflowId } = await api(`/repos/${repo}/actions/runs/${self.id}`);
  const isAncestor = (a, b) => git('merge-base', '--is-ancestor', a, b).status === 0;
  const skipsCi = (sha) => SKIP_CI_RE.test(gitOut('log', '-1', '--format=%B', sha));
  const deadline = Date.now() + timeoutMinutes * 60_000;

  const poll = async () => {
    gitOut('fetch', '--quiet', 'origin', branch);
    const head = gitOut('rev-parse', `origin/${branch}`);
    const bundleCommit = gitOut('log', '-1', '--format=%H', head, '--', ...BUNDLE_PATHSPECS) || null;
    const q = new URLSearchParams({ branch, per_page: '100', exclude_pull_requests: 'true' });
    const { workflow_runs: runs } = await api(`/repos/${repo}/actions/workflows/${workflowId}/runs?${q}`);
    const jobsByRunId = {};
    for (const run of branchRuns(runs, branch)) {
      if (run.id === self.id || run.run_number < self.runNumber || run.status === 'completed') continue;
      jobsByRunId[run.id] = (await api(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`)).jobs;
    }
    return { waiting: blockers({ runs, jobsByRunId, self, branch, bundleCommit, isAncestor, skipsCi }), head };
  };

  for (;;) {
    // The branch first, then the runs: a commit read here was pushed before the
    // listing, so its run is either listed or caught by the coverage check. A failed
    // poll (the API, the fetch) counts as still waiting, never as clear.
    let waiting;
    let head;
    try {
      ({ waiting, head } = await poll());
    } catch (err) {
      waiting = [`the check itself failed: ${err.message}`];
    }
    if (waiting.length === 0) {
      console.log(`No other run on ${branch} is publishing or regenerating; generating from ${head}`);
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `head=${head}\n`);
      return;
    }
    if (Date.now() >= deadline) {
      for (const line of waiting) console.log(`::error title=Still in flight::${line}`);
      console.log(
        `::error::gave up after ${timeoutMinutes} minutes waiting for the runs above; the catalog was not ` +
          `regenerated by this run. Once they finish, use "Re-run failed jobs" on this run so its scan ` +
          `summaries are recorded (docs/publishing-trust.md, "Concurrent merges to main").`,
      );
      process.exit(1);
    }
    console.log(`Waiting ${intervalSeconds}s for:\n  ${waiting.join('\n  ')}`);
    await new Promise((r) => setTimeout(r, intervalSeconds * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.log(`::error::${err.message}`);
    process.exit(1);
  });
}

#!/usr/bin/env node
// Turn a weekly rescan into tracking-issue actions (try-hola/hola spec 023,
// research R12): one issue per app, updated in place, closed when the app is
// clean. A pure planner; it never changes a bundle, a tag or the catalog.
//
// Usage:
//   node bin/rescan-report.mjs --reports <dir> --issues <gh api json> [--waivers <file>]
//        [--today <date>] [--repo owner/name --apply <dir>]
//
// <dir> holds one directory per catalog reference with bundle.json
// {app, ref, version, digest} and scan-result.json (from
// `supply-chain-scan.mjs --report-only`) or error.json {reason}. --apply writes
// each request body and an apply.sh of `gh api` calls under <dir>; it runs nothing.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { repositoryOf } from './lib/bundle-images.mjs';
import { isWaived } from './scan-gate.mjs';
import { checkWaivers, today as utcToday, WAIVERS_PATH } from './validate-waivers.mjs';

export const LABEL = 'supply-chain-rescan';
export const titleOf = (app) => `Supply-chain rescan: ${app}`;
export const FOOTER =
  'This is an automated report of known advisories in pinned third-party images. ' +
  'Published bundles are not changed by this report.';
const MAX_BODY = 60_000;
const MAX_IDS = 40;

/** Per app: what is unwaived, what is waived, and whether every reference was scanned. */
export function summarize(reports, waivers, now) {
  const apps = new Map();
  for (const r of reports) {
    const { app, version, digest } = r.bundle;
    if (!apps.has(app)) apps.set(app, { app, refs: [], incomplete: [], findings: 0, waived: 0 });
    const a = apps.get(app);
    if (!r.result) {
      a.incomplete.push({ version, digest, reason: r.error ?? 'not scanned' });
      continue;
    }
    const images = r.result.images.map((i) => {
      const repository = repositoryOf(i.ref);
      const critical = i.fixableIds.critical.filter((id) => !isWaived(waivers, id, repository, now));
      const waived = i.fixableIds.critical.length - critical.length;
      a.findings += critical.length + i.fixableIds.high.length;
      a.waived += waived;
      return {
        service: i.service,
        image: i.ref.split('@')[0],
        platform: i.platform,
        critical,
        high: i.fixableIds.high,
        waived,
        unfixedCritical: i.counts.critical - i.fixable.critical,
      };
    });
    a.refs.push({ version, digest, db: r.result.db, scannedAt: r.result.scannedAt, images });
  }
  return [...apps.values()].sort((x, y) => (x.app < y.app ? -1 : 1));
}

function cell(ids, max) {
  if (!ids.length) return '0';
  if (max === 0) return String(ids.length);
  const shown = ids.slice(0, max).join(', ');
  return `${ids.length}: ${shown}${ids.length > max ? `, and ${ids.length - max} more` : ''}`;
}

export function issueBody(a, maxIds = MAX_IDS) {
  const lines = [
    a.findings
      ? `Unwaived fixable CRITICAL or HIGH advisories in the images \`${a.app}\` pins.`
      : 'No unwaived fixable CRITICAL or HIGH advisories in this scan.',
    '',
  ];
  for (const r of a.refs) {
    lines.push(
      `### ${a.app} ${r.version}`,
      '',
      `Bundle digest \`${r.digest}\`, database \`${r.db.ref}\` (${r.db.updatedAt}), scanned ${r.scannedAt}.`,
      '',
      '| Image | Platform | Fixable CRITICAL | Fixable HIGH | CRITICAL without a fix | Waived |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const i of r.images)
      lines.push(
        `| ${i.service}: \`${i.image}\` | ${i.platform} | ${cell(i.critical, maxIds)} | ${cell(i.high, maxIds)} | ` +
          `${i.unfixedCritical} | ${i.waived} |`,
      );
    lines.push('');
  }
  for (const r of a.incomplete)
    lines.push(`Not scanned this run: ${a.app} ${r.version} (\`${r.digest ?? 'no digest'}\`).`, '');
  lines.push(FOOTER);
  const body = lines.join('\n');
  if (body.length <= MAX_BODY) return body;
  if (maxIds > 0) return issueBody(a, 0);
  return `${body.slice(0, MAX_BODY - FOOTER.length - 40)}\n\n(truncated)\n\n${FOOTER}`;
}

/**
 * @param issues the repository's issues carrying the label, any state (gh api shape)
 * @returns [{action: 'create'|'update'|'close'|'reopen', app, number?, title, body}]
 */
export function plan({ reports, waivers, issues, today = utcToday() }) {
  const actions = [];
  for (const a of summarize(reports, waivers, today)) {
    const title = titleOf(a.app);
    const same = issues.filter((i) => i.title === title && !i.pull_request).sort((x, y) => x.number - y.number);
    const issue = same.find((i) => i.state === 'open') ?? same[0];
    const make = (action) => actions.push({ action, app: a.app, number: issue?.number, title, body: issueBody(a) });
    if (a.findings) make(!issue ? 'create' : issue.state === 'open' ? 'update' : 'reopen');
    // A reference that was not scanned is unknown, not clean.
    else if (issue?.state === 'open' && !a.incomplete.length) make('close');
  }
  return actions;
}

export function loadReports(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'bundle.json')))
    .map((d) => {
      const read = (f) =>
        existsSync(join(dir, d.name, f)) ? JSON.parse(readFileSync(join(dir, d.name, f), 'utf8')) : undefined;
      return { bundle: read('bundle.json'), result: read('scan-result.json'), error: read('error.json')?.reason };
    });
}

const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Request bodies plus a shell script of `gh api` calls; returns the script. */
export function applyScript(actions, repo, dir) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`bad repository "${repo}"`);
  mkdirSync(dir, { recursive: true });
  const lines = ['#!/usr/bin/env bash', 'set -euo pipefail'];
  actions.forEach((a, n) => {
    const request = {
      create: { title: a.title, body: a.body, labels: [LABEL] },
      update: { body: a.body },
      reopen: { body: a.body, state: 'open' },
      close: { body: a.body, state: 'closed', state_reason: 'completed' },
    }[a.action];
    const file = join(dir, `action-${n}.json`);
    writeFileSync(file, `${JSON.stringify(request)}\n`);
    const [method, path] =
      a.action === 'create' ? ['POST', `repos/${repo}/issues`] : ['PATCH', `repos/${repo}/issues/${Number(a.number)}`];
    lines.push(`gh api -X ${method} ${quote(path)} --input ${quote(file)} > /dev/null`);
    lines.push(`echo ${quote(`${a.action}: ${a.title}`)}`);
  });
  const script = `${lines.join('\n')}\n`;
  writeFileSync(join(dir, 'apply.sh'), script);
  return script;
}

function main() {
  const argv = process.argv.slice(2);
  const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const dir = opt('--reports');
  const issuesFile = opt('--issues');
  if (!dir || !issuesFile) throw new Error('usage: rescan-report.mjs --reports <dir> --issues <file> […]');
  const now = opt('--today') ?? utcToday();
  const doc = JSON.parse(readFileSync(resolve(opt('--waivers') ?? WAIVERS_PATH), 'utf8'));
  // An invalid or expired entry waives nothing; the rescan job fails on it separately.
  const waivers = (doc.waivers ?? []).filter((w) => checkWaivers({ waivers: [w] }, now).length === 0);
  const reports = loadReports(resolve(dir));
  if (!reports.length) throw new Error(`no reports under ${dir}`);
  const actions = plan({ reports, waivers, issues: JSON.parse(readFileSync(issuesFile, 'utf8')), today: now });
  if (opt('--apply')) applyScript(actions, opt('--repo') ?? '', resolve(opt('--apply')));
  console.log(
    JSON.stringify(
      actions.map(({ body: _body, ...a }) => a),
      null,
      2,
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();

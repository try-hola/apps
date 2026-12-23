#!/usr/bin/env node
// Validate security/waivers.json (try-hola/hola spec 023, docs/publishing-trust.md).
//
// A waiver excepts ONE advisory id for ONE image repository, with a reason, an
// owner and an expiry at most 90 days after it was created. An expired entry
// fails every run that reads the file, whether or not its advisory is still
// reported. Exit 0 valid, 1 invalid (every problem named).
//
// Usage: node bin/validate-waivers.mjs [--file <path>] [--today YYYY-MM-DD]

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const WAIVERS_PATH = join(REPO_ROOT, 'security', 'waivers.json');
const SCHEMA_PATH = join(REPO_ROOT, 'schemas', 'waivers.schema.json');
export const MAX_DAYS = 90;

export const ADVISORY_RE = /^(CVE-\d{4}-\d{4,}|GHSA(-[23456789cfghjmpqrvwx]{4}){3})$/;
const REPOSITORY_RE = /^([a-z0-9-]+(\.[a-z0-9-]+)+|localhost)(:\d+)?(\/[a-z0-9]+([._-]+[a-z0-9]+)*)+$/;
const OWNER_RE = /^@[A-Za-z0-9][A-Za-z0-9-]{0,38}(\/[A-Za-z0-9-]+)?$/;
const KEYS = ['id', 'repository', 'reason', 'owner', 'created', 'expires', 'issue', 'notAffected'];
// The VEX "not affected" justifications (try-hola/hola spec 024, owner decision 2):
// a waiver naming one says the finding cannot affect the app, so Hola never warns
// that a newer version fixes it or that it is known exploited. The fixed vocabulary
// is the one Hola's coercer accepts in the attested scan summary.
export const NOT_AFFECTED = [
  'component_not_present',
  'vulnerable_code_not_present',
  'vulnerable_code_not_in_execute_path',
  'vulnerable_code_cannot_be_controlled_by_adversary',
  'inline_mitigations_already_exist',
];
// The reason and issue are copied into the attested scan summary (hola
// contracts/scan-summary.md amendment A1), so they follow the rules Hola's
// coercer enforces there: a summary breaking them is refused at install.
// eslint-disable-next-line no-control-regex
export const REASON_RE = /^[^\u0000-\u001f\u007f-\u009f]{20,500}$/u;
export const ISSUE_RE = /^https:\/\/github\.com\/try-hola\/[!-~]+$/;
export const ISSUE_MAX = 200;

export const today = () => new Date().toISOString().slice(0, 10);

/** UTC day number of a real YYYY-MM-DD date, else undefined. */
function day(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const t = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== date) return undefined;
  return t / 86_400_000;
}

/** Every rule of the waiver file; returns the problems (empty = valid). */
export function checkWaivers(doc, now = today()) {
  const errors = [];
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.waivers)) return ['the file must be {"waivers": [...]}'];
  for (const key of Object.keys(doc)) if (key !== 'waivers') errors.push(`unexpected top-level key "${key}"`);
  const seen = new Set();
  doc.waivers.forEach((w, i) => {
    const name = `waiver ${i} (${w?.id ?? '?'} ${w?.repository ?? '?'})`;
    const err = (m) => errors.push(`${name}: ${m}`);
    for (const key of Object.keys(w ?? {})) if (!KEYS.includes(key)) err(`unexpected key "${key}"`);
    if (!ADVISORY_RE.test(w?.id ?? '')) err('id must be one exact CVE or GHSA id (no wildcard, range or prefix)');
    if (!REPOSITORY_RE.test(w?.repository ?? ''))
      err('repository must be one image repository written with its registry host (no tag, digest or wildcard)');
    if (typeof w?.reason !== 'string' || w.reason.trim().length < 20) err('reason must be at least 20 characters');
    else if (!REASON_RE.test(w.reason))
      err('reason must be at most 500 characters, on one line, without control characters');
    if (!OWNER_RE.test(w?.owner ?? '')) err('owner must be a GitHub handle (@name)');
    if (
      w?.issue !== undefined &&
      (typeof w.issue !== 'string' || !ISSUE_RE.test(w.issue) || w.issue.length > ISSUE_MAX)
    )
      err(`issue must be a https://github.com/try-hola/ URL of at most ${ISSUE_MAX} characters, without spaces`);
    if (w?.notAffected !== undefined && !NOT_AFFECTED.includes(w.notAffected))
      err(`notAffected must be one of: ${NOT_AFFECTED.join(', ')}`);
    const created = day(w?.created);
    const expires = day(w?.expires);
    if (created === undefined) err('created must be a YYYY-MM-DD date');
    if (expires === undefined) err('expires must be a YYYY-MM-DD date');
    if (created !== undefined && created > day(now)) err(`created ${w.created} is in the future`);
    if (created !== undefined && expires !== undefined) {
      if (expires <= created) err('expires must be after created');
      if (expires - created > MAX_DAYS) err(`expires is more than ${MAX_DAYS} days after created`);
    }
    if (expires !== undefined && expires < day(now))
      err(`expired on ${w.expires}: remove it, or replace it after review`);
    const key = `${w?.id}\n${w?.repository}`;
    if (seen.has(key)) err('duplicate (id, repository)');
    seen.add(key);
  });
  return errors;
}

/** Read and check the file; throws naming every problem. */
export function loadWaivers(path = WAIVERS_PATH, now = today()) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const errors = checkWaivers(doc, now);
  if (errors.length) throw new Error(`${path} is not valid:\n  ${errors.join('\n  ')}`);
  return doc.waivers;
}

function main() {
  const argv = process.argv.slice(2);
  const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const file = resolve(opt('--file') ?? WAIVERS_PATH);
  const errors = [];
  try {
    errors.push(...checkWaivers(JSON.parse(readFileSync(file, 'utf8')), opt('--today') ?? today()));
  } catch (e) {
    errors.push(e.message);
  }
  const schema = spawnSync(
    'npx',
    ['--yes', 'ajv-cli', 'validate', '-s', SCHEMA_PATH, '-d', file, '--spec=draft2020', '--strict=false'],
    { encoding: 'utf8' },
  );
  if (schema.status !== 0) errors.push(`schema: ${`${schema.stdout ?? ''}${schema.stderr ?? ''}`.trim()}`);
  for (const e of errors) console.error(`FAIL ${e}`);
  if (errors.length === 0) console.log(`OK   ${file}`);
  process.exitCode = errors.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();

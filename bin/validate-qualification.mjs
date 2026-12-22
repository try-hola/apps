#!/usr/bin/env node
// Validate the catalog's qualification records (try-hola/hola spec 017).
//
// Every app the catalog advertises has a record at qualification/<app>.json that
// says how well the app is known to work: a declared level (verified, community,
// experimental), the limitations behind it, and dated runs with a status for
// every case. The JSON Schema (schemas/qualification.schema.json) checks shape;
// this script checks what a schema cannot: that a record never claims more than
// its evidence, and that what it says about the bundle matches the bundle.
//
// Usage:
//   node bin/validate-qualification.mjs                     # one record per src/<app> bundle, each vs its bundle
//   node bin/validate-qualification.mjs --record <file> --bundle <dir>
//                                                           # one record vs one bundle (the sample)
//   node bin/validate-qualification.mjs --today 2026-12-15  # pin "today" (tests)
//
// Exit 1 on any error; warnings never fail. Criteria: docs/qualification.md.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { backupParticipations, databaseServices, composeServiceImages } from './validate-manifest.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(SCRIPT_DIR);
const SCHEMA_PATH = join(REPO_ROOT, 'schemas', 'qualification.schema.json');
const SUMMARY_SCHEMA_PATH = join(REPO_ROOT, 'schemas', 'scan-summary.schema.json');
const SUMMARY_SCHEMA_ID = 'https://github.com/try-hola/apps/schemas/scan-summary.v1.json';

export const CASES = [
  'anonymous-pull',
  'image-pins',
  'install',
  'ingress',
  'auth',
  'initialization',
  'persistence-restart',
  'upgrade',
  'uninstall-reinstall',
  'backup',
  'restore',
  'privileges',
  'resources',
  'architecture',
  'documentation',
];

/** The eight apps the launch narrative leans on (readiness task 28). */
export const FLAGSHIP = ['gitea', 'immich', 'paperless-ngx', 'mealie', 'backrest', 'homepage', 'dozzle', 'omnigraph'];
const FLAGSHIP_AREAS = ['persistence', 'backup-restore', 'auth', 'upgrade'];

/**
 * Companion images that move only with a primary: upstream pins one exact
 * companion per primary release. A bundle running the primary must record the
 * pin, so a bump of either is checked against upstream's compose.
 */
export const LOCKSTEP = { 'ghcr.io/immich-app/immich-server': 'ghcr.io/immich-app/postgres' };

function runAjv(recordPath, schemaPath = SCHEMA_PATH) {
  const result = spawnSync(
    'npx',
    ['--yes', 'ajv-cli', 'validate', '-s', schemaPath, '-d', recordPath, '--spec=draft2020', '--strict=false'],
    { encoding: 'utf8' },
  );
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** A real calendar date (rejects 2026-02-30), as a UTC day number. */
export function dayNumber(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date ?? '');
  if (!m) return undefined;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(t);
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3]))
    return undefined;
  return Math.floor(t / 86_400_000);
}

/** Latest run by date; on a tie the later one in the array (runs are append-only). */
export function latestRun(runs) {
  let best;
  for (const run of runs ?? []) {
    if (!best || (dayNumber(run.date) ?? -1) >= (dayNumber(best.date) ?? -1)) best = run;
  }
  return best;
}

/**
 * Cases only a running Hola host can establish. A run made without one
 * (`registry-api`, `desk-review`) may record them, but never as `pass`: a
 * registry lookup or a reading of the files proves nothing about installing,
 * signing in, keeping data or restoring it (spec 017 clarifications).
 */
export const HOST_CASES = [
  'install',
  'ingress',
  'auth',
  'initialization',
  'persistence-restart',
  'upgrade',
  'uninstall-reinstall',
  'backup',
  'restore',
  'privileges',
  'resources',
];
const HOSTLESS_ENVIRONMENTS = ['registry-api', 'desk-review'];

/**
 * A named Hola release (`0.12.0`, `v0.12.0`, `cli-v0.12.0-rc.1`): the spellings a
 * Hola server can compare with its own (packages/shared holaMajorMinor). A run on
 * `local`, a branch or an unnamed build cannot carry Verified.
 */
export const HOLA_RELEASE_RE = /^(?:[a-z]+-)?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * A run that can carry Verified: on a real disposable host, against a recorded
 * digest and a named platform release, with every case pass or not-applicable.
 */
export function isQualifyingRun(run) {
  if (!run || run.environment?.kind !== 'vm') return false;
  if (!run.bundleDigest || !HOLA_RELEASE_RE.test(run.platform?.release ?? '') || !run.os || !run.arch) return false;
  return CASES.every((c) => ['pass', 'not-applicable'].includes(run.cases?.[c]?.status));
}

function imageRepo(ref) {
  const noDigest = ref.split('@')[0];
  const lastColon = noDigest.lastIndexOf(':');
  return lastColon > noDigest.lastIndexOf('/') ? noDigest.slice(0, lastColon) : noDigest;
}

/** The `security` block holds scan-summary.v1 minus `schema` and `gate`; check it as one. */
function checkSummaryShape(summary) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-summary-'));
  try {
    const file = join(dir, 'summary.json');
    const full = { schema: SUMMARY_SCHEMA_ID, ...summary, gate: { result: 'pass', blocking: [] } };
    writeFileSync(file, JSON.stringify(full));
    return runAjv(file, SUMMARY_SCHEMA_PATH);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The scan evidence the catalog bot wrote must describe this record's bundle. A
 * block for an older version is stale (warned: the next publish replaces it), so
 * its images and waivers are not compared with today's files.
 */
function checkSecurity(security, { version, images, waivers, err, warn }) {
  const { bundleVersion, bundleDigest, summary } = security;
  const shape = checkSummaryShape(summary ?? {});
  if (!shape.ok) {
    err(`security.summary is not a scan summary\n${shape.output}`);
    return;
  }
  if (summary.bundle.version !== bundleVersion || summary.bundle.digest !== bundleDigest)
    err('security.summary.bundle does not name security.bundleVersion and bundleDigest');
  if (version !== undefined && bundleVersion !== version) {
    warn(`stale security summary: it describes ${bundleVersion}, the bundle is ${version}`);
    return;
  }
  const scanned = [...new Set(summary.images.map((i) => i.ref))].sort();
  const pinned = [...new Set(images)].sort();
  if (JSON.stringify(scanned) !== JSON.stringify(pinned)) {
    err(`security.summary covers ${JSON.stringify(scanned)} but the compose pins ${JSON.stringify(pinned)}`);
  }
  for (const w of summary.waivers) {
    if (!waivers.some((x) => x.id === w.id && x.repository === w.repository))
      err(`security.summary lists waiver ${w.id} for ${w.repository}, which is not in security/waivers.json`);
  }
}

/**
 * Check one record. `bundleDir` holds package.json + src/{compose.yaml,manifest.json}.
 * Returns { errors, warnings }, each message prefixed with the app.
 */
export function checkRecord(record, { file, bundleDir, today, renovate, waivers = [] }) {
  const errors = [];
  const warnings = [];
  const app = record?.app ?? basename(file ?? '', '.json');
  const err = (m) => errors.push(`${app}: ${m}`);
  const warn = (m) => warnings.push(`${app}: ${m}`);

  if (file && basename(file) !== 'qualification.json' && basename(file, '.json') !== record.app) {
    err(`record app "${record.app}" does not match its file name ${basename(file)}`);
  }

  const limitationIds = new Set();
  for (const l of record.limitations ?? []) {
    if (limitationIds.has(l.id)) err(`limitation id "${l.id}" is used twice`);
    limitationIds.add(l.id);
  }
  const blocking = (record.limitations ?? []).filter((l) => l.severity === 'blocking');

  // --- dates --------------------------------------------------------------
  const checkDate = (where, date) => {
    const n = dayNumber(date);
    if (n === undefined) err(`${where}: "${date}" is not a real calendar date (YYYY-MM-DD)`);
    else if (today !== undefined && n > today + 1) err(`${where}: ${date} is in the future`);
  };

  // --- runs and cases -----------------------------------------------------
  const runIds = new Set();
  for (const run of record.runs ?? []) {
    const where = `run ${run.id}`;
    if (runIds.has(run.id)) err(`${where}: run id is used twice`);
    runIds.add(run.id);
    checkDate(where, run.date);
    if (run.bundleDigest === null && !run.bundleDigestReason)
      err(`${where}: bundleDigest is null without bundleDigestReason`);
    if (run.platform && run.platform.release === null && !run.platform.reason)
      err(`${where}: platform.release is null without platform.reason`);
    for (const c of CASES) {
      const res = run.cases?.[c];
      if (!res) {
        err(`${where}: case "${c}" has no status`);
        continue;
      }
      if (res.status !== 'pass' && !(res.reason ?? '').trim())
        err(`${where}/${c}: status "${res.status}" needs a reason`);
      if (res.status === 'fail' && !res.limitation && !(res.issues ?? []).length) {
        err(`${where}/${c}: a failed case must name a limitation or an issue`);
      }
      if (res.limitation && !limitationIds.has(res.limitation))
        err(`${where}/${c}: names unknown limitation "${res.limitation}"`);
      if (res.status === 'pass' && run.environment?.kind === 'dry-run')
        err(`${where}/${c}: a dry run cannot pass a case`);
      if (res.status === 'pass' && HOSTLESS_ENVIRONMENTS.includes(run.environment?.kind) && HOST_CASES.includes(c)) {
        err(`${where}/${c}: a ${run.environment.kind} run cannot pass a case that needs a running Hola host`);
      }
    }
  }

  // --- scenarios ----------------------------------------------------------
  for (const s of record.scenarios ?? []) {
    const where = `scenario ${s.id}`;
    checkDate(where, s.date);
    if (s.status !== 'pass' && !(s.reason ?? '').trim()) err(`${where}: status "${s.status}" needs a reason`);
    if (s.status === 'fail' && !s.limitation && !(s.issues ?? []).length)
      err(`${where}: a failed scenario must name a limitation or an issue`);
    if (s.limitation && !limitationIds.has(s.limitation)) err(`${where}: names unknown limitation "${s.limitation}"`);
    if (s.status === 'pass' && s.dependsOn && !s.dependencyEvidence) {
      err(`${where}: depends on readiness task ${s.dependsOn} and cannot pass without dependencyEvidence`);
    }
  }

  // --- flagship -----------------------------------------------------------
  const shouldBeFlagship = FLAGSHIP.includes(record.app);
  if (bundleDir && file && basename(file) !== 'qualification.json') {
    if (record.flagship !== shouldBeFlagship)
      err(`flagship must be ${shouldBeFlagship} (flagship apps: ${FLAGSHIP.join(', ')})`);
  }
  if (record.flagship) {
    const areas = new Set((record.scenarios ?? []).map((s) => s.area));
    for (const a of FLAGSHIP_AREAS) if (!areas.has(a)) err(`flagship record has no "${a}" scenario`);
  }

  // --- levels -------------------------------------------------------------
  const latest = latestRun(record.runs);
  const latestFailed = latest ? CASES.some((c) => latest.cases?.[c]?.status === 'fail') : false;
  const qualifying = (record.runs ?? []).filter(isQualifyingRun);
  if (record.level === 'verified') {
    if (qualifying.length === 0)
      err(
        'level "verified" needs a qualifying run: environment vm, digest, platform release, os, arch, and every case pass or not-applicable',
      );
    if ((record.scenarios ?? []).some((s) => s.status !== 'pass')) err('level "verified" needs every scenario to pass');
    if (latestFailed) err(`level "verified" but the latest run (${latest.id}) has a failed case`);
  }
  // The level is the weakest that applies: a fail in the latest run is Experimental.
  if (latestFailed && record.level === 'community') {
    err(`the latest run (${latest.id}) has a failed case, so the level must be "experimental", not "community"`);
  }
  if (blocking.length > 0 && record.level !== 'experimental') {
    err(
      `a blocking limitation (${blocking.map((l) => l.id).join(', ')}) means the level must be "experimental", not "${record.level}"`,
    );
  }
  // Experimental means "known to break in a way an operator will hit": an
  // informational limitation alone does not say why (try-hola/apps#257).
  const breaking = (record.limitations ?? []).filter((l) => l.severity !== 'informational');
  if (record.level === 'experimental' && breaking.length === 0 && !latestFailed) {
    err('level "experimental" needs a degraded or blocking limitation or a failed case in the latest run to say why');
  }

  // --- upgrade audit ------------------------------------------------------
  const ua = record.upgradeAudit ?? {};
  if (
    (ua.metadata === 'partial' || ua.metadata === 'missing') &&
    !(ua.issues ?? []).length &&
    !(ua.notes ?? '').trim()
  ) {
    err(`upgradeAudit.metadata "${ua.metadata}" needs notes or issues explaining the gap`);
  }

  // --- against the bundle -------------------------------------------------
  if (bundleDir) {
    const pkgPath = join(bundleDir, 'package.json');
    const manifestPath = join(bundleDir, 'src', 'manifest.json');
    const composePath = join(bundleDir, 'src', 'compose.yaml');
    if (!existsSync(manifestPath) || !existsSync(composePath)) {
      err(`bundle ${bundleDir} has no src/manifest.json or src/compose.yaml`);
    } else {
      const manifest = readJson(manifestPath);
      const compose = readFileSync(composePath, 'utf8');
      const version = existsSync(pkgPath) ? readJson(pkgPath).version : undefined;

      const accepts = Array.isArray(manifest.accepts) && manifest.accepts.includes('backup@1');
      const bc = record.backupCoverage ?? {};
      if (bc.accepts !== accepts)
        err(
          `backupCoverage.accepts is ${bc.accepts} but the manifest ${accepts ? 'accepts' : 'does not accept'} backup@1`,
        );
      const hooked = [
        ...new Set(
          backupParticipations(manifest.backup)
            .map((p) => p.preHook?.service)
            .filter(Boolean),
        ),
      ].sort();
      const recordedHooked = [...new Set(bc.hookedServices ?? [])].sort();
      if (JSON.stringify(hooked) !== JSON.stringify(recordedHooked)) {
        err(
          `backupCoverage.hookedServices ${JSON.stringify(recordedHooked)} disagrees with the manifest's preHook services ${JSON.stringify(hooked)}`,
        );
      }
      const dbs = databaseServices(compose).sort();
      const recordedDbs = [...new Set(bc.databaseServices ?? [])].sort();
      if (JSON.stringify(dbs) !== JSON.stringify(recordedDbs)) {
        err(
          `backupCoverage.databaseServices ${JSON.stringify(recordedDbs)} disagrees with the compose's database services ${JSON.stringify(dbs)}`,
        );
      }
      for (const db of dbs) {
        if (!hooked.includes(db) && !(bc.gaps ?? []).some((g) => g.startsWith(`${db}:`))) {
          err(`database service "${db}" has no backup pre-hook and no "${db}: …" entry in backupCoverage.gaps`);
        }
      }

      // Lockstep pins: a companion image that must move only with its primary.
      const images = [...composeServiceImages(compose).values()];
      for (const pin of record.lockstep ?? []) {
        const primaryRepo = imageRepo(pin.primary);
        const companionRepo = imageRepo(pin.companion);
        const presentPrimary = images.find((i) => imageRepo(i) === primaryRepo);
        const presentCompanion = images.find((i) => imageRepo(i) === companionRepo);
        if (!presentPrimary || !presentCompanion) {
          err(`lockstep pin ${pin.primary} → ${companionRepo}: the compose does not run both images`);
          continue;
        }
        if (presentPrimary.split('@')[0] === pin.primary && presentCompanion !== pin.companion) {
          err(`lockstep: ${pin.primary} must run with ${pin.companion}, but the compose has ${presentCompanion}`);
        }
      }
      for (const [primary, companion] of Object.entries(LOCKSTEP)) {
        if (
          images.some((i) => imageRepo(i) === primary) &&
          !(record.lockstep ?? []).some((p) => imageRepo(p.primary) === primary)
        ) {
          err(
            `lockstep: the compose runs ${primary}, so the record must pin the ${companion} image upstream ships with it`,
          );
        }
      }
      for (const repo of new Set((record.lockstep ?? []).map((p) => imageRepo(p.primary)))) {
        const present = images.find((i) => imageRepo(i) === repo);
        if (present && !(record.lockstep ?? []).some((p) => p.primary === present.split('@')[0])) {
          err(
            `lockstep: no pin is recorded for ${present.split('@')[0]} — record the companion image upstream pins for this release`,
          );
        }
      }
      if (renovate) {
        for (const pin of record.lockstep ?? []) {
          const repo = imageRepo(pin.companion);
          const disabled = (renovate.packageRules ?? []).some(
            (r) => r.enabled === false && (r.matchPackageNames ?? []).includes(repo),
          );
          if (!disabled)
            err(`lockstep companion ${repo} must be Renovate-disabled (it moves only with ${imageRepo(pin.primary)})`);
        }
      }

      if (record.security) {
        checkSecurity(record.security, { version, images, waivers, err, warn });
      }

      if (version && record.level === 'verified' && !qualifying.some((r) => r.bundleVersion === version)) {
        warn(
          `declared verified, but no qualifying run is at the current bundle version ${version}; the catalog will publish it as community`,
        );
      }
    }
  }

  return { errors, warnings };
}

/** Renovate must stay notify-only: the upstream-update policy depends on a human bumping the bundle. */
export function checkRenovatePolicy(renovate) {
  const errors = [];
  if (renovate.dependencyDashboardApproval !== true)
    errors.push('renovate.json: dependencyDashboardApproval must be true (notify-only)');
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (node.automerge === true)
      errors.push(`renovate.json: automerge is true at ${path || '(root)'} — updates must never merge themselves`);
    for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(renovate, '');
  return errors;
}

function parseArgs(argv) {
  const out = { record: undefined, bundle: undefined, today: undefined, root: REPO_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--record') out.record = argv[++i];
    else if (a === '--bundle') out.bundle = argv[++i];
    else if (a === '--today') out.today = argv[++i];
    else if (a === '--root') out.root = resolve(argv[++i]);
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const todayStr = args.today ?? new Date().toISOString().slice(0, 10);
  const today = dayNumber(todayStr);
  const root = args.root;
  const errors = [];
  const warnings = [];

  const renovatePath = join(root, 'renovate.json');
  const renovate = existsSync(renovatePath) ? readJson(renovatePath) : undefined;

  const waiversPath = join(root, 'security', 'waivers.json');
  const waivers = existsSync(waiversPath) ? (readJson(waiversPath).waivers ?? []) : [];

  const check = (file, bundleDir) => {
    const schema = runAjv(file);
    if (!schema.ok) {
      errors.push(`${basename(file)}: schema\n${schema.output}`);
      return;
    }
    const res = checkRecord(readJson(file), { file, bundleDir, today, renovate, waivers });
    errors.push(...res.errors);
    warnings.push(...res.warnings);
  };

  if (args.record) {
    check(resolve(args.record), args.bundle ? resolve(args.bundle) : undefined);
  } else {
    if (renovate) errors.push(...checkRenovatePolicy(renovate));
    else errors.push('renovate.json not found — the upstream-update policy requires it');

    // What the catalog WILL advertise: every publishable bundle under src/ (the
    // generator's own rule). Not catalog.json, which CI regenerates only after
    // merge — a pull request adding an app must be able to add its record too.
    const srcDir = join(root, 'src');
    const advertised = new Set(
      readdirSync(srcDir).filter((d) =>
        ['package.json', 'src/compose.yaml', 'src/manifest.json'].every((f) => existsSync(join(srcDir, d, f))),
      ),
    );
    const qdir = join(root, 'qualification');
    const records = existsSync(qdir) ? readdirSync(qdir).filter((f) => f.endsWith('.json')) : [];
    const recorded = new Set(records.map((f) => f.slice(0, -5)));
    for (const id of advertised)
      if (!recorded.has(id)) errors.push(`${id}: src/${id} is a catalog bundle but has no qualification/${id}.json`);
    for (const id of recorded)
      if (!advertised.has(id))
        errors.push(`${id}: qualification/${id}.json exists but there is no bundle at src/${id}`);
    for (const f of records) {
      const id = f.slice(0, -5);
      check(join(qdir, f), join(root, 'src', id));
    }
    if (errors.length === 0) {
      const levels = records.map((f) => readJson(join(qdir, f)).level);
      const count = (l) => levels.filter((x) => x === l).length;
      console.log(
        `OK   ${records.length} qualification record(s): ${count('verified')} verified, ${count('community')} community, ${count('experimental')} experimental`,
      );
    }
  }

  for (const w of warnings) console.error(`WARN ${w}`);
  for (const e of errors) console.error(`FAIL ${e}`);
  if (args.record && errors.length === 0) console.log(`OK   ${args.record}`);
  process.exitCode = errors.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();

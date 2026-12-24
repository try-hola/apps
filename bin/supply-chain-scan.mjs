#!/usr/bin/env node
// Inventory, scan and gate the images one bundle pins (try-hola/hola spec 023).
//
// For every (image, platform) it writes an SPDX JSON SBOM and a Trivy JSON
// report against ONE vulnerability-database snapshot, runs the gate, and writes
// scan-result.json. Once the bundle digest is known, `finalize` turns that into
// scan-summary.json (scan-summary.v1) and the `vuln` attestation predicate.
//
// Usage:
//   node bin/supply-chain-scan.mjs --app <name> | --compose <file> --out <dir> --cache-dir <dir>
//        [--waivers <file>] [--today <date>] [--report-only]
//   node bin/supply-chain-scan.mjs finalize --out <dir> --bundle-ref <ref> --version <v> --digest <sha256:…>
//        [--waiver-details on|off]
//        [--supersession-data on|off --kev-snapshot <file> [--previous-record <qualification/<app>.json>]]
//   node bin/supply-chain-scan.mjs check-declarations      # every src/*/supply-chain.json
//
// <cache-dir> is the one `bin/lib/trivy.sh db` filled (it holds snapshot.json).
// --report-only (the weekly rescan) records findings without waivers and without
// failing on them.
//
// --waiver-details on copies each applied waiver's reviewed `reason` and `issue`
// (security/waivers.json) into the summary (hola contracts/scan-summary.md
// amendment A1). Default off: a Hola release without A1 refuses a summary that
// carries them. The switch and when to turn it on: docs/publishing-trust.md.
//
// --supersession-data on (try-hola/hola spec 024, amendment A2) also copies each
// applied waiver's `notAffected` justification and adds the `kev` record: which of
// the scan's fixable ids, its applied waiver ids and the previously recorded
// version's ids (--previous-record) the reviewed KEV snapshot (--kev-snapshot)
// lists. Default off, so the summary is byte-identical to before; with it on, a
// missing or invalid snapshot fails the job.
//
// Env: TRIVY_BIN (default trivy), COSIGN_BIN (default cosign).
// Exit 0 ok, 1 the gate failed, 2 anything else (the scan did not happen).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { composePathOf, enumerateCompose, withPlatforms } from './lib/bundle-images.mjs';
import { describeGate, findingsOf, fixableIds, gate, SEVERITIES } from './scan-gate.mjs';
import { loadWaivers, today as utcToday, WAIVERS_PATH } from './validate-waivers.mjs';
import { kevRecord, loadSnapshot } from './kev-snapshot.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const TRIVY_VERSION = '0.70.0';
export const SUMMARY_SCHEMA = 'https://github.com/try-hola/apps/schemas/scan-summary.v1.json';
const SCANNER_URI = 'https://github.com/aquasecurity/trivy';

export const rfc3339 = (d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** File name of the SBOM and report of one (image, platform). */
export const fileKey = (ref, platform) => createHash('sha256').update(`${ref}#${platform}`).digest('hex');

// --- upstream publisher signatures (optional, research R14) ------------------

/** Does a regular expression have a `|` outside every group and class? (hola's rule) */
export function hasTopLevelAlternation(re) {
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < re.length; i++) {
    const c = re[i];
    if (c === '\\') i++;
    else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === '|' && depth === 0) return true;
  }
  return false;
}

/** Problems of one src/<app>/supply-chain.json against the bundle's images. */
export function checkDeclarations(app, doc, images) {
  const errors = [];
  const err = (m) => errors.push(`${app}: supply-chain.json ${m}`);
  if (!doc || !Array.isArray(doc.upstreamSignatures)) return [`${app}: supply-chain.json needs upstreamSignatures[]`];
  for (const key of Object.keys(doc)) if (key !== 'upstreamSignatures') err(`has unexpected key "${key}"`);
  const seen = new Set();
  for (const d of doc.upstreamSignatures) {
    const name = `declaration for ${d.repository}`;
    for (const key of Object.keys(d))
      if (!['repository', 'identity', 'identityRegexp', 'issuer'].includes(key))
        err(`${name}: unexpected key "${key}"`);
    if (!images.some((i) => i.repository === d.repository)) err(`${name}: no service of the bundle pins it`);
    if (seen.has(d.repository)) err(`${name}: declared twice`);
    seen.add(d.repository);
    if (Boolean(d.identity) === Boolean(d.identityRegexp)) err(`${name}: exactly one of identity, identityRegexp`);
    if (d.identityRegexp && (!/^\^.*\$$/s.test(d.identityRegexp) || hasTopLevelAlternation(d.identityRegexp)))
      err(`${name}: identityRegexp must be anchored with ^ and $, with any | inside a group`);
    if (!/^https:\/\/\S+$/.test(d.issuer ?? '')) err(`${name}: needs an issuer URL`);
  }
  return errors;
}

export function loadDeclarations(app, images, root = REPO_ROOT) {
  const path = join(root, 'src', app, 'supply-chain.json');
  if (!existsSync(path)) return [];
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const errors = checkDeclarations(app, doc, images);
  if (errors.length) throw new Error(errors.join('\n'));
  return doc.upstreamSignatures;
}

/** `cosign verify` of the pinned digest against the declared identity. */
export function cosignVerify(image, decl, bin = process.env.COSIGN_BIN ?? 'cosign') {
  const identity = decl.identity
    ? ['--certificate-identity', decl.identity]
    : ['--certificate-identity-regexp', decl.identityRegexp];
  const res = spawnSync(
    bin,
    ['verify', ...identity, '--certificate-oidc-issuer', decl.issuer, `${image.repository}@${image.digest}`],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  return { ok: res.status === 0, detail: (res.error?.message ?? res.stderr ?? '').trim() };
}

// --- scan --------------------------------------------------------------------

function runner(bin) {
  // No call home to check.trivy.dev (version check or usage telemetry).
  const env = { ...process.env, TRIVY_SKIP_VERSION_CHECK: 'true', TRIVY_DISABLE_TELEMETRY: 'true' };
  return (args) => {
    const res = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env });
    if (res.status !== 0)
      throw new Error(`${bin} ${args.join(' ')} failed: ${res.error?.message ?? res.stderr.trim().slice(-2000)}`);
    return res.stdout;
  };
}

/** The platform an SPDX document from Trivy describes (its CONTAINER package's purl). */
export function sbomPlatform(sbom) {
  for (const p of sbom.packages ?? []) {
    if (p.primaryPackagePurpose !== 'CONTAINER') continue;
    for (const ref of p.externalRefs ?? []) {
      const m = /[?&]arch=([a-z0-9]+)/.exec(ref.referenceLocator ?? '');
      if (m) return `linux/${m[1]}`;
    }
  }
  return undefined;
}

export function summaryImage(image, platform, report, upstreamSignature) {
  const findings = findingsOf(report);
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s.toLowerCase(), 0]));
  for (const f of findings.values()) counts[f.severity.toLowerCase()]++;
  const ids = { critical: fixableIds(findings, 'CRITICAL'), high: fixableIds(findings, 'HIGH') };
  return {
    service: image.service,
    ref: image.ref,
    digest: image.digest,
    platform,
    sbomName: image.ref,
    counts,
    fixable: { critical: ids.critical.length, high: ids.high.length },
    fixableIds: ids,
    upstreamSignature,
  };
}

/**
 * Scan each distinct (image, platform) once, gate, and write the results under `out`.
 * `images` carry `platforms`; `trivy(args)` runs the scanner; `verifyUpstream` cosign.
 */
export function scanImages({
  app,
  images,
  out,
  cacheDir,
  snapshot,
  trivy,
  waivers,
  now = utcToday(),
  declarations = [],
  verifyUpstream = cosignVerify,
}) {
  mkdirSync(join(out, 'sbom'), { recursive: true });
  mkdirSync(join(out, 'reports'), { recursive: true });
  const scannedAt = rfc3339();

  const upstream = new Map();
  for (const image of images) {
    if (upstream.has(image.ref)) continue;
    const decl = declarations.find((d) => d.repository === image.repository);
    if (!decl) {
      upstream.set(image.ref, 'not-declared');
      continue;
    }
    const res = verifyUpstream(image, decl);
    if (!res.ok)
      throw new Error(
        `${app}: ${image.ref} does not verify against the declared signing identity ` +
          `${decl.identity ?? decl.identityRegexp} (issuer ${decl.issuer}):\n${res.detail}`,
      );
    upstream.set(image.ref, 'verified');
  }

  const scanned = new Map();
  const sboms = [];
  for (const image of images) {
    for (const platform of image.platforms) {
      const key = fileKey(image.ref, platform);
      if (scanned.has(key)) continue;
      const sbomFile = join('sbom', `${key}.spdx.json`);
      const reportFile = join('reports', `${key}.json`);
      const common = [
        'image',
        '--image-src',
        'remote',
        '--skip-version-check',
        '--skip-db-update',
        '--cache-dir',
        cacheDir,
        '--java-db-repository',
        snapshot.javaDb.ref,
        '--platform',
        platform,
        '--timeout',
        '30m',
      ];
      trivy([...common, '--format', 'spdx-json', '--output', join(out, sbomFile), image.ref]);
      trivy([...common, '--scanners', 'vuln', '--format', 'json', '--output', join(out, reportFile), image.ref]);
      const sbom = JSON.parse(readFileSync(join(out, sbomFile), 'utf8'));
      // Hola matches an SBOM to its image by document name and container arch.
      if (sbom.name !== image.ref) throw new Error(`SBOM of ${image.ref} is named "${sbom.name}"`);
      if (sbomPlatform(sbom) !== platform)
        throw new Error(`SBOM of ${image.ref} describes ${sbomPlatform(sbom)}, not ${platform}`);
      scanned.set(key, JSON.parse(readFileSync(join(out, reportFile), 'utf8')));
      sboms.push({ ref: image.ref, platform, file: sbomFile, namespace: sbom.documentNamespace });
    }
  }

  const summaryImages = [];
  const entries = [];
  const index = [];
  for (const image of images) {
    for (const platform of [...image.platforms].sort()) {
      const key = fileKey(image.ref, platform);
      const report = scanned.get(key);
      summaryImages.push(summaryImage(image, platform, report, upstream.get(image.ref)));
      const entry = { app, service: image.service, ref: image.ref, repository: image.repository, platform };
      entries.push({ ...entry, report });
      index.push({ ...entry, report: `${key}.json` });
    }
  }
  const g = gate(entries, waivers, now);
  const blocking = new Map(
    g.blocking.map((b) => [
      `${b.id}\n${b.repository}\n${b.platform}`,
      { id: b.id, repository: b.repository, platform: b.platform },
    ]),
  );
  const result = {
    app,
    scanner: { name: 'trivy', version: TRIVY_VERSION },
    db: snapshot.db,
    scannedAt,
    finishedAt: rfc3339(),
    images: summaryImages,
    waivers: g.applied,
    gate: { result: g.result, blocking: [...blocking.values()] },
  };
  const write = (name, data) => writeFileSync(join(out, name), `${JSON.stringify(data, null, 2)}\n`);
  write('scan-result.json', result);
  write('sboms.json', sboms);
  write(join('reports', 'index.json'), index);
  return { result, gate: g };
}

/**
 * An applied waiver as the summary carries it: `{ id, repository, expires }`, plus the
 * reviewed `reason` and `issue` only with waiver details on (amendment A1).
 */
export function summaryWaiver(
  { id, repository, expires, reason, issue, notAffected },
  waiverDetails = false,
  supersessionData = false,
) {
  const w = { id, repository, expires };
  if (waiverDetails) {
    if (reason !== undefined) w.reason = reason;
    if (issue !== undefined) w.issue = issue;
  }
  if (supersessionData && notAffected !== undefined) w.notAffected = notAffected;
  return w;
}

/** The `--supersession-data` value: `on` or `off` (default), nothing else. */
export function supersessionDataFlag(value = 'off') {
  if (value !== 'on' && value !== 'off') throw new Error(`--supersession-data must be "on" or "off", not "${value}"`);
  return value === 'on';
}

/**
 * The ids the KEV record considers (amendment A2): this scan's fixable CRITICAL and
 * HIGH ids, its applied waiver ids, and the fixable and waived ids of the app's
 * previously recorded summary (`qualification/<app>.json#security.summary`), so a
 * finding the new version fixed is still checked.
 */
export function kevCandidateIds(result, previousSummary) {
  const ids = new Set();
  const add = (summary) => {
    for (const i of summary?.images ?? [])
      for (const id of [...(i.fixableIds?.critical ?? []), ...(i.fixableIds?.high ?? [])]) ids.add(id);
    for (const w of summary?.waivers ?? []) ids.add(w.id);
  };
  add(result);
  add(previousSummary);
  return [...ids];
}

/** The `--waiver-details` value: `on` or `off` (default), nothing else. */
export function waiverDetailsFlag(value = 'off') {
  if (value !== 'on' && value !== 'off') throw new Error(`--waiver-details must be "on" or "off", not "${value}"`);
  return value === 'on';
}

/** scan-summary.v1 and the vuln predicate, once the bundle digest is known. */
export function finalize(
  result,
  bundle,
  { waiverDetails = false, supersessionData = false, kevSnapshot, previousSummary } = {},
) {
  if (result.gate.result !== 'pass') throw new Error('the gate failed: a failing scan is never attested');
  if (!/^sha256:[0-9a-f]{64}$/.test(bundle.digest)) throw new Error(`bad bundle digest "${bundle.digest}"`);
  if (supersessionData && !kevSnapshot) throw new Error('--supersession-data on needs --kev-snapshot');
  const { scanner, db, scannedAt, images, gate: verdict } = result;
  const waivers = result.waivers.map((w) => summaryWaiver(w, waiverDetails, supersessionData));
  const summary = {
    schema: SUMMARY_SCHEMA,
    bundle,
    scanner,
    db,
    scannedAt,
    images,
    waivers,
    ...(supersessionData && { kev: kevRecord(kevSnapshot, kevCandidateIds(result, previousSummary)) }),
    gate: verdict,
  };
  const predicate = {
    scanner: {
      uri: SCANNER_URI,
      version: scanner.version,
      db: { uri: db.ref, version: db.updatedAt },
      result: summary,
    },
    metadata: { scanStartedOn: scannedAt, scanFinishedOn: result.finishedAt },
  };
  return { summary, predicate };
}

/** Markdown table for the job summary: severity total and fixable per image and platform. */
export function summaryTable(result) {
  const lines = [
    `### ${result.app}: gate ${result.gate.result}`,
    '',
    '| Image | Platform | CRITICAL (fixable) | HIGH (fixable) | MEDIUM | LOW | UNKNOWN |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const i of result.images)
    lines.push(
      `| ${i.service}: \`${i.ref.split('@')[0]}\` | ${i.platform} | ${i.counts.critical} (${i.fixable.critical}) | ` +
        `${i.counts.high} (${i.fixable.high}) | ${i.counts.medium} | ${i.counts.low} | ${i.counts.unknown} |`,
    );
  return `${lines.join('\n')}\n`;
}

function assertTrivyVersion(trivy) {
  const out = trivy(['--version']);
  const got = /Version:\s*v?(\S+)/.exec(out)?.[1];
  if (got !== TRIVY_VERSION) throw new Error(`trivy ${got ?? '(unknown)'} is not the pinned ${TRIVY_VERSION}`);
}

function parse(argv) {
  const out = { command: 'scan', flags: {} };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('--')) out.command = rest.shift();
  while (rest.length) {
    const a = rest.shift();
    if (a === '--report-only') out.flags.reportOnly = true;
    else if (a.startsWith('--') && rest.length) out.flags[a.slice(2)] = rest.shift();
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

async function main() {
  const { command, flags } = parse(process.argv.slice(2));
  const need = (name) => {
    if (!flags[name]) throw new Error(`--${name} is required`);
    return flags[name];
  };

  if (command === 'check-declarations') {
    const src = join(REPO_ROOT, 'src');
    let n = 0;
    for (const app of readdirSync(src)) {
      if (!existsSync(join(src, app, 'supply-chain.json'))) continue;
      loadDeclarations(app, enumerateCompose(composePathOf(app), { app }));
      n++;
    }
    console.log(`OK   ${n} supply-chain.json declaration file(s)`);
    return 0;
  }

  if (command === 'finalize') {
    const out = resolve(need('out'));
    const result = JSON.parse(readFileSync(join(out, 'scan-result.json'), 'utf8'));
    const waiverDetails = waiverDetailsFlag(flags['waiver-details']);
    const supersessionData = supersessionDataFlag(flags['supersession-data']);
    // With the switch on, a missing or invalid snapshot is an error (exit 2): the
    // summary never claims a KEV reading it could not make.
    const kevSnapshot = supersessionData ? loadSnapshot(resolve(need('kev-snapshot'))) : undefined;
    const previousSummary =
      supersessionData && flags['previous-record'] && existsSync(resolve(flags['previous-record']))
        ? JSON.parse(readFileSync(resolve(flags['previous-record']), 'utf8')).security?.summary
        : undefined;
    const { summary, predicate } = finalize(
      result,
      { ref: need('bundle-ref'), version: need('version'), digest: need('digest') },
      { waiverDetails, supersessionData, kevSnapshot, previousSummary },
    );
    writeFileSync(join(out, 'scan-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    writeFileSync(join(out, 'vuln.json'), `${JSON.stringify(predicate)}\n`);
    return 0;
  }
  if (command !== 'scan') throw new Error(`unknown command: ${command}`);

  if (!flags.app && !flags.compose) throw new Error('--app <name> or --compose <file> is required');
  if (flags.app && !/^[a-z0-9][a-z0-9-]*$/.test(flags.app)) throw new Error(`"${flags.app}" is not a package name`);
  const app = flags.app ?? 'compose';
  const out = resolve(need('out'));
  const cacheDir = resolve(need('cache-dir'));
  const snapshot = JSON.parse(readFileSync(join(cacheDir, 'snapshot.json'), 'utf8'));
  const now = flags.today ?? utcToday();
  const waivers = flags.reportOnly ? [] : loadWaivers(resolve(flags.waivers ?? WAIVERS_PATH), now);
  const trivy = runner(process.env.TRIVY_BIN ?? 'trivy');
  assertTrivyVersion(trivy);

  const compose = flags.compose ? resolve(flags.compose) : composePathOf(app);
  const images = await withPlatforms(enumerateCompose(compose, { app }));
  // A --compose run (the rescan's pulled bundles, the perturbation fixture)
  // verifies no upstream identity.
  const declarations = flags.compose ? [] : loadDeclarations(app, images);
  const { result, gate: g } = scanImages({ app, images, out, cacheDir, snapshot, trivy, waivers, now, declarations });

  console.log(describeGate(g));
  writeFileSync(join(out, 'summary.md'), summaryTable(result));
  return flags.reportOnly || g.result === 'pass' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`FAIL ${e.message}`);
      process.exitCode = 2;
    },
  );
}

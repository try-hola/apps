import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkDeclarations,
  cosignVerify,
  finalize,
  loadDeclarations,
  scanImages,
  kevCandidateIds,
  summaryTable,
  supersessionDataFlag,
  waiverDetailsFlag,
} from './supply-chain-scan.mjs';
import { loadSnapshot, snapshotFromFeed } from './kev-snapshot.mjs';

const BIN = dirname(fileURLToPath(import.meta.url));
const REPORTS = join(BIN, 'fixtures', 'supply-chain', 'reports');
const SCHEMA = join(BIN, '..', 'schemas', 'scan-summary.schema.json');
const D = (c) => `sha256:${c.repeat(64)}`;
const WEB = `ghcr.io/example/app:1@${D('a')}`;
const DB = `postgres:18@${D('b')}`;
const images = [
  { app: 'demo', service: 'web', ref: WEB, repository: 'ghcr.io/example/app', digest: D('a') },
  { app: 'demo', service: 'worker', ref: WEB, repository: 'ghcr.io/example/app', digest: D('a') },
  { app: 'demo', service: 'db', ref: DB, repository: 'docker.io/library/postgres', digest: D('b') },
].map((i) => ({ ...i, platforms: ['linux/arm64', 'linux/amd64'] }));
const snapshot = {
  db: { ref: `mirror.gcr.io/aquasec/trivy-db@${D('c')}`, updatedAt: '2026-12-22T19:13:42Z' },
  javaDb: { ref: `mirror.gcr.io/aquasec/trivy-java-db@${D('d')}` },
};

/** A trivy that writes a fixture report, and an SBOM naming what it was asked for. */
function fakeTrivy(calls, { report = () => 'critical-fixable', sbomName } = {}) {
  return (args) => {
    calls.push(args);
    const out = args[args.indexOf('--output') + 1];
    const ref = args.at(-1);
    const arch = args[args.indexOf('--platform') + 1].split('/')[1];
    if (args.includes('spdx-json')) {
      writeFileSync(
        out,
        JSON.stringify({
          name: sbomName ?? ref,
          documentNamespace: `https://example/${calls.length}`,
          packages: [
            {
              primaryPackagePurpose: 'CONTAINER',
              externalRefs: [{ referenceLocator: `pkg:oci/x@sha256%3Aaa?arch=${arch}&repository_url=r` }],
            },
          ],
        }),
      );
    } else writeFileSync(out, readFileSync(join(REPORTS, `${report(ref)}.json`)));
  };
}

const waivers = [
  {
    id: 'CVE-2026-0001',
    repository: 'ghcr.io/example/app',
    reason: 'Upstream fix pending in the next minor release.',
    owner: '@pofallon',
    created: '2026-12-22',
    expires: '2027-01-21',
    issue: 'https://github.com/try-hola/apps/issues/281',
  },
];

function scan(extra = {}) {
  const out = mkdtempSync(join(tmpdir(), 'sc-'));
  const calls = [];
  const res = scanImages({
    app: 'demo',
    images,
    out,
    cacheDir: '/cache',
    snapshot,
    trivy: fakeTrivy(calls, { report: (ref) => (ref === WEB ? 'critical-fixable' : 'high-only') }),
    waivers,
    now: '2026-12-22',
    ...extra,
  });
  return { ...res, out, calls };
}

test('each distinct (image, platform) is scanned once, pinned to the snapshot', () => {
  const { calls, out } = scan();
  assert.equal(calls.length, 8, '2 images × 2 platforms × (SBOM + report)');
  for (const args of calls) {
    for (const flag of ['--skip-db-update', '--skip-version-check', '--platform']) assert.ok(args.includes(flag), flag);
    assert.ok(args.includes(snapshot.javaDb.ref));
  }
  assert.equal(JSON.parse(readFileSync(join(out, 'sboms.json'), 'utf8')).length, 4);
});

test('the summary has one entry per (service, platform), ids sorted, and validates against the schema', () => {
  const { result, out } = scan();
  assert.deepEqual(
    result.images.map((i) => `${i.service} ${i.platform}`),
    [
      'web linux/amd64',
      'web linux/arm64',
      'worker linux/amd64',
      'worker linux/arm64',
      'db linux/amd64',
      'db linux/arm64',
    ],
  );
  const web = result.images[0];
  assert.deepEqual(web.counts, { critical: 1, high: 1, medium: 1, low: 0, unknown: 0 });
  assert.deepEqual(web.fixable, { critical: 1, high: 0 });
  assert.deepEqual(web.fixableIds, { critical: ['CVE-2026-0001'], high: [] });
  assert.deepEqual(result.images.at(-1).fixableIds.high, ['CVE-2026-0010', 'CVE-2026-0011']);
  assert.equal(web.sbomName, WEB);
  assert.equal(web.upstreamSignature, 'not-declared');
  assert.equal(result.waivers.length, 1);

  const { summary, predicate } = finalize(result, {
    ref: 'ghcr.io/try-hola/demo:1.0.0',
    version: '1.0.0',
    digest: D('e'),
  });
  assert.equal(predicate.scanner.version, '0.70.0');
  assert.deepEqual(predicate.scanner.db, { uri: snapshot.db.ref, version: snapshot.db.updatedAt });
  assert.deepEqual(predicate.scanner.result, summary);
  assert.doesNotMatch(JSON.stringify(summary), /advisory text/);
  const file = join(out, 'scan-summary.json');
  writeFileSync(file, JSON.stringify(summary));
  const ajv = spawnSync(
    'npx',
    ['--yes', 'ajv-cli', 'validate', '-s', SCHEMA, '-d', file, '--spec=draft2020', '--strict=false'],
    { encoding: 'utf8' },
  );
  assert.equal(ajv.status, 0, `${ajv.stdout}${ajv.stderr}`);
  assert.match(summaryTable(result), /web: `ghcr.io\/example\/app:1` \| linux\/amd64 \| 1 \(1\)/);
});

// --- waiver details (hola contracts/scan-summary.md amendment A1) -------------

const BUNDLE = { ref: 'ghcr.io/try-hola/demo:1.0.0', version: '1.0.0', digest: D('e') };
const APPLIED = { id: 'CVE-2026-0001', repository: 'ghcr.io/example/app', expires: '2027-01-21' };

function validates(out, summary) {
  const file = join(out, `summary-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(summary));
  const ajv = spawnSync(
    'npx',
    ['--yes', 'ajv-cli', 'validate', '-s', SCHEMA, '-d', file, '--spec=draft2020', '--strict=false'],
    { encoding: 'utf8' },
  );
  return { ok: ajv.status === 0, output: `${ajv.stdout}${ajv.stderr}` };
}

test('by default the summary lists applied waivers as before: id, repository, expires only', () => {
  const { result } = scan();
  assert.equal(result.waivers[0].reason, waivers[0].reason, 'scan-result.json keeps them for finalize');
  const { summary } = finalize(result, BUNDLE);
  assert.deepEqual(summary.waivers, [APPLIED]);
  assert.deepEqual(Object.keys(summary.waivers[0]), ['id', 'repository', 'expires']);
  assert.deepEqual(finalize(result, BUNDLE, { waiverDetails: false }).summary, summary);
});

test('with waiver details on, each applied waiver carries its reason and issue, and the summary validates', () => {
  const { result, out } = scan();
  const { summary, predicate } = finalize(result, BUNDLE, { waiverDetails: true });
  assert.deepEqual(summary.waivers, [{ ...APPLIED, reason: waivers[0].reason, issue: waivers[0].issue }]);
  assert.deepEqual(predicate.scanner.result, summary);
  const check = validates(out, summary);
  assert.ok(check.ok, check.output);
  // A waiver without an issue carries only its reason.
  const noIssue = scan({ waivers: [{ ...waivers[0], issue: undefined }] });
  assert.deepEqual(finalize(noIssue.result, BUNDLE, { waiverDetails: true }).summary.waivers, [
    { ...APPLIED, reason: waivers[0].reason },
  ]);
});

test('the schema still accepts a summary without them and rejects malformed ones', () => {
  const { result, out } = scan();
  const base = finalize(result, BUNDLE).summary;
  const withWaiver = (over) => ({ ...base, waivers: [{ ...APPLIED, ...over }] });
  assert.ok(validates(out, base).ok, 'the pre-amendment shape');
  for (const [what, over] of [
    ['an over-long reason', { reason: 'x'.repeat(501) }],
    ['a short reason', { reason: 'later' }],
    ['a reason over two lines', { reason: `${waivers[0].reason}\nmore` }],
    ['a non-string reason', { reason: 42 }],
    ['an issue elsewhere', { issue: 'https://github.com/someone/apps/issues/1' }],
    ['an issue with a space', { issue: 'https://github.com/try-hola/apps/issues/1 x' }],
    ['another key', { owner: '@pofallon' }],
  ])
    assert.ok(!validates(out, withWaiver(over)).ok, what);
});

test('finalize --waiver-details takes on or off (default off), nothing else', () => {
  assert.equal(waiverDetailsFlag(), false);
  assert.equal(waiverDetailsFlag('off'), false);
  assert.equal(waiverDetailsFlag('on'), true);
  for (const v of ['true', '1', 'ON', '']) assert.throws(() => waiverDetailsFlag(v), /"on" or "off"/);

  const { out } = scan();
  const run = (...extra) =>
    spawnSync(
      'node',
      [
        join(BIN, 'supply-chain-scan.mjs'),
        'finalize',
        '--out',
        out,
        '--bundle-ref',
        BUNDLE.ref,
        '--version',
        '1.0.0',
      ].concat(['--digest', BUNDLE.digest], extra),
      { encoding: 'utf8' },
    );
  const written = () => JSON.parse(readFileSync(join(out, 'scan-summary.json'), 'utf8'));
  assert.equal(run().status, 0);
  assert.deepEqual(written().waivers, [APPLIED]);
  assert.equal(run('--waiver-details', 'off').status, 0);
  assert.deepEqual(written().waivers, [APPLIED]);
  assert.equal(run('--waiver-details', 'on').status, 0);
  assert.equal(written().waivers[0].reason, waivers[0].reason);
  assert.equal(
    JSON.parse(readFileSync(join(out, 'vuln.json'), 'utf8')).scanner.result.waivers[0].issue,
    waivers[0].issue,
  );
  const bad = run('--waiver-details', 'yes');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /"on" or "off"/);
});

// On since 2026-12-24: Hola 0.11.0-rc.21, the oldest release the catalog supports, is
// the first to verify scan attestations at all, and it accepts amendments A1 and A2
// (docs/publishing-trust.md). Turning either off again is a reviewed change to this pin.
test('the publish workflow copies waiver details into the summary (amendment A1)', () => {
  const wf = readFileSync(join(BIN, '..', '.github', 'workflows', 'build-and-publish.yml'), 'utf8');
  assert.match(wf, /WAIVER_DETAILS: 'on'/);
  assert.match(wf, /--waiver-details "\$WAIVER_DETAILS"/);
});

test('the publish workflow adds supersession data to the summary (amendment A2)', () => {
  const wf = readFileSync(join(BIN, '..', '.github', 'workflows', 'build-and-publish.yml'), 'utf8');
  assert.match(wf, /SUPERSESSION_DATA: 'on'/);
  assert.match(wf, /--supersession-data "\$SUPERSESSION_DATA" --kev-snapshot security\/kev-snapshot\.json/);
});

test('supersession data is never on without a valid committed KEV snapshot', () => {
  // finalize runs after the bundle is pushed and signed, and the snapshot's own
  // check step is skipped while the file is absent: catch a missing snapshot here.
  const wf = readFileSync(join(BIN, '..', '.github', 'workflows', 'build-and-publish.yml'), 'utf8');
  const value = /SUPERSESSION_DATA:\s*['"]?([^'"\s]*)/.exec(wf)?.[1];
  assert.ok(value, 'the publish workflow sets SUPERSESSION_DATA');
  if (value !== 'off') assert.doesNotThrow(() => loadSnapshot(join(BIN, '..', 'security', 'kev-snapshot.json')));
});

test('a failing gate is never finalized', () => {
  const { result, gate } = scan({ waivers: [] });
  assert.equal(gate.result, 'fail');
  assert.deepEqual(result.gate.blocking[0], {
    id: 'CVE-2026-0001',
    repository: 'ghcr.io/example/app',
    platform: 'linux/amd64',
  });
  assert.throws(() => finalize(result, { ref: 'r', version: '1.0.0', digest: D('e') }), /never attested/);
  assert.throws(() => finalize(scan().result, { ref: 'r', version: '1.0.0', digest: 'latest' }), /bad bundle digest/);
});

test('an SBOM that does not identify its image fails the scan', () => {
  assert.throws(() => scan({ trivy: fakeTrivy([], { sbomName: 'something-else' }) }), /is named/);
});

const declaration = {
  repository: 'ghcr.io/example/app',
  identity: 'https://github.com/example/app/.github/workflows/release.yml@refs/tags/v1',
  issuer: 'https://token.actions.githubusercontent.com',
};

test('a declared publisher identity is verified, recorded, and a mismatch fails the run', () => {
  const asked = [];
  const { result } = scan({
    declarations: [declaration],
    verifyUpstream: (image, decl) => (asked.push([image.ref, decl.identity]), { ok: true }),
  });
  assert.deepEqual(asked, [[WEB, declaration.identity]]);
  assert.equal(result.images[0].upstreamSignature, 'verified');
  assert.equal(result.images.at(-1).upstreamSignature, 'not-declared');
  assert.throws(
    () => scan({ declarations: [declaration], verifyUpstream: () => ({ ok: false, detail: 'got another identity' }) }),
    (e) => [WEB, declaration.identity, 'got another identity'].every((part) => e.message.includes(part)),
  );
});

test('cosign is asked for the pinned digest with that identity and issuer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cosign-'));
  const bin = join(dir, 'cosign');
  writeFileSync(bin, `#!/usr/bin/env bash\necho "$@" > "${dir}/args"\n`);
  chmodSync(bin, 0o755);
  assert.equal(cosignVerify(images[0], declaration, bin).ok, true);
  assert.equal(
    readFileSync(join(dir, 'args'), 'utf8').trim(),
    `verify --certificate-identity ${declaration.identity} --certificate-oidc-issuer ${declaration.issuer} ghcr.io/example/app@${D('a')}`,
  );
});

test('declarations must name a pinned repository and an anchored identity', () => {
  const check = (d) => checkDeclarations('demo', { upstreamSignatures: [d] }, images).join('; ');
  assert.equal(check(declaration), '');
  const pattern = { repository: declaration.repository, issuer: declaration.issuer };
  assert.equal(check({ ...pattern, identityRegexp: '^https://x@refs/(heads/main|tags/v.*)$' }), '');
  assert.match(check({ ...declaration, repository: 'ghcr.io/example/other' }), /no service of the bundle pins it/);
  assert.match(check({ ...pattern, identityRegexp: 'https://x' }), /anchored/);
  assert.match(check({ ...pattern, identityRegexp: '^a|b$' }), /anchored/);
  assert.match(check({ ...declaration, identityRegexp: '^a$' }), /exactly one/);
  assert.match(check({ ...declaration, issuer: undefined }), /issuer/);

  const root = mkdtempSync(join(tmpdir(), 'decl-'));
  mkdirSync(join(root, 'src', 'demo'), { recursive: true });
  assert.deepEqual(loadDeclarations('demo', images, root), []);
  writeFileSync(join(root, 'src', 'demo', 'supply-chain.json'), '{"upstreamSignatures": [{"repository": "x"}]}');
  assert.throws(() => loadDeclarations('demo', images, root), /supply-chain.json/);
});

// --- supersession data (hola amendment A2, spec 024) --------------------------

const KEV_FEED = join(BIN, 'fixtures', 'supply-chain', 'kev-feed.json');

test('with supersession data off the summary is byte-identical to before', () => {
  const { result } = scan({ waivers: [{ ...waivers[0], notAffected: 'component_not_present' }] });
  const before = JSON.stringify(finalize(result, BUNDLE).summary);
  assert.equal(JSON.stringify(finalize(result, BUNDLE, { supersessionData: false }).summary), before);
  assert.doesNotMatch(before, /notAffected|"kev"/);
  assert.equal(supersessionDataFlag(), false);
  assert.equal(supersessionDataFlag('on'), true);
  for (const v of ['true', 'ON', '']) assert.throws(() => supersessionDataFlag(v), /"on" or "off"/);
});

test('with supersession data on: notAffected copied, KEV record over own, waived and previous ids, and it validates', () => {
  const { result, out } = scan({ waivers: [{ ...waivers[0], notAffected: 'vulnerable_code_not_in_execute_path' }] });
  const kevSnapshot = snapshotFromFeed(readFileSync(KEV_FEED), '2026-12-22T10:00:00Z');
  const previousSummary = { images: [{ fixableIds: { critical: ['CVE-2025-9999'], high: [] } }], waivers: [] };
  const { summary, predicate } = finalize(result, BUNDLE, { supersessionData: true, kevSnapshot, previousSummary });
  assert.equal(summary.waivers[0].notAffected, 'vulnerable_code_not_in_execute_path');
  assert.equal(summary.waivers[0].reason, undefined, 'waiver details stay behind their own switch');
  assert.deepEqual(summary.kev, {
    catalogVersion: '2026.12.20',
    dateReleased: '2026-12-20T17:01:55.6349Z',
    sha256: kevSnapshot.sha256,
    exploited: ['CVE-2025-9999', 'CVE-2026-0001', 'CVE-2026-0010'],
  });
  assert.deepEqual(Object.keys(summary).slice(-2), ['kev', 'gate']);
  assert.deepEqual(predicate.scanner.result, summary);
  const check = validates(out, summary);
  assert.ok(check.ok, check.output);
  assert.deepEqual(kevCandidateIds(result, undefined).sort(), ['CVE-2026-0001', 'CVE-2026-0010', 'CVE-2026-0011']);
  assert.throws(() => finalize(result, BUNDLE, { supersessionData: true }), /needs --kev-snapshot/);
});

test('the schema rejects a malformed KEV record or justification', () => {
  const { result, out } = scan();
  const base = finalize(result, BUNDLE).summary;
  const kev = { catalogVersion: '2026.12.20', dateReleased: '2026-12-20', sha256: 'a'.repeat(64), exploited: [] };
  assert.ok(validates(out, { ...base, kev }).ok);
  for (const [what, doc] of [
    ['an unknown justification', { ...base, waivers: [{ ...APPLIED, notAffected: 'not_relevant' }] }],
    ['a bad digest', { ...base, kev: { ...kev, sha256: 'x' } }],
    ['an extra KEV key', { ...base, kev: { ...kev, note: 'x' } }],
    ['duplicate ids', { ...base, kev: { ...kev, exploited: ['CVE-1', 'CVE-1'] } }],
  ])
    assert.ok(!validates(out, doc).ok, what);
});

test('finalize --supersession-data on fails without a valid snapshot (exit 2) and reads the previous record', () => {
  const { out } = scan();
  const run = (...extra) =>
    spawnSync(
      'node',
      [
        join(BIN, 'supply-chain-scan.mjs'),
        'finalize',
        '--out',
        out,
        '--bundle-ref',
        BUNDLE.ref,
        '--version',
        '1.0.0',
      ].concat(['--digest', BUNDLE.digest], extra),
      { encoding: 'utf8' },
    );
  const written = () => JSON.parse(readFileSync(join(out, 'scan-summary.json'), 'utf8'));
  assert.equal(run('--supersession-data', 'on').status, 2);
  const missing = run('--supersession-data', 'on', '--kev-snapshot', join(out, 'absent.json'));
  assert.equal(missing.status, 2);
  const snap = join(out, 'kev-snapshot.json');
  writeFileSync(snap, `${JSON.stringify(snapshotFromFeed(readFileSync(KEV_FEED), '2026-12-22T10:00:00Z'))}\n`);
  const bad = join(out, 'kev-bad.json');
  writeFileSync(bad, JSON.stringify({ ...JSON.parse(readFileSync(snap, 'utf8')), count: 1 }));
  assert.equal(run('--supersession-data', 'on', '--kev-snapshot', bad).status, 2);
  const record = join(out, 'previous.json');
  writeFileSync(record, JSON.stringify({ security: { summary: { images: [], waivers: [{ id: 'CVE-2025-9999' }] } } }));
  const ok = run('--supersession-data', 'on', '--kev-snapshot', snap, '--previous-record', record);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(written().kev.exploited, ['CVE-2025-9999', 'CVE-2026-0001', 'CVE-2026-0010']);
  assert.equal(run('--supersession-data', 'off').status, 0);
  assert.equal(written().kev, undefined);
});

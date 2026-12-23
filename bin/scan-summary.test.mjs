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
  summaryTable,
} from './supply-chain-scan.mjs';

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

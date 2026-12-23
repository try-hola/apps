import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { writeSummaries } from './write-security-summary.mjs';

const REF = `redis:8@sha256:${'a'.repeat(64)}`;
const DIGEST = `sha256:${'d'.repeat(64)}`;

function tree({ version = '1.0.0', summaryVersion = version, image = REF, existing } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wss-'));
  const dir = join(root, 'artifacts');
  mkdirSync(join(root, 'src', 'demo', 'src'), { recursive: true });
  mkdirSync(join(root, 'qualification'), { recursive: true });
  mkdirSync(dir);
  writeFileSync(join(root, 'src', 'demo', 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(root, 'src', 'demo', 'src', 'compose.yaml'), `services:\n  cache:\n    image: ${REF}\n`);
  writeFileSync(join(root, 'qualification', 'demo.json'), JSON.stringify({ app: 'demo', security: existing }));
  writeFileSync(
    join(dir, 'scan-summary-demo.json'),
    JSON.stringify({
      schema: 'x',
      bundle: { ref: `ghcr.io/try-hola/demo:${summaryVersion}`, version: summaryVersion, digest: DIGEST },
      images: [{ ref: image }],
      gate: { result: 'pass', blocking: [] },
    }),
  );
  writeFileSync(join(dir, 'attested-demo.json'), '{"attestedAt": "2026-12-22T20:30:00Z"}');
  return { root, dir, record: () => JSON.parse(readFileSync(join(root, 'qualification', 'demo.json'), 'utf8')) };
}

test('writes the block for the published version and digest, without schema and gate', () => {
  const t = tree();
  assert.deepEqual(writeSummaries(t).written, ['demo']);
  const { security } = t.record();
  assert.equal(security.bundleDigest, DIGEST);
  assert.equal(security.attestedAt, '2026-12-22T20:30:00Z');
  assert.deepEqual(Object.keys(security.summary), ['bundle', 'images']);
});

test('a dry run writes nothing; a missing directory is nothing to do', () => {
  const t = tree();
  assert.deepEqual(writeSummaries({ ...t, dryRun: true }).written, ['demo']);
  assert.equal(t.record().security, undefined);
  assert.deepEqual(writeSummaries({ root: t.root, dir: join(t.root, 'none') }), { written: [], skipped: [] });
});

test('a summary that does not cover the compose is skipped', () => {
  const t = tree({ image: `redis:8@sha256:${'b'.repeat(64)}` });
  assert.match(writeSummaries(t).skipped[0], /does not cover/);
  assert.equal(t.record().security, undefined);
});

test('an older version never replaces the block for the current one', () => {
  const existing = { bundleVersion: '1.1.0' };
  const t = tree({ version: '1.1.0', summaryVersion: '1.0.0', existing });
  assert.match(writeSummaries(t).skipped[0], /older/);
  assert.deepEqual(t.record().security, existing);
});

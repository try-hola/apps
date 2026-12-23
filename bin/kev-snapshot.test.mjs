import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { KEV_FEED_URL, checkSnapshot, idsDigest, kevRecord, loadSnapshot, snapshotFromFeed } from './kev-snapshot.mjs';

const BIN = dirname(fileURLToPath(import.meta.url));
const FEED = join(BIN, 'fixtures', 'supply-chain', 'kev-feed.json');
const SCHEMA = join(BIN, '..', 'schemas', 'kev-snapshot.schema.json');
const RETRIEVED = '2026-12-22T10:00:00Z';
const snapshot = () => snapshotFromFeed(readFileSync(FEED), RETRIEVED);

test('a snapshot from the feed: sorted unique CVE ids, both digests, no descriptions', () => {
  const s = snapshot();
  assert.deepEqual(Object.keys(s), [
    'source',
    'catalogVersion',
    'dateReleased',
    'sha256',
    'retrievedAt',
    'count',
    'idsSha256',
    'cveIDs',
  ]);
  assert.equal(s.source, KEV_FEED_URL);
  assert.equal(s.catalogVersion, '2026.12.20');
  assert.equal(s.dateReleased, '2026-12-20T17:01:55.6349Z');
  assert.deepEqual(s.cveIDs, ['CVE-2025-9999', 'CVE-2026-0001', 'CVE-2026-0010']);
  assert.equal(s.count, 3);
  assert.equal(s.sha256, createHash('sha256').update(readFileSync(FEED)).digest('hex'));
  assert.equal(s.idsSha256, idsDigest(s.cveIDs));
  assert.doesNotMatch(JSON.stringify(s), /Example|Fixture/);
  assert.deepEqual(checkSnapshot(s), []);
});

test('a feed entry without a valid CVE id fails the refresh instead of being dropped', () => {
  const feed = JSON.parse(readFileSync(FEED, 'utf8'));
  for (const cveID of ['cve-2026-0002', 'CVE-2026-0002 ', undefined]) {
    const bytes = Buffer.from(JSON.stringify({ ...feed, vulnerabilities: [...feed.vulnerabilities, { cveID }] }));
    assert.throws(() => snapshotFromFeed(bytes, RETRIEVED), /without a valid CVE id/, String(cveID));
  }
});

const rejected = [
  ['an extra key', (s) => ({ ...s, notes: 'x' }), /unexpected key/],
  ['a missing key', ({ idsSha256: _i, ...s }) => s, /missing key "idsSha256"/],
  ['another source', (s) => ({ ...s, source: 'https://example.com/kev.json' }), /source must be/],
  ['unsorted ids', (s) => ({ ...s, cveIDs: [...s.cveIDs].reverse() }), /sorted and unique/],
  ['duplicate ids', (s) => ({ ...s, cveIDs: [s.cveIDs[0], ...s.cveIDs], count: 4 }), /sorted and unique/],
  ['a non-CVE id', (s) => ({ ...s, cveIDs: ['GHSA-1'] }), /CVE ids/],
  ['an edited id list', (s) => ({ ...s, cveIDs: s.cveIDs.slice(1), count: 2 }), /idsSha256 does not match/],
  ['a wrong count', (s) => ({ ...s, count: 9 }), /count 9/],
  ['a bad catalog version', (s) => ({ ...s, catalogVersion: 'v 1' }), /catalogVersion/],
  ['a bad date', (s) => ({ ...s, dateReleased: 'yesterday' }), /dateReleased/],
  ['a bad feed digest', (s) => ({ ...s, sha256: 'abc' }), /sha256/],
];
for (const [what, change, message] of rejected) {
  test(`check rejects ${what}`, () => {
    const errors = checkSnapshot(change(snapshot()));
    assert.ok(
      errors.some((e) => message.test(e)),
      errors.join('; '),
    );
  });
}

test('the KEV record lists only the considered ids the snapshot names', () => {
  assert.deepEqual(kevRecord(snapshot(), ['CVE-2026-0010', 'CVE-2026-0002', 'CVE-2026-0001', 'CVE-2026-0001']), {
    catalogVersion: '2026.12.20',
    dateReleased: '2026-12-20T17:01:55.6349Z',
    sha256: snapshot().sha256,
    exploited: ['CVE-2026-0001', 'CVE-2026-0010'],
  });
  assert.deepEqual(kevRecord(snapshot(), ['CVE-2026-0002']).exploited, []);
});

test('the CLI refreshes from a saved feed, checks it, and the schema agrees', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kev-'));
  const out = join(dir, 'kev-snapshot.json');
  const refresh = spawnSync('node', [join(BIN, 'kev-snapshot.mjs'), 'refresh', '--feed', FEED, '--out', out], {
    encoding: 'utf8',
  });
  assert.equal(refresh.status, 0, refresh.stderr);
  assert.deepEqual(loadSnapshot(out).cveIDs, snapshot().cveIDs);
  const check = spawnSync('node', [join(BIN, 'kev-snapshot.mjs'), 'check', '--file', out], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const ajv = spawnSync(
    'npx',
    ['--yes', 'ajv-cli', 'validate', '-s', SCHEMA, '-d', out, '--spec=draft2020', '--strict=false'],
    { encoding: 'utf8' },
  );
  assert.equal(ajv.status, 0, `${ajv.stdout}${ajv.stderr}`);

  const doc = JSON.parse(readFileSync(out, 'utf8'));
  writeFileSync(out, JSON.stringify({ ...doc, cveIDs: doc.cveIDs.slice(1) }));
  const bad = spawnSync('node', [join(BIN, 'kev-snapshot.mjs'), 'check', '--file', out], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /idsSha256 does not match|count/);
  assert.throws(() => loadSnapshot(out), /invalid KEV snapshot/);
});

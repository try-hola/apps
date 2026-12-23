import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { NOT_AFFECTED, checkWaivers, loadWaivers } from './validate-waivers.mjs';

const BIN = dirname(fileURLToPath(import.meta.url));
const TODAY = '2026-12-22';

const good = {
  id: 'CVE-2026-12345',
  repository: 'ghcr.io/example/app',
  reason: 'Upstream fix pending in the next minor release.',
  owner: '@pofallon',
  created: '2026-12-22',
  expires: '2027-01-21',
};
const errorsFor = (changes, extra = {}) => checkWaivers({ waivers: [{ ...good, ...changes }], ...extra }, TODAY);

test('a complete waiver passes, with or without an issue, up to 90 days', () => {
  assert.deepEqual(errorsFor({}), []);
  assert.deepEqual(errorsFor({ id: 'GHSA-23fg-hj45-pq67', issue: 'https://github.com/try-hola/apps/issues/1' }), []);
  assert.deepEqual(errorsFor({ expires: '2027-03-22' }), []);
  assert.deepEqual(errorsFor({ created: '2026-12-01', expires: '2026-12-22' }), [], 'valid through its last day');
  assert.deepEqual(checkWaivers({ waivers: [] }, TODAY), []);
});

const rejected = [
  ['a wildcard id', { id: 'CVE-*' }, /exact CVE or GHSA/],
  ['a prefix id', { id: 'CVE-2026' }, /exact CVE or GHSA/],
  ['another id scheme', { id: 'DSA-1234-1' }, /exact CVE or GHSA/],
  ['a tagged repository', { repository: 'ghcr.io/example/app:1.0' }, /one image repository/],
  ['a digest repository', { repository: `ghcr.io/example/app@sha256:${'a'.repeat(64)}` }, /one image repository/],
  ['a wildcard repository', { repository: 'ghcr.io/example/*' }, /one image repository/],
  ['a bare Docker Hub name', { repository: 'postgres' }, /one image repository/],
  ['a repository without its host', { repository: 'library/postgres' }, /one image repository/],
  ['a short reason', { reason: 'later' }, /20 characters/],
  ['a missing owner', { owner: undefined }, /owner/],
  ['an owner that is not a handle', { owner: 'somebody' }, /owner/],
  ['created in the future', { created: '2026-12-23', expires: '2027-01-01' }, /in the future/],
  ['an impossible date', { expires: '2027-02-30' }, /expires must be/],
  ['expiry past 90 days', { expires: '2027-03-23' }, /more than 90 days/],
  ['expiry not after creation', { expires: '2026-12-22' }, /after created/],
  ['an expired entry', { created: '2026-11-01', expires: '2026-12-21' }, /expired on 2026-12-21/],
  ['an issue elsewhere', { issue: 'https://example.com/1' }, /issue must be/],
  // Copied into the attested summary (scan-summary amendment A1): Hola's bounds.
  ['a reason over 500 characters', { reason: 'x'.repeat(501) }, /at most 500 characters/],
  ['a reason over two lines', { reason: 'Upstream fix pending\nin the next minor release.' }, /one line/],
  ['a reason with a terminal escape', { reason: 'Upstream fix pending \u001b[2J soon.' }, /control characters/],
  ['an issue with a space', { issue: 'https://github.com/try-hola/apps/issues/1 x' }, /issue must be/],
  [
    'an issue over 200 characters',
    { issue: `https://github.com/try-hola/apps/issues/1#${'x'.repeat(200)}` },
    /issue must be/,
  ],
  ['an issue that is not a string', { issue: 1 }, /issue must be/],
  ['an extra key', { severity: 'CRITICAL' }, /unexpected key "severity"/],
  // try-hola/hola spec 024: only the fixed VEX vocabulary.
  ['an unknown not-affected justification', { notAffected: 'not_relevant' }, /notAffected must be one of/],
  ['a not-affected justification that is not a string', { notAffected: true }, /notAffected must be one of/],
];
for (const [what, changes, message] of rejected) {
  test(`rejects ${what}`, () => {
    const errors = errorsFor(changes);
    assert.ok(errors.length && errors.some((e) => message.test(e)), errors.join('; '));
  });
}

test('accepts each VEX not-affected justification (spec 024)', () => {
  for (const notAffected of NOT_AFFECTED) assert.deepEqual(errorsFor({ notAffected }), [], notAffected);
  const schema = JSON.parse(readFileSync(join(BIN, '..', 'schemas', 'waivers.schema.json'), 'utf8'));
  assert.deepEqual(schema.properties.waivers.items.properties.notAffected.enum, NOT_AFFECTED);
});

test('rejects a duplicate (id, repository) and a global switch', () => {
  assert.match(checkWaivers({ waivers: [good, good] }, TODAY).join(), /duplicate/);
  assert.match(errorsFor({}, { ignoreUnfixed: true }).join(), /unexpected top-level key/);
  assert.match(checkWaivers({}, TODAY).join(), /must be/);
});

test('the committed file is valid and the expired fixture is not', () => {
  assert.doesNotThrow(() => loadWaivers(join(BIN, '..', 'security', 'waivers.json')));
  const fixture = join(BIN, 'fixtures', 'supply-chain', 'waivers-expired.json');
  assert.ok(checkWaivers(JSON.parse(readFileSync(fixture, 'utf8')), TODAY).some((e) => /expired/.test(e)));
  const cli = spawnSync('node', [join(BIN, 'validate-waivers.mjs'), '--file', fixture], { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stderr, /expired on/);
});

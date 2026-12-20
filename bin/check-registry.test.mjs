// node --test bin/check-registry.test.mjs — hermetic: every registry call is stubbed.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { appendRun, checkApp, parseImageRef, registryRun, resolveRef } from './check-registry.mjs';

const D = (c) => `sha256:${c.repeat(64)}`;
const noSleep = async () => {};

function json(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A fake registry: `routes` maps "host/path@ref" to a manifest body (or a status number). */
function fakeRegistry(routes, { rateLimitOnce = new Set() } = {}) {
  const calls = [];
  const limited = new Set();
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init?.headers?.Authorization });
    const u = new URL(url);
    if (u.pathname === '/token') return json({ token: `tok:${u.searchParams.get('scope')}` });
    const m = u.pathname.match(/^\/v2\/(.+)\/(manifests|blobs)\/(.+)$/);
    if (!m) return new Response('no', { status: 404 });
    const [, path, kind, ref] = m;
    const scope = `repository:${path}:pull`;
    if (init?.headers?.Authorization !== `Bearer tok:${scope}`) {
      return new Response('', {
        status: 401,
        headers: { 'www-authenticate': `Bearer realm="https://${u.host}/token",service="${u.host}",scope="${scope}"` },
      });
    }
    const key = `${u.host}/${path}@${ref}`;
    if (rateLimitOnce.has(key) && !limited.has(key)) {
      limited.add(key);
      return new Response('', { status: 429, headers: { 'retry-after': '1' } });
    }
    const body = routes[key];
    if (body === undefined) return new Response('not found', { status: 404 });
    if (typeof body === 'number') return new Response('', { status: body });
    return json(body, { headers: kind === 'manifests' ? { 'docker-content-digest': D('b') } : {} });
  };
  return { fetchImpl, calls };
}

const multiArch = {
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: [
    { platform: { os: 'linux', architecture: 'amd64' } },
    { platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
    { platform: { os: 'unknown', architecture: 'unknown' } },
  ],
};
const singleArch = {
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: D('c') },
};
const bundleManifest = {
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: D('e') },
  layers: [],
};

test('parseImageRef maps Docker Hub short names and keeps the digest as the reference', () => {
  assert.deepEqual(parseImageRef('redis:7.4-alpine'), {
    host: 'registry-1.docker.io',
    path: 'library/redis',
    tag: '7.4-alpine',
    digest: undefined,
    reference: '7.4-alpine',
  });
  const r = parseImageRef(`docker.io/valkey/valkey:9@${D('a')}`);
  assert.equal(r.host, 'registry-1.docker.io');
  assert.equal(r.path, 'valkey/valkey');
  assert.equal(r.reference, D('a'));
  assert.equal(parseImageRef('ghcr.io/try-hola/demo:1.0.0').host, 'ghcr.io');
  assert.equal(parseImageRef('localhost:5000/x:1').host, 'localhost:5000');
});

test('resolveRef: anonymous token flow, multi-arch index, per-repository tokens', async () => {
  const { fetchImpl, calls } = fakeRegistry({
    [`ghcr.io/a/one@${D('1')}`]: multiArch,
    [`ghcr.io/a/two@${D('2')}`]: multiArch,
  });
  const tokens = new Map();
  const one = await resolveRef(`ghcr.io/a/one:1@${D('1')}`, { fetchImpl, tokens, sleep: noSleep });
  assert.equal(one.status, 'pass');
  assert.deepEqual(one.platforms, ['linux/amd64', 'linux/arm64/v8']);
  const two = await resolveRef(`ghcr.io/a/two:1@${D('2')}`, { fetchImpl, tokens, sleep: noSleep });
  assert.equal(two.status, 'pass', 'a token for one repository must not be reused for another');
  assert.ok(calls.some((c) => c.auth === 'Bearer tok:repository:a/two:pull'));
});

test('resolveRef: single-arch manifest reads the platform from its config blob', async () => {
  const { fetchImpl } = fakeRegistry({
    [`registry-1.docker.io/library/redis@${D('3')}`]: singleArch,
    [`registry-1.docker.io/library/redis@${D('c')}`]: { os: 'linux', architecture: 'amd64' },
  });
  const r = await resolveRef(`redis:7@${D('3')}`, { fetchImpl, sleep: noSleep });
  assert.deepEqual(r.platforms, ['linux/amd64']);
});

test('resolveRef: 404 is a fail, a network error is blocked, a 429 is retried then blocked', async () => {
  const { fetchImpl } = fakeRegistry({});
  assert.equal((await resolveRef('ghcr.io/a/missing:1', { fetchImpl, sleep: noSleep })).status, 'fail');
  const down = async () => {
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  };
  const b = await resolveRef('lscr.io/linuxserver/x:1', { fetchImpl: down, sleep: noSleep });
  assert.equal(b.status, 'blocked');
  assert.match(b.reason, /lscr\.io/);
  const once = fakeRegistry(
    { [`ghcr.io/a/rl@${D('4')}`]: multiArch },
    { rateLimitOnce: new Set([`ghcr.io/a/rl@${D('4')}`]) },
  );
  assert.equal(
    (await resolveRef(`ghcr.io/a/rl:1@${D('4')}`, { fetchImpl: once.fetchImpl, sleep: noSleep })).status,
    'pass',
  );
  const always = async () => new Response('', { status: 429 });
  assert.equal((await resolveRef('ghcr.io/a/x:1', { fetchImpl: always, sleep: noSleep })).status, 'blocked');
});

test('checkApp: pins, architecture and an unpublished bundle', async () => {
  const compose = [
    'services:',
    '  web:',
    `    image: ghcr.io/a/one:1@${D('1')}`,
    '  db:',
    '    image: ghcr.io/a/unpinned:2',
    '',
  ].join('\n');
  const { fetchImpl } = fakeRegistry({
    [`ghcr.io/a/one@${D('1')}`]: multiArch,
    ['ghcr.io/a/unpinned@2']: {
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [{ platform: { os: 'linux', architecture: 'arm64' } }],
    },
  });
  const r = await checkApp(
    { app: 'demo', version: '1.1.0', org: 'try-hola', compose },
    { fetchImpl, sleep: noSleep, publishedVersion: '1.0.0' },
  );
  assert.equal(r.cases['image-pins'].status, 'fail');
  assert.match(r.cases['image-pins'].reason, /ghcr\.io\/a\/unpinned:2/);
  assert.equal(r.cases.architecture.status, 'fail', 'an image without linux/amd64 fails architecture');
  assert.equal(r.bundle.status, 'blocked', 'a version not yet published is blocked, not failed');
  assert.equal(r.cases['anonymous-pull'].status, 'blocked');
});

test('checkApp: everything resolvable is a pass with the bundle digest', async () => {
  const compose = `services:\n  web:\n    image: ghcr.io/a/one:1@${D('1')}\n`;
  const { fetchImpl } = fakeRegistry({
    [`ghcr.io/a/one@${D('1')}`]: multiArch,
    ['ghcr.io/try-hola/demo@1.0.0']: bundleManifest,
  });
  const r = await checkApp({ app: 'demo', version: '1.0.0', compose }, { fetchImpl, sleep: noSleep });
  assert.equal(r.cases['anonymous-pull'].status, 'pass');
  assert.equal(r.cases.architecture.status, 'pass');
  assert.equal(r.bundle.digest, D('b'));
});

test('checkApp: an image that does not resolve leaves architecture unproven, never a pass', async () => {
  const compose = [
    'services:',
    '  web:',
    `    image: ghcr.io/a/one:1@${D('1')}`,
    '  db:',
    `    image: ghcr.io/a/private:2@${D('2')}`,
    '',
  ].join('\n');
  const { fetchImpl } = fakeRegistry({
    [`ghcr.io/a/one@${D('1')}`]: multiArch,
    [`ghcr.io/a/private@${D('2')}`]: 403,
    ['ghcr.io/try-hola/demo@1.0.0']: bundleManifest,
  });
  const r = await checkApp({ app: 'demo', version: '1.0.0', compose }, { fetchImpl, sleep: noSleep });
  assert.equal(r.cases['anonymous-pull'].status, 'fail');
  assert.equal(r.cases.architecture.status, 'blocked');
  assert.match(r.cases.architecture.reason, /ghcr\.io\/a\/private:2 not readable/);
});

test('registryRun: only the measured cases can pass; host cases are not-run; static N/A has a reason', async () => {
  const result = {
    version: '1.0.0',
    bundle: { status: 'pass', digest: D('b') },
    cases: {
      'anonymous-pull': { status: 'pass', reason: 'ok' },
      'image-pins': { status: 'pass', reason: 'ok' },
      architecture: { status: 'blocked', reason: 'lscr.io' },
    },
  };
  const run = registryRun({ result, manifest: {}, date: '2026-12-15', harnessRef: 'x', description: 'test' });
  assert.equal(run.environment.kind, 'registry-api');
  assert.equal(Object.keys(run.cases).length, 15);
  const passes = Object.entries(run.cases)
    .filter(([, v]) => v.status === 'pass')
    .map(([k]) => k)
    .sort();
  assert.deepEqual(passes, ['anonymous-pull', 'image-pins']);
  assert.equal(run.cases.install.status, 'not-run');
  assert.equal(run.cases.auth.status, 'not-applicable');
  assert.equal(run.cases.privileges.status, 'not-applicable');
  for (const v of Object.values(run.cases)) if (v.status !== 'pass') assert.ok(v.reason);
  const withAuth = registryRun({
    result,
    manifest: { auth: { mode: 'forward-auth' }, provides: ['backup@1'] },
    date: '2026-12-15',
    harnessRef: 'x',
    description: 't',
  });
  assert.equal(withAuth.cases.auth.status, 'not-run');
  assert.equal(withAuth.cases.privileges.status, 'not-run');
  const ownLogin = registryRun({
    result,
    manifest: { auth: { mode: 'none' }, consumes: 'app-registry' },
    date: '2026-12-15',
    harnessRef: 'x',
    description: 't',
  });
  assert.equal(ownLogin.cases.auth.status, 'not-applicable', 'mode none without a fallback involves no Hola SSO');
  assert.equal(ownLogin.cases.privileges.status, 'not-run', 'consuming a capability is consented to at install');
  const gated = registryRun({
    result,
    manifest: { auth: { mode: 'none', fallback: 'forward-auth' } },
    date: '2026-12-15',
    harnessRef: 'x',
    description: 't',
  });
  assert.equal(gated.cases.auth.status, 'not-run');
  const unpublished = registryRun({
    result: { ...result, bundle: { status: 'blocked', reason: 'not published' } },
    manifest: {},
    date: '2026-12-15',
    harnessRef: 'x',
    description: 't',
  });
  assert.equal(unpublished.bundleDigest, null);
  assert.match(unpublished.bundleDigestReason, /not published/);
});

test('checkApp: a bundle never published (app not in catalog.json) is blocked on 401/404, and only then', async () => {
  const compose = `services:\n  web:\n    image: ghcr.io/a/one:1@${D('1')}\n`;
  const routes = { [`ghcr.io/a/one@${D('1')}`]: multiArch };
  // GHCR answers 401 to an anonymous pull of a package that does not exist yet.
  const unknown401 = fakeRegistry({ ...routes, ['ghcr.io/try-hola/demo@0.1.0']: 401 });
  const fresh = await checkApp(
    { app: 'demo', version: '0.1.0', compose },
    { fetchImpl: unknown401.fetchImpl, sleep: noSleep, neverPublished: true },
  );
  assert.equal(fresh.bundle.status, 'blocked');
  assert.match(fresh.bundle.reason, /not published yet/);
  assert.match(fresh.bundle.reason, /not in catalog\.json/);
  assert.equal(fresh.cases['anonymous-pull'].status, 'blocked', 'an unpublished new app is not a failed pull');
  assert.equal(fresh.cases.architecture.status, 'pass', 'the images are still measured');

  const unknown404 = fakeRegistry(routes);
  const fresh404 = await checkApp(
    { app: 'demo', version: '0.1.0', compose },
    { fetchImpl: unknown404.fetchImpl, sleep: noSleep, neverPublished: true },
  );
  assert.equal(fresh404.bundle.status, 'blocked');

  // A published app (listed in catalog.json) whose bundle will not pull anonymously
  // — a private package — is a real failure, whatever the version.
  const privatePkg = fakeRegistry({ ...routes, ['ghcr.io/try-hola/demo@1.0.0']: 401 });
  const published = await checkApp(
    { app: 'demo', version: '1.0.0', compose },
    { fetchImpl: privatePkg.fetchImpl, sleep: noSleep, publishedVersion: '1.0.0', neverPublished: false },
  );
  assert.equal(published.bundle.status, 'fail');
  assert.equal(published.cases['anonymous-pull'].status, 'fail');
  const bumped = await checkApp(
    { app: 'demo', version: '1.1.0', compose },
    {
      fetchImpl: fakeRegistry({ ...routes, ['ghcr.io/try-hola/demo@1.1.0']: 401 }).fetchImpl,
      sleep: noSleep,
      publishedVersion: '1.0.0',
    },
  );
  assert.equal(bumped.bundle.status, 'fail', 'a 401 for a published app is not explained by an unpublished bump');

  // Never published, but the registry answered something other than 401/404.
  const broken = await checkApp(
    { app: 'demo', version: '0.1.0', compose },
    {
      fetchImpl: fakeRegistry({ ...routes, ['ghcr.io/try-hola/demo@0.1.0']: 500 }).fetchImpl,
      sleep: noSleep,
      neverPublished: true,
    },
  );
  assert.equal(broken.bundle.status, 'fail');
});

test('appendRun: runs are append-only; a same-day re-run gets a distinct id', () => {
  const run = (id, marker) => ({ id, date: '2026-12-15', marker });
  const first = appendRun([run('2026-12-14-registry', 'old')], run('2026-12-15-registry', 'a'));
  assert.deepEqual(
    first.map((r) => [r.id, r.marker]),
    [
      ['2026-12-14-registry', 'old'],
      ['2026-12-15-registry', 'a'],
    ],
  );
  const second = appendRun(first, run('2026-12-15-registry', 'b'));
  const third = appendRun(second, run('2026-12-15-registry', 'c'));
  assert.deepEqual(
    third.map((r) => [r.id, r.marker]),
    [
      ['2026-12-14-registry', 'old'],
      ['2026-12-15-registry', 'a'],
      ['2026-12-15-registry-2', 'b'],
      ['2026-12-15-registry-3', 'c'],
    ],
  );
  // The input is never modified.
  assert.equal(first.length, 2);
});

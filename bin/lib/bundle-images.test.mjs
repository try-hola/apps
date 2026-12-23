import assert from 'node:assert/strict';
import { test } from 'node:test';

import { EnumerationError, imagesFromRendered, repositoryOf, withPlatforms } from './bundle-images.mjs';

const D = (c) => `sha256:${c.repeat(64)}`;
const rendered = (services) => ({ name: 'x', services });
const problems = (services) => {
  try {
    imagesFromRendered(rendered(services), { app: 'demo' });
  } catch (e) {
    assert.ok(e instanceof EnumerationError);
    return e.message;
  }
  assert.fail('enumeration accepted it');
};

test('lists every service, profile-gated ones included, ordered by service', () => {
  const images = imagesFromRendered(
    rendered({
      web: { image: `ghcr.io/o/web:1@${D('a')}` },
      db: { image: `postgres:18@${D('b')}`, profiles: ['db'] },
    }),
    { app: 'demo' },
  );
  assert.deepEqual(images, [
    {
      app: 'demo',
      service: 'db',
      ref: `postgres:18@${D('b')}`,
      repository: 'docker.io/library/postgres',
      digest: D('b'),
    },
    { app: 'demo', service: 'web', ref: `ghcr.io/o/web:1@${D('a')}`, repository: 'ghcr.io/o/web', digest: D('a') },
  ]);
});

test('normalises repositories', () => {
  assert.equal(repositoryOf(`redis:8@${D('a')}`), 'docker.io/library/redis');
  assert.equal(repositoryOf(`n8nio/n8n:1@${D('a')}`), 'docker.io/n8nio/n8n');
  assert.equal(repositoryOf(`docker.io/valkey/valkey:9@${D('a')}`), 'docker.io/valkey/valkey');
  assert.equal(repositoryOf(`lscr.io/linuxserver/webtop:1@${D('a')}`), 'lscr.io/linuxserver/webtop');
});

test('an unpinned image fails, naming app, service and image', () => {
  for (const image of ['redis:8', `redis@${D('a')}`, 'redis:8@sha256:abc', `redis:8@${D('a')}x`]) {
    const message = problems({ cache: { image } });
    assert.ok(message.includes('demo: service "cache"') && message.includes(image), message);
    assert.match(message, /not pinned/);
  }
});

test('a build section and a missing image fail', () => {
  assert.match(problems({ app: { image: `redis:8@${D('a')}`, build: { context: '.' } } }), /"app".*build:/);
  assert.match(problems({ app: { build: { context: '.' } } }), /build:[\s\S]*has no image/);
  assert.match(problems({ side: { command: ['true'] } }), /demo: service "side": has no image/);
  assert.match(problems({}), /no services/);
});

const manifestList = (platforms) => ({
  ok: true,
  status: 200,
  headers: new Headers({ 'docker-content-digest': D('c') }),
  json: async () => ({ manifests: platforms.map((p) => ({ platform: p })) }),
});

test('platforms are the supported ones the digest publishes', async () => {
  const images = [{ app: 'demo', service: 'web', ref: `ghcr.io/o/web:1@${D('a')}` }];
  const fetchImpl = async () =>
    manifestList([
      { os: 'linux', architecture: 'arm64', variant: 'v8' },
      { os: 'linux', architecture: 'amd64' },
      { os: 'linux', architecture: 's390x' },
      { os: 'unknown', architecture: 'unknown' },
    ]);
  const [image] = await withPlatforms(images, { fetchImpl });
  assert.deepEqual(image.platforms, ['linux/amd64', 'linux/arm64']);
});

test('no supported platform, or an unreadable manifest, fails', async () => {
  const images = [{ app: 'demo', service: 'web', ref: `ghcr.io/o/web:1@${D('a')}` }];
  await assert.rejects(
    withPlatforms(images, { fetchImpl: async () => manifestList([{ os: 'linux', architecture: 's390x' }]) }),
    /demo: service "web".*publishes neither/,
  );
  await assert.rejects(
    withPlatforms(images, { fetchImpl: async () => ({ ok: false, status: 404, headers: new Headers() }) }),
    /HTTP 404/,
  );
});

#!/usr/bin/env node
// Enumerate the images a bundle pins (try-hola/hola spec 023, research R3): the
// single source of the image list for the SBOM, scan, gate and rescan steps.
//
// The list comes from the RENDERED compose (`docker compose config`), so anchors,
// merge keys and profile-gated services are all seen. A service without `image`,
// an image not pinned `repo:tag@sha256:<digest>`, or a `build:` key is an error.
//
// Usage:
//   node bin/lib/bundle-images.mjs --app <name> | --compose <file> [--json] [--no-platforms]
//   node bin/lib/bundle-images.mjs --check-all [--root <dir>]   # every bundle pinned, both parsers agreeing

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { composeImages, parseImageRef, resolveRef } from '../check-registry.mjs';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** `repo:tag@sha256:<64 hex>`, the same rule bin/check-registry.mjs holds bundles to. */
export const PIN_RE = /^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$/;

/** The architectures Hola supports; other platforms of an image are not covered. */
export const PLATFORMS = ['linux/amd64', 'linux/arm64'];

export class EnumerationError extends Error {
  constructor(problems) {
    super(problems.join('\n'));
    this.name = 'EnumerationError';
    this.problems = problems;
  }
}

/** The image repository (host + path, no tag or digest); bare Docker Hub names written in full. */
export function repositoryOf(ref) {
  const { host, path } = parseImageRef(ref);
  return `${host === 'registry-1.docker.io' ? 'docker.io' : host}/${path}`;
}

/** Images of a rendered compose (the `docker compose config --format json` object), sorted by service. */
export function imagesFromRendered(rendered, { app }) {
  const images = [];
  const problems = [];
  for (const [service, def] of Object.entries(rendered?.services ?? {})) {
    const where = `${app}: service "${service}"`;
    if (def.build !== undefined)
      problems.push(`${where}: image "${def.image ?? '(none)'}" has a build: section; only pinned images are allowed`);
    if (!def.image) {
      problems.push(`${where}: has no image`);
      continue;
    }
    if (!PIN_RE.test(def.image)) {
      problems.push(`${where}: image "${def.image}" is not pinned tag@sha256:<64 hex>`);
      continue;
    }
    images.push({
      app,
      service,
      ref: def.image,
      repository: repositoryOf(def.image),
      digest: def.image.split('@')[1],
    });
  }
  if (images.length === 0 && problems.length === 0) problems.push(`${app}: the compose has no services`);
  if (problems.length) throw new EnumerationError(problems);
  return images.sort((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : 0));
}

export function renderCompose(composePath) {
  const res = spawnSync(
    'docker',
    ['compose', '--profile', '*', '-f', composePath, 'config', '--no-interpolate', '--format', 'json'],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    throw new Error(`docker compose config failed for ${composePath}: ${res.error?.message ?? res.stderr.trim()}`);
  }
  return JSON.parse(res.stdout);
}

export function composePathOf(app, root = REPO_ROOT) {
  return join(root, 'src', app, 'src', 'compose.yaml');
}

export function enumerateCompose(composePath, { app, render = renderCompose }) {
  return imagesFromRendered(render(composePath), { app });
}

/**
 * The line-based parser the other checks use (composeImages) must see the same
 * images as the rendered compose: a shape it cannot read (an anchor, a merge key)
 * would leave it blind to an image, so it is refused. Returns the problems.
 */
export function agreement(composePath, { app, render = renderCompose } = {}) {
  const rendered = enumerateCompose(composePath, { app, render }).map((i) => `${i.service} ${i.ref}`);
  const parsed = composeImages(readFileSync(composePath, 'utf8')).map((i) => `${i.service} ${i.image}`);
  return [
    ...rendered.filter((x) => !parsed.includes(x)).map((x) => `${app}: only the rendered compose has "${x}"`),
    ...parsed.filter((x) => !rendered.includes(x)).map((x) => `${app}: only the line parser has "${x}"`),
  ];
}

/** The supported platforms a resolved reference publishes. */
export function supportedPlatforms(published) {
  return PLATFORMS.filter((want) => published.some((p) => p === want || p.startsWith(`${want}/`)));
}

/** Attach `platforms` to each image by reading its manifest anonymously. */
export async function withPlatforms(images, opts = {}) {
  const tokens = opts.tokens ?? new Map();
  const byRef = new Map();
  for (const ref of new Set(images.map((i) => i.ref))) {
    const r = await resolveRef(ref, { ...opts, tokens });
    if (r.status !== 'pass') byRef.set(ref, { error: r.reason });
    else {
      const platforms = supportedPlatforms(r.platforms);
      byRef.set(
        ref,
        platforms.length
          ? { platforms }
          : { error: `publishes neither ${PLATFORMS.join(' nor ')} (${r.platforms.join(', ') || 'none readable'})` },
      );
    }
  }
  const problems = images
    .filter((i) => byRef.get(i.ref).error)
    .map((i) => `${i.app}: service "${i.service}": image "${i.ref}" ${byRef.get(i.ref).error}`);
  if (problems.length) throw new EnumerationError(problems);
  return images.map((i) => ({ ...i, platforms: byRef.get(i.ref).platforms }));
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  if (argv.includes('--check-all')) {
    const root = opt('--root') ?? REPO_ROOT;
    const problems = [];
    let apps = 0;
    let services = 0;
    for (const name of readdirSync(join(root, 'src')).sort()) {
      const file = composePathOf(name, root);
      try {
        readFileSync(file);
      } catch {
        continue;
      }
      apps++;
      try {
        problems.push(...agreement(file, { app: name }));
        services += enumerateCompose(file, { app: name }).length;
      } catch (e) {
        problems.push(e.message);
      }
    }
    for (const p of problems) console.error(`FAIL ${p}`);
    if (!problems.length) console.log(`OK   ${apps} bundle(s), ${services} service(s), every image pinned by digest`);
    process.exitCode = problems.length || !apps ? 1 : 0;
    return;
  }
  const app = opt('--app');
  const compose = opt('--compose') ?? (app ? composePathOf(app) : undefined);
  if (!compose) {
    console.error('usage: bundle-images.mjs --app <name> | --compose <file> [--json] [--no-platforms]');
    process.exit(2);
  }
  let images = enumerateCompose(compose, { app: app ?? 'compose' });
  if (!argv.includes('--no-platforms')) images = await withPlatforms(images);
  if (argv.includes('--json')) console.log(JSON.stringify(images, null, 2));
  else for (const i of images) console.log(`${i.service}\t${i.ref}\t${(i.platforms ?? []).join(',')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(`FAIL ${e.message}`);
    process.exitCode = 1;
  });
}

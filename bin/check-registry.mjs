#!/usr/bin/env node
// Measure, against the real registries, what a qualification run can establish
// without a host (try-hola/hola spec 017, research R4):
//
//   anonymous-pull  the bundle ghcr.io/<org>/<app>:<version> and every compose
//                   image manifest resolve with NO credentials (Docker Registry
//                   v2 token flow, anonymous). Manifest-level only: a real pull
//                   on a host is the install case's job.
//   image-pins      every compose image is repo:tag@sha256:<64 hex>.
//   architecture    every image publishes linux/amd64; linux/arm64 is reported.
//
// A registry this machine cannot reach is `blocked` (named), never pass or fail.
// So is a bundle that is not published yet (a version bump CI publishes on merge,
// or an app catalog.json has never listed); a published one that won't pull is a fail.
//
// Usage:
//   node bin/check-registry.mjs [--apps a,b] [--json]
//   node bin/check-registry.mjs --record 2026-12-15 [--harness-ref <ref>]
//        appends one `registry-api` run to each qualification/<app>.json (never
//        replaces one: a same-day re-run gets the id <date>-registry-2, -3, …)
//
// Uses the global fetch; set NODE_USE_ENV_PROXY=1 behind an HTTPS proxy.

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(SCRIPT_DIR);

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const PIN_RE = /^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$/;

/** Split an image reference into the registry host, repository path and reference (digest wins). */
export function parseImageRef(ref) {
  const [nameTag, digest] = ref.split('@');
  let name = nameTag;
  let tag;
  const lastColon = nameTag.lastIndexOf(':');
  if (lastColon > nameTag.lastIndexOf('/')) {
    name = nameTag.slice(0, lastColon);
    tag = nameTag.slice(lastColon + 1);
  }
  const first = name.split('/')[0];
  const hasHost = name.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost');
  let host = hasHost ? first : 'docker.io';
  let path = hasHost ? name.slice(first.length + 1) : name;
  if (host === 'docker.io' || host === 'index.docker.io') {
    host = 'registry-1.docker.io';
    if (!path.includes('/')) path = `library/${path}`;
  }
  return { host, path, tag, digest, reference: digest ?? tag ?? 'latest' };
}

function parseChallenge(header) {
  const out = {};
  for (const m of (header ?? '').matchAll(/(\w+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Retry a registry rate limit (HTTP 429) a few times, honouring Retry-After. */
async function withRetry(doFetch, sleep, attempts = 4) {
  let res;
  for (let i = 0; i < attempts; i++) {
    res = await doFetch();
    if (res.status !== 429) return res;
    const after = Number(res.headers.get('retry-after'));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 2000 * (i + 1));
  }
  return res;
}

/** Fetch with the anonymous bearer-token dance (tokens are per repository). Returns the final Response. */
async function registryGet(fetchImpl, url, accept, tokens, key, sleep = defaultSleep) {
  const headers = { Accept: accept };
  if (tokens.has(key)) headers.Authorization = `Bearer ${tokens.get(key)}`;
  let res = await withRetry(() => fetchImpl(url, { headers }), sleep);
  if (res.status === 401) {
    const ch = parseChallenge(res.headers.get('www-authenticate'));
    if (!ch.realm) return res;
    const q = new URLSearchParams();
    if (ch.service) q.set('service', ch.service);
    if (ch.scope) q.set('scope', ch.scope);
    const tok = await fetchImpl(`${ch.realm}?${q}`, { headers: {} });
    if (!tok.ok) return res;
    const body = await tok.json();
    const token = body.token ?? body.access_token;
    if (!token) return res;
    tokens.set(key, token);
    res = await withRetry(
      () => fetchImpl(url, { headers: { Accept: accept, Authorization: `Bearer ${token}` } }),
      sleep,
    );
  }
  return res;
}

/**
 * Resolve one reference anonymously. Result: { status: 'pass'|'fail'|'blocked',
 * reason, digest, platforms[] }. Network errors are `blocked` (this machine could
 * not ask); an HTTP 401/403/404 after the anonymous token is a `fail` (the
 * registry answered: not anonymously pullable / not there).
 */
export async function resolveRef(ref, { fetchImpl = fetch, tokens = new Map(), sleep = defaultSleep } = {}) {
  const { host, path, reference } = parseImageRef(ref);
  const base = `https://${host}/v2/${path}`;
  const key = `${host}/${path}`;
  let res;
  try {
    res = await registryGet(fetchImpl, `${base}/manifests/${reference}`, MANIFEST_ACCEPT, tokens, key, sleep);
  } catch (e) {
    return {
      status: 'blocked',
      reason: `${host} unreachable from this machine: ${e?.cause?.code ?? e?.message ?? e}`,
      platforms: [],
    };
  }
  if (
    res.status === 403 &&
    /proxy|not allow/i.test(
      await res
        .clone()
        .text()
        .catch(() => ''),
    )
  ) {
    return { status: 'blocked', reason: `${host} refused by this machine's network policy`, platforms: [] };
  }
  if (res.status === 429)
    return {
      status: 'blocked',
      reason: `${host} rate-limited anonymous requests (HTTP 429) after retries`,
      platforms: [],
    };
  if (!res.ok)
    return {
      status: 'fail',
      reason: `${host} answered HTTP ${res.status} for ${path}:${reference} without credentials`,
      platforms: [],
    };
  const digest = res.headers.get('docker-content-digest') ?? undefined;
  const body = await res.json();
  const platforms = [];
  if (Array.isArray(body.manifests)) {
    for (const m of body.manifests) {
      const p = m.platform;
      if (p && p.os && p.architecture && p.os !== 'unknown')
        platforms.push(`${p.os}/${p.architecture}${p.variant ? `/${p.variant}` : ''}`);
    }
  } else if (body.config?.digest && /image\.config|container\.image/.test(body.config.mediaType ?? '')) {
    try {
      const cfg = await registryGet(fetchImpl, `${base}/blobs/${body.config.digest}`, '*/*', tokens, key, sleep);
      if (cfg.ok) {
        const c = await cfg.json();
        if (c.os && c.architecture) platforms.push(`${c.os}/${c.architecture}`);
      }
    } catch {
      // platforms stay unknown; the architecture case says so
    }
  }
  return { status: 'pass', reason: `resolved anonymously from ${host}`, digest, platforms, mediaType: body.mediaType };
}

/** Service images of a compose file (two-space-indented catalog style, same as validate-manifest). */
export function composeImages(text) {
  const out = [];
  let inServices = false;
  let current;
  for (const line of text.split('\n')) {
    if (/^services:\s*$/.test(line)) {
      inServices = true;
      continue;
    }
    if (/^\S/.test(line)) {
      inServices = false;
      current = undefined;
      continue;
    }
    if (!inServices) continue;
    const s = line.match(/^ {2}([A-Za-z0-9][A-Za-z0-9._-]*):\s*$/);
    if (s) {
      current = s[1];
      continue;
    }
    const img = current && line.match(/^ {4}image:\s*["']?([^"'\s]+)["']?\s*$/);
    if (img) {
      out.push({ service: current, image: img[1] });
      current = undefined;
    }
  }
  return out;
}

/** Measure one app: bundle + images. */
export async function checkApp({ app, version, org = 'try-hola', compose }, opts = {}) {
  const tokens = opts.tokens ?? new Map();
  const bundleRef = `ghcr.io/${org}/${app}:${version}`;
  let bundle = await resolveRef(bundleRef, { ...opts, tokens });
  // A version bumped on a branch is published by CI only on merge: not yet in the
  // registry is not a defect of the bundle, and not a pass either.
  if (
    bundle.status === 'fail' &&
    /HTTP 404/.test(bundle.reason) &&
    opts.publishedVersion &&
    opts.publishedVersion !== version
  ) {
    bundle = {
      ...bundle,
      status: 'blocked',
      reason: `bundle ${version} is not published yet (catalog.json publishes ${opts.publishedVersion}); CI publishes it on merge`,
    };
  }
  // An app catalog.json has never listed has never been published, so its GHCR
  // package does not exist yet and GHCR answers 401 (or 404) to an anonymous
  // pull. That is the same "not published yet" — blocked, not a failure — and
  // ONLY then: an app catalog.json lists IS published, so a 401/403/404 for it
  // means the package cannot be pulled anonymously, which stays a `fail`.
  if (bundle.status === 'fail' && /HTTP 40[14] /.test(bundle.reason) && opts.neverPublished) {
    bundle = {
      ...bundle,
      status: 'blocked',
      reason: `bundle ${bundleRef} is not published yet: ${app} is not in catalog.json, so CI has never published it (it does on merge); ${bundle.reason}`,
    };
  }
  const images = [];
  for (const { service, image } of composeImages(compose)) {
    const pinned = PIN_RE.test(image);
    const r = await resolveRef(image, { ...opts, tokens });
    images.push({ service, image, pinned, ...r });
  }
  const unique = [...new Map(images.map((i) => [i.image, i])).values()];

  const blocked = [bundle, ...unique].filter((r) => r.status === 'blocked');
  const failed = [bundle, ...unique].filter((r) => r.status === 'fail');
  const anonymousPull = failed.length
    ? { status: 'fail', reason: failed.map((r) => r.reason).join('; ') }
    : blocked.length
      ? { status: 'blocked', reason: blocked.map((r) => r.reason).join('; ') }
      : { status: 'pass', reason: `bundle ${bundleRef} and ${unique.length} image(s) resolved anonymously` };

  const unpinned = unique.filter((i) => !i.pinned);
  const imagePins = unpinned.length
    ? { status: 'fail', reason: `not pinned tag@sha256: ${unpinned.map((i) => i.image).join(', ')}` }
    : { status: 'pass', reason: `${unique.length} image(s) pinned tag@sha256` };

  const known = unique.filter((i) => i.status === 'pass');
  const noAmd64 = known.filter((i) => i.platforms.length && !i.platforms.some((p) => p.startsWith('linux/amd64')));
  const unknownArch = known.filter((i) => i.platforms.length === 0);
  const noArm64 = known.filter((i) => i.platforms.length && !i.platforms.some((p) => p.startsWith('linux/arm64')));
  let architecture;
  if (noAmd64.length) {
    architecture = {
      status: 'fail',
      reason: `no linux/amd64: ${noAmd64.map((i) => i.image.split('@')[0]).join(', ')}`,
    };
  } else if (unique.some((i) => i.status !== 'pass') || unknownArch.length) {
    // Architecture is a property of the images only; the bundle is an artifact.
    // An image that did not resolve (blocked, or refused: anonymous-pull fails it)
    // has no platforms to read, so "every image publishes linux/amd64" is unproven.
    const why = [
      ...unique.filter((i) => i.status === 'blocked').map((r) => r.reason),
      ...unique
        .filter((i) => i.status === 'fail')
        .map((i) => `platform of ${i.image.split('@')[0]} not readable: ${i.reason}`),
      ...unknownArch.map((i) => `platform of ${i.image.split('@')[0]} not readable`),
    ];
    architecture = { status: 'blocked', reason: why.join('; ') };
  } else {
    architecture = {
      status: 'pass',
      reason: noArm64.length
        ? `all images publish linux/amd64; without linux/arm64: ${noArm64.map((i) => i.image.split('@')[0]).join(', ')}`
        : 'all images publish linux/amd64 and linux/arm64',
    };
  }
  return {
    app,
    version,
    bundleRef,
    bundle,
    images,
    cases: { 'anonymous-pull': anonymousPull, 'image-pins': imagePins, architecture },
  };
}

const NOT_RUN =
  'needs a disposable host (bin/vm-catalog-test in try-hola/hola); no VM, Docker daemon or tailnet in the environment that produced this run';

/** Build a `registry-api` Run for a record from a checkApp() result and the bundle's static facts. */
export function registryRun({ result, manifest, date, harnessRef, description }) {
  const cases = {};
  const notRun = (reason = NOT_RUN) => ({ status: 'not-run', reason });
  for (const c of [
    'install',
    'ingress',
    'initialization',
    'persistence-restart',
    'upgrade',
    'uninstall-reinstall',
    'backup',
    'restore',
    'resources',
    'documentation',
  ]) {
    cases[c] = notRun();
  }
  // SSO applies when the auth block puts Hola's login anywhere: a mode other than
  // `none`, or a forward-auth fallback in front of a `none` app.
  const sso = manifest.auth && (manifest.auth.mode !== 'none' || manifest.auth.fallback);
  cases.auth = sso
    ? notRun()
    : {
        status: 'not-applicable',
        reason: manifest.auth
          ? 'auth mode "none" with no fallback: the app keeps its own login and Hola SSO is not involved'
          : 'the manifest declares no auth block; the app keeps its own login',
      };
  const listed = (v) => (Array.isArray(v) ? v.length > 0 : typeof v === 'string' && v.length > 0);
  const elevated = Array.isArray(manifest.security?.elevated) && manifest.security.elevated.length > 0;
  cases.privileges =
    elevated || listed(manifest.provides) || listed(manifest.consumes)
      ? notRun()
      : {
          status: 'not-applicable',
          reason:
            'declares no elevated permission and provides or consumes no capability, so there is nothing to consent to',
        };
  const evidence = (r) => [`registry-api ${date}`];
  for (const c of ['anonymous-pull', 'image-pins', 'architecture']) {
    const r = result.cases[c];
    cases[c] =
      r.status === 'pass'
        ? { status: 'pass', reason: r.reason, evidence: evidence(r) }
        : { status: r.status, reason: r.reason };
  }
  const order = [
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
  return {
    id: `${date}-registry`,
    date,
    bundleVersion: result.version,
    bundleDigest: result.bundle.digest ?? null,
    ...(result.bundle.digest ? {} : { bundleDigestReason: `bundle manifest not resolved: ${result.bundle.reason}` }),
    platform: { release: null, reason: 'registry check: no Hola host involved' },
    os: null,
    arch: null,
    environment: { kind: 'registry-api', description },
    command: `node bin/check-registry.mjs --record ${date}`,
    harnessRef,
    cases: Object.fromEntries(order.map((c) => [c, cases[c]])),
  };
}

/**
 * Append `run` to a record's runs. Runs are append-only (docs/qualification.md):
 * an existing run is never replaced, so a second run recorded the same day gets
 * a distinct id (`<date>-registry-2`, `-3`, …). The latest run of a same-day tie
 * is the last one in the array, which this one is.
 */
export function appendRun(runs, run) {
  const ids = new Set((runs ?? []).map((r) => r.id));
  let id = run.id;
  for (let n = 2; ids.has(id); n++) id = `${run.id}-${n}`;
  return [...(runs ?? []), { ...run, id }];
}

function appsIn(root, only) {
  const src = join(root, 'src');
  return readdirSync(src, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(src, d.name, 'src', 'compose.yaml')))
    .map((d) => d.name)
    .filter((a) => !only || only.includes(a))
    .sort();
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const only = opt('--apps')?.split(',');
  const record = opt('--record');
  const harnessRef = opt('--harness-ref') ?? 'try-hola/apps (working tree)';
  const description =
    opt('--environment') ?? 'devcontainer (Linux), anonymous Docker Registry v2 API over HTTPS; no Docker daemon';
  const tokens = new Map();
  const results = [];
  const catalogPath = join(REPO_ROOT, 'catalog.json');
  const catalogApps = existsSync(catalogPath) ? JSON.parse(readFileSync(catalogPath, 'utf8')).apps : undefined;
  const published = new Map(
    (catalogApps ?? []).map((a) => [
      a.id,
      (a.versions ?? []).find((v) => (v.channel ?? 'stable') === 'stable')?.version,
    ]),
  );
  for (const app of appsIn(REPO_ROOT, only)) {
    const version = JSON.parse(readFileSync(join(REPO_ROOT, 'src', app, 'package.json'), 'utf8')).version;
    const compose = readFileSync(join(REPO_ROOT, 'src', app, 'src', 'compose.yaml'), 'utf8');
    const publishedVersion = published.get(app);
    // Without a catalog.json there is no telling a new app from a published one,
    // so nothing is assumed unpublished.
    const neverPublished = catalogApps !== undefined && !published.has(app);
    const result = await checkApp({ app, version, compose }, { tokens, publishedVersion, neverPublished });
    results.push(result);
    if (!argv.includes('--json')) {
      const c = result.cases;
      console.log(
        `${app.padEnd(16)} pull=${c['anonymous-pull'].status.padEnd(7)} pins=${c['image-pins'].status.padEnd(4)} arch=${c.architecture.status.padEnd(7)} ${c.architecture.reason}`,
      );
    }
    if (record) {
      const file = join(REPO_ROOT, 'qualification', `${app}.json`);
      if (!existsSync(file)) {
        console.error(`skip ${app}: no qualification/${app}.json to record into`);
        continue;
      }
      const rec = JSON.parse(readFileSync(file, 'utf8'));
      const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'src', app, 'src', 'manifest.json'), 'utf8'));
      const run = registryRun({ result, manifest, date: record, harnessRef, description });
      rec.runs = appendRun(rec.runs, run);
      writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`);
    }
  }
  if (argv.includes('--json')) console.log(JSON.stringify(results, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}

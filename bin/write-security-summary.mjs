#!/usr/bin/env node
// Write what the publish matrix attested into qualification/<app>.json#security
// (try-hola/hola spec 023, research R13). Run by the catalog bot on main only.
//
// Usage: node bin/write-security-summary.mjs --dir <artifacts> [--root <repo>] [--dry-run]
//   <artifacts> holds scan-summary-<app>.json and attested-<app>.json per published bundle.
//
// A summary whose image set is not the compose's, or an older version than a block
// already records for the current one, is skipped with a warning.

import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { composeServiceImages } from './validate-manifest.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** The record with `security` replaced, or `{ skip: reason }`. Pure. */
export function mergeSecurity(record, { summary, attestedAt }, { version, images }) {
  const bundle = summary?.bundle;
  if (!bundle?.digest || !bundle.version) return { skip: 'the summary names no bundle version and digest' };
  if (summary.gate?.result !== 'pass') return { skip: 'the summary does not record a passing gate' };
  if (bundle.version === version) {
    const scanned = [...new Set(summary.images.map((i) => i.ref))].sort();
    if (JSON.stringify(scanned) !== JSON.stringify([...new Set(images)].sort()))
      return { skip: `the summary of ${bundle.version} does not cover the images the compose pins` };
  } else if (record.security?.bundleVersion === version) {
    return { skip: `the record already describes ${version}; ${bundle.version} is older` };
  }
  const { schema: _schema, gate: _gate, ...rest } = summary;
  return {
    record: {
      ...record,
      security: { bundleVersion: bundle.version, bundleDigest: bundle.digest, attestedAt, summary: rest },
    },
  };
}

function writeAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function writeSummaries({ dir, root = REPO_ROOT, dryRun = false }) {
  const written = [];
  const skipped = [];
  if (!existsSync(dir)) return { written, skipped };
  for (const file of readdirSync(dir).sort()) {
    const app = /^scan-summary-([a-z0-9][a-z0-9-]*)\.json$/.exec(file)?.[1];
    if (!app) continue;
    const recordPath = join(root, 'qualification', `${app}.json`);
    const bundleDir = join(root, 'src', app);
    if (!existsSync(recordPath) || !existsSync(join(bundleDir, 'package.json'))) {
      skipped.push(`${app}: no qualification record or bundle`);
      continue;
    }
    const summary = readJson(join(dir, file));
    if (!summary.bundle?.ref?.endsWith(`/${app}:${summary.bundle?.version}`)) {
      skipped.push(`${app}: the summary is for ${summary.bundle?.ref}`);
      continue;
    }
    const merged = mergeSecurity(
      readJson(recordPath),
      { summary, attestedAt: readJson(join(dir, `attested-${app}.json`)).attestedAt },
      {
        version: readJson(join(bundleDir, 'package.json')).version,
        images: [...composeServiceImages(readFileSync(join(bundleDir, 'src', 'compose.yaml'), 'utf8')).values()],
      },
    );
    if (merged.skip) skipped.push(`${app}: ${merged.skip}`);
    else {
      if (!dryRun) writeAtomic(recordPath, `${JSON.stringify(merged.record, null, 2)}\n`);
      written.push(app);
    }
  }
  return { written, skipped };
}

function main() {
  const argv = process.argv.slice(2);
  const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const dir = opt('--dir');
  if (!dir) throw new Error('usage: write-security-summary.mjs --dir <artifacts> [--root <repo>] [--dry-run]');
  const dryRun = argv.includes('--dry-run');
  const { written, skipped } = writeSummaries({
    dir: resolve(dir),
    root: resolve(opt('--root') ?? REPO_ROOT),
    dryRun,
  });
  for (const s of skipped) console.log(`::warning title=Security summary not recorded::${s}`);
  console.log(`${dryRun ? 'would record' : 'recorded'} ${written.length} security summary(ies): ${written.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();

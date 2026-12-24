#!/usr/bin/env node
// The reviewed snapshot of CISA's Known Exploited Vulnerabilities catalog
// (security/kev-snapshot.json) that the scan summary's `kev` record is derived
// from (try-hola/hola spec 024, scan-summary amendment A2).
//
// The snapshot holds ids, a catalog version, a release date and digests only —
// no descriptions or exploit details. It is refreshed by a maintainer and
// reviewed like any other committed change; the build never fetches the feed.
//
// Usage:
//   node bin/kev-snapshot.mjs check   [--file <path>]
//   node bin/kev-snapshot.mjs refresh [--feed <file> | --url <url>] [--out <path>]
//
// `refresh` reads the published feed (or a saved copy of it with --feed),
// derives the snapshot and writes it; review the diff before committing.
// Exit 0 ok, 1 invalid snapshot, 2 anything else.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const KEV_SNAPSHOT_PATH = join(REPO_ROOT, 'security', 'kev-snapshot.json');
export const KEV_FEED_URL = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
export const KEY_ORDER = [
  'source',
  'catalogVersion',
  'dateReleased',
  'sha256',
  'retrievedAt',
  'count',
  'idsSha256',
  'cveIDs',
];
// The bounds Hola's coercer enforces on the summary's `kev` record (amendment A2).
export const CATALOG_VERSION_RE = /^[0-9A-Za-z._-]{1,32}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}[0-9A-Za-z:.+-]{0,54}$/;
export const CVE_RE = /^CVE-\d{4}-\d{4,}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
export const MAX_EXPLOITED = 10000;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
/** The digest of a snapshot's id list: sha256 of the ids joined by newlines. */
export const idsDigest = (ids) => sha256(ids.join('\n'));

/** Every rule of a snapshot; returns the problems (empty = valid). */
export function checkSnapshot(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return ['the snapshot must be a JSON object'];
  const errors = [];
  const keys = Object.keys(doc);
  for (const k of keys) if (!KEY_ORDER.includes(k)) errors.push(`unexpected key "${k}"`);
  for (const k of KEY_ORDER) if (!(k in doc)) errors.push(`missing key "${k}"`);
  if (errors.length) return errors;
  if (doc.source !== KEV_FEED_URL) errors.push(`source must be ${KEV_FEED_URL}`);
  if (typeof doc.catalogVersion !== 'string' || !CATALOG_VERSION_RE.test(doc.catalogVersion))
    errors.push('catalogVersion must be 1-32 characters of [0-9A-Za-z._-]');
  for (const k of ['dateReleased', 'retrievedAt'])
    if (typeof doc[k] !== 'string' || doc[k].length < 10 || !DATE_RE.test(doc[k]))
      errors.push(`${k} must be a date (YYYY-MM-DD…, at most 64 characters)`);
  if (typeof doc.sha256 !== 'string' || !SHA256_RE.test(doc.sha256)) errors.push('sha256 must be 64 hex digits');
  if (!Array.isArray(doc.cveIDs)) return [...errors, 'cveIDs must be a list'];
  const bad = doc.cveIDs.filter((id) => typeof id !== 'string' || !CVE_RE.test(id));
  if (bad.length) errors.push(`cveIDs must be CVE ids; not: ${bad.slice(0, 5).map(String).join(', ')}`);
  else {
    const sorted = [...new Set(doc.cveIDs)].sort();
    if (sorted.length !== doc.cveIDs.length || sorted.some((id, i) => id !== doc.cveIDs[i]))
      errors.push('cveIDs must be sorted and unique');
    else if (doc.idsSha256 !== idsDigest(doc.cveIDs)) errors.push('idsSha256 does not match cveIDs');
  }
  if (doc.count !== doc.cveIDs.length)
    errors.push(`count ${doc.count} is not the number of cveIDs (${doc.cveIDs.length})`);
  return errors;
}

/** Read and validate a snapshot, or throw naming every problem. */
export function loadSnapshot(path = KEV_SNAPSHOT_PATH) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const errors = checkSnapshot(doc);
  if (errors.length) throw new Error(`${path}: invalid KEV snapshot:\n  ${errors.join('\n  ')}`);
  return doc;
}

/** Derive a snapshot from the published feed's bytes. */
export function snapshotFromFeed(bytes, retrievedAt = new Date().toISOString()) {
  const feed = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (!feed || !Array.isArray(feed.vulnerabilities)) throw new Error('the feed has no vulnerabilities list');
  const ids = feed.vulnerabilities.map((v) => v?.cveID);
  // Never drop an entry: a dropped id is a known exploited vulnerability the
  // snapshot silently stops reporting.
  const bad = ids.filter((id) => typeof id !== 'string' || !CVE_RE.test(id));
  if (bad.length)
    throw new Error(
      `the feed lists ${bad.length} entr${bad.length === 1 ? 'y' : 'ies'} without a valid CVE id: ` +
        bad
          .slice(0, 5)
          .map((id) => JSON.stringify(id ?? null))
          .join(', '),
    );
  const cveIDs = [...new Set(ids)].sort();
  const snapshot = {
    source: KEV_FEED_URL,
    catalogVersion: String(feed.catalogVersion ?? ''),
    dateReleased: String(feed.dateReleased ?? ''),
    sha256: sha256(bytes),
    retrievedAt,
    count: cveIDs.length,
    idsSha256: idsDigest(cveIDs),
    cveIDs,
  };
  const errors = checkSnapshot(snapshot);
  if (errors.length) throw new Error(`the feed does not yield a valid snapshot:\n  ${errors.join('\n  ')}`);
  return snapshot;
}

/**
 * The summary's `kev` record: the snapshot's ids among `ids` (the scan's fixable
 * ids, its applied waiver ids and the previously recorded version's ids).
 */
export function kevRecord(snapshot, ids) {
  const listed = new Set(snapshot.cveIDs);
  const exploited = [...new Set(ids)].filter((id) => listed.has(id)).sort();
  if (exploited.length > MAX_EXPLOITED) throw new Error(`more than ${MAX_EXPLOITED} exploited ids`);
  return {
    catalogVersion: snapshot.catalogVersion,
    dateReleased: snapshot.dateReleased,
    sha256: snapshot.sha256,
    exploited,
  };
}

function parse(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  while (rest.length) {
    const a = rest.shift();
    if (a.startsWith('--') && rest.length) flags[a.slice(2)] = rest.shift();
    else throw new Error(`unknown argument: ${a}`);
  }
  return { command, flags };
}

async function main() {
  const { command, flags } = parse(process.argv.slice(2));
  if (command === 'check') {
    const path = resolve(flags.file ?? KEV_SNAPSHOT_PATH);
    let doc;
    try {
      doc = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      console.error(`FAIL ${path}: ${e.message}`);
      return 1;
    }
    const errors = checkSnapshot(doc);
    if (errors.length) {
      console.error(`FAIL ${path}:\n  ${errors.join('\n  ')}`);
      return 1;
    }
    console.log(`OK   ${path}: KEV catalog ${doc.catalogVersion} (${doc.dateReleased}), ${doc.count} ids`);
    return 0;
  }
  if (command === 'refresh') {
    let bytes;
    if (flags.feed) bytes = readFileSync(resolve(flags.feed));
    else {
      const res = await fetch(flags.url ?? KEV_FEED_URL);
      if (!res.ok) throw new Error(`fetching the feed: HTTP ${res.status}`);
      bytes = Buffer.from(await res.arrayBuffer());
    }
    const snapshot = snapshotFromFeed(bytes);
    const out = resolve(flags.out ?? KEV_SNAPSHOT_PATH);
    writeFileSync(out, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(
      `OK   wrote ${out}: KEV catalog ${snapshot.catalogVersion}, ${snapshot.count} ids. Review the diff before committing.`,
    );
    return 0;
  }
  throw new Error(`unknown command: ${command ?? '(none)'} (check | refresh)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`FAIL ${e.message}`);
      process.exitCode = 2;
    },
  );
}

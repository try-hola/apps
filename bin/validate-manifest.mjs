#!/usr/bin/env node
// Validate one or more manifest.json files against schemas/manifest.schema.json
// (structural/typo checks) plus semantic checks that JSON Schema can't express
// (mirrors `validateParamSpec` in the Hola server's shared param-validate module).
//
// Usage:
//   node bin/validate-manifest.mjs                                   # every src/*/src/manifest.json
//   node bin/validate-manifest.mjs src/gitea/src/manifest.json ...    # specific file(s)
//
// Exits non-zero with actionable "app/field: problem" messages on any failure.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(SCRIPT_DIR);
const SCHEMA_PATH = join(REPO_ROOT, 'schemas', 'manifest.schema.json');

function discoverManifests() {
  const srcDir = join(REPO_ROOT, 'src');
  if (!existsSync(srcDir)) return [];
  return readdirSync(srcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(srcDir, d.name, 'src', 'manifest.json'))
    .filter((p) => existsSync(p));
}

function appLabel(manifestPath) {
  const rel = relative(REPO_ROOT, manifestPath);
  const match = rel.match(/^src\/([^/]+)\/src\/manifest\.json$/);
  return match ? match[1] : rel;
}

function runAjv(manifestPath) {
  const result = spawnSync(
    'npx',
    ['--yes', 'ajv-cli', 'validate', '-s', SCHEMA_PATH, '-d', manifestPath, '--spec=draft2020', '--strict=false'],
    { encoding: 'utf8' },
  );
  const ok = result.status === 0;
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  return { ok, output };
}

// --- Semantic checks beyond JSON Schema (mirrors validateParamSpec) ---

function checkParamSpec(app, entry, issues) {
  const key = entry.key ?? '(missing key)';
  const path = (field) => `${app}/defaultEnv[${key}].${field}`;

  if (entry.type === 'enum') {
    if (!Array.isArray(entry.options) || entry.options.length === 0) {
      issues.push(`${path('options')}: type "enum" requires a non-empty options[] array`);
    }
  }

  if (Array.isArray(entry.options) && entry.options.length > 0 && entry.value) {
    const values = entry.options.map((o) => o.value);
    if (!values.includes(entry.value)) {
      issues.push(
        `${path('value')}: default value "${entry.value}" is not one of options[].value (${values.join(', ')})`,
      );
    }
  }

  if (typeof entry.min === 'number' && typeof entry.max === 'number' && entry.min > entry.max) {
    issues.push(`${path('min')}: min (${entry.min}) is greater than max (${entry.max})`);
  }

  if (typeof entry.minLength === 'number' && typeof entry.maxLength === 'number' && entry.minLength > entry.maxLength) {
    issues.push(`${path('minLength')}: minLength (${entry.minLength}) is greater than maxLength (${entry.maxLength})`);
  }

  if (typeof entry.pattern === 'string') {
    try {
      // eslint-disable-next-line no-new
      new RegExp(entry.pattern);
    } catch (err) {
      issues.push(`${path('pattern')}: does not compile as a RegExp (${err.message})`);
    }
  }

  if (entry.generate != null && entry.isSecret !== true) {
    issues.push(`${path('generate')}: "generate" requires "isSecret": true`);
  }

  if (typeof entry.upgradeValue === 'string') {
    // The value an upgrade assigns must be one Hola would accept for this key (mirrors validateParamValue).
    const uv = entry.upgradeValue;
    const bad = (why) => issues.push(`${path('upgradeValue')}: "${uv}" is not a valid value of ${key} (${why})`);
    if (entry.isSecret === true) {
      issues.push(`${path('upgradeValue')}: not allowed on a secret (a manifest never stores a secret)`);
    } else if (uv === '') {
      const required = entry.required ?? entry.isSecret;
      if (required === true) bad('the key is required');
    } else {
      if (Array.isArray(entry.options) && entry.options.length > 0 && !entry.options.some((o) => o?.value === uv)) {
        bad(`not one of options[].value: ${entry.options.map((o) => o?.value).join(', ')}`);
      }
      if (typeof entry.pattern === 'string') {
        try {
          if (!new RegExp(entry.pattern).test(uv)) bad(`does not match pattern ${entry.pattern}`);
        } catch {
          // an uncompilable pattern is reported above
        }
      }
      if (typeof entry.minLength === 'number' && uv.length < entry.minLength)
        bad(`shorter than minLength ${entry.minLength}`);
      if (typeof entry.maxLength === 'number' && uv.length > entry.maxLength)
        bad(`longer than maxLength ${entry.maxLength}`);
      if (entry.type === 'boolean' && uv !== (entry.trueValue ?? 'true') && uv !== (entry.falseValue ?? 'false'))
        bad('neither trueValue nor falseValue');
      // The typed checks Hola's validateParamValue makes: a value it would refuse is dropped by Hola's
      // coercer, and the upgrade would then fall back to the fresh-install default.
      if (entry.type === 'integer' || entry.type === 'port') {
        const n = Number(uv);
        if (!/^-?\d+$/.test(uv) || !Number.isSafeInteger(n)) bad(`not a whole number (type ${entry.type})`);
        else {
          const lo = entry.type === 'port' ? Math.max(1, entry.min ?? 1) : entry.min;
          const hi = entry.type === 'port' ? Math.min(65535, entry.max ?? 65535) : entry.max;
          if ((typeof lo === 'number' && n < lo) || (typeof hi === 'number' && n > hi))
            bad(`outside ${lo ?? '-inf'}..${hi ?? 'inf'}`);
        }
      }
      if (entry.type === 'url') {
        let u;
        try {
          u = new URL(uv);
        } catch {
          bad('not a valid URL');
        }
        if (u && entry.httpsOnly === true && u.protocol !== 'https:') bad('not https (httpsOnly)');
      }
      if (entry.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(uv)) bad('not a valid email address');
      if (
        entry.type === 'timezone' &&
        typeof Intl.supportedValuesOf === 'function' &&
        !Intl.supportedValuesOf('timeZone').includes(uv)
      ) {
        bad('not an IANA timezone');
      }
    }
  }

  if (entry.trueValue != null && entry.falseValue != null && entry.trueValue === entry.falseValue) {
    issues.push(`${path('trueValue')}: trueValue and falseValue must differ`);
  }

  if (entry.type === 'boolean' && entry.value) {
    const trueValue = entry.trueValue ?? 'true';
    const falseValue = entry.falseValue ?? 'false';
    if (entry.value !== trueValue && entry.value !== falseValue) {
      issues.push(
        `${path('value')}: boolean default "${entry.value}" must equal trueValue ("${trueValue}") or falseValue ("${falseValue}")`,
      );
    }
  }
}

/** Whether `service` is declared as a top-level service in the compose file. */
function serviceExists(composeText, service) {
  const escaped = service.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^  ${escaped}:`, 'm').test(composeText);
}

/** Read the app's compose.yaml, or record why it couldn't be read. */
function readCompose(app, manifestPath, field, issues) {
  const composePath = join(dirname(manifestPath), 'compose.yaml');
  if (!existsSync(composePath)) {
    issues.push(`${app}/${field}: compose.yaml not found alongside manifest.json`);
    return undefined;
  }
  return readFileSync(composePath, 'utf8');
}

function checkIngressService(app, manifest, manifestPath, issues) {
  const service = manifest?.ingress?.service;
  if (!service) return; // schema already requires this; avoid double-reporting

  const composeText = readCompose(app, manifestPath, 'ingress.service', issues);
  if (composeText === undefined) return;

  if (!serviceExists(composeText, service)) {
    issues.push(`${app}/ingress.service: "${service}" does not name a service in compose.yaml`);
  }
}

/**
 * The `backup` block, normalised to a list of participations — the catalog-side
 * twin of `backupParticipations()` in try-hola/hola @hola/shared/contracts.
 *
 * Acceptor participation is plural (spec 004, FR-001/005): an app with two
 * stateful services declares two participations, each with its own `id` and
 * hooks. The singular object stays valid and normalises to one participation
 * named `default`, exactly as the server does it, so no existing bundle has to
 * change.
 *
 * Returns `[{ id, index, preHook, postHook }]`; `index` is the array position
 * (or `undefined` for the singular form) so an error can point at the entry.
 */
function backupParticipations(block) {
  if (block === undefined || block === null) return [];
  if (Array.isArray(block)) {
    return block
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry, index) => ({ id: entry.id, index, preHook: entry.preHook, postHook: entry.postHook }));
  }
  if (typeof block !== 'object') return [];
  return [{ id: 'default', index: undefined, preHook: block.preHook, postHook: block.postHook }];
}

/** `backup` / `backup[2]` — how to name a participation in an error message. */
function participationField(part, suffix) {
  const base = part.index === undefined ? 'backup' : `backup[${part.index}]`;
  return suffix ? `${base}.${suffix}` : base;
}

/**
 * Backup hooks (#121) run via `docker compose exec <service>`, so a hook naming
 * a service that doesn't exist fails at snapshot time — the least convenient
 * moment. Same cross-check `ingress.service` already gets.
 *
 * Also enforces what the JSON Schema can't about the plural form: every
 * participation needs a non-empty `id`, and no two may share one. The server
 * keys hook ordering and reporting on that id, so a duplicate makes two
 * different databases indistinguishable in a failure message.
 */
function checkBackupHooks(app, manifest, manifestPath, issues) {
  const parts = backupParticipations(manifest?.backup);
  if (parts.length === 0) return;

  if (Array.isArray(manifest?.backup)) {
    const seen = new Set();
    for (const part of parts) {
      if (typeof part.id !== 'string' || part.id.trim() === '') {
        issues.push(`${app}/${participationField(part, 'id')}: a plural backup participation needs a non-empty id`);
        continue;
      }
      if (seen.has(part.id)) {
        issues.push(
          `${app}/${participationField(part, 'id')}: duplicate participation id "${part.id}" — ids identify which database a hook failure was about`,
        );
      }
      seen.add(part.id);
    }
  }

  const hooks = parts
    .flatMap((part) => [
      [participationField(part, 'preHook.service'), part.preHook?.service],
      [participationField(part, 'postHook.service'), part.postHook?.service],
    ])
    .filter(([, service]) => typeof service === 'string' && service);
  if (hooks.length === 0) return;

  const composeText = readCompose(app, manifestPath, 'backup', issues);
  if (composeText === undefined) return;

  for (const [field, service] of hooks) {
    if (!serviceExists(composeText, service)) {
      issues.push(`${app}/${field}: "${service}" does not name a service in compose.yaml`);
    }
  }
}

// --- Capability contracts (ADR 0004) ---

/**
 * The contract table, mirroring CONTRACTS in try-hola/hola
 * packages/shared/src/contracts.ts. `schemas/manifest.schema.json` enumerates the
 * same refs; this copy adds what a JSON Schema enum can't express — which block
 * an acceptor's details live in, and whether acceptance means anything without it.
 */
const CONTRACTS = {
  // auth@1 and push@1 are pre-existing integrations that ADR 0004 §8 re-labelled
  // as contracts. Their blocks are required (`accepts: ["auth@1"]` with no mode
  // declared asks Hola to provision nothing), but they are NOT self-declaring:
  // the server builds contract participation from `accepts` alone and warns on
  // a block without its declaration (try-hola/hola#466), so every contract here
  // follows the one rule of ADR 0004 §2 — acceptance is declared, never derived
  // from the block.
  //
  // `auth.mode: "none"` with no `fallback` provisions nothing, which is not
  // participation; such an app omits the `auth` block instead (the server reads
  // an absent block as `none`), so it is neither warned about nor listed as an
  // auth@1 acceptor. See checkContracts.
  'auth@1': { block: 'auth', blockRequired: true, appProvided: false },
  // backup@1 is the one where the block can't carry the fact. `blockRequired` is
  // deliberately false: a hook-free app (SQLite, flat-file) accepting backup@1
  // with no block is the positive claim "safe to copy as it sits", which has to
  // be distinguishable from an app nobody considered. That third state is why
  // acceptance must be declared here and can't be derived (ADR 0004 §2).
  'backup@1': { block: 'backup', blockRequired: false, appProvided: true },
  // Same as auth: the declared targets are HOW the app participates, and
  // accepts[] still says WHETHER it does.
  'push@1': { block: 'push', blockRequired: true, appProvided: false },
  // The one contract with no acceptor side at all (ADR 0004 §11): a log
  // collector reads from underneath every app via the platform-injected Docker
  // façade, so there is nothing for a subject to opt into or implement. The
  // server drops an `accepts` naming it with a warning; here it is an error, so
  // a manifest saying something meaningless fails CI rather than deploying.
  'container-logs@1': { block: null, blockRequired: false, appProvided: true, acceptable: false },
  // The acceptor side (`accepts: ["restore@1"]` + the top-level `restore` block)
  // is exactly Hola spec 007 (restore-on-install) and is untouched by the note
  // below — an app that only accepts being restored declares nothing new.
  //
  // `blockRequired` is false for the same reason backup@1's is, and it is the
  // whole point: `restore@1` with no `restore` block is the positive claim "a
  // plain file copy back is all I need" — true for every SQLite and flat-file app
  // — which must stay distinguishable from an app nobody considered. Acceptance
  // is declared, never derived from the block (ADR 0004 §2).
  //
  // `appProvided: true` as of Hola spec 008 (restore-provider): restore@1 gained
  // a real provider side — a catalog app (the `backrest` bundle, upgraded) may
  // now declare `provides: ["restore@1"]` and is granted a writable staging
  // mount for it, exactly as `backup@1` already works. Before spec 008 this was
  // `false` (no provider existed, app or platform, and this table's own comment
  // said so) — see try-hola/hola specs/008-restore-provider/contracts/manifest.md
  // §0 for the provider-side shape, and §3 for why this flag and the schema's
  // `appProvidedContractRef` enum must change together (FR-058).
  'restore@1': { block: 'restore', blockRequired: false, appProvided: true },
  // MCP aggregation (try-hola/hola spec 002): provided by the platform, never by
  // an app. The `mcp` block names the internal endpoints; accepts[] says whether
  // the app offers them at all, and declaring exposes nothing (the operator
  // enables and consents per deployment). Both halves are required.
  'mcp@1': { block: 'mcp', blockRequired: true, appProvided: false },
};

/**
 * An `auth` block that asks Hola for no SSO at all: mode "none" without a
 * forward-auth fallback. Mirrors the early return in try-hola/hola
 * RealDeploymentService.provisionAuth, which provisions nothing for it — the
 * same as for an absent block.
 */
function authProvisionsNothing(auth) {
  return auth?.mode === 'none' && auth?.fallback !== 'forward-auth';
}

/** Manifest fields that take a bare string or an array of them. */
function refList(raw) {
  if (typeof raw === 'string') return [raw];
  return Array.isArray(raw) ? raw.filter((r) => typeof r === 'string') : [];
}

/**
 * Images that mean "this service IS a database server" — the case where a
 * file-level copy is crash-consistent at best and hooks are usually wanted.
 * Caches (redis/valkey) are deliberately absent: every app here uses them as
 * rebuildable state, so warning on them would be noise.
 *
 * This is the twin of DATABASE_IMAGE_FAMILIES in try-hola/hola
 * packages/shared/src/contracts.ts, and the two MUST name the same families:
 * this one decides whether an author is warned, that one decides whether the
 * operator's dashboard judges the app's coverage at all. A family only this
 * side knows means a needless warning; a family only that side knows means an
 * app ships with no hooks and no warning. (A family NEITHER side knew is how
 * `pgautoupgrade` — the Postgres image four catalog apps run — ended up
 * rendering as fully quiesced on the dashboard; see try-hola/hola#470.)
 *
 * Matching mirrors `isDatabaseImage`: the last path segment of the image ref,
 * minus tag and digest, matched exactly or as `family-*` / `*-family`, unless
 * the remaining words name a companion role. It used to be a substring regex
 * over the whole `image:` line, which could not tell WHICH service was the
 * database — and per-service is exactly what the plural-participation warning
 * below needs.
 */
const DATABASE_IMAGE_FAMILIES = [
  'postgres',
  'postgresql',
  'pgautoupgrade',
  'pgvector',
  'postgis',
  'timescaledb',
  'mysql',
  'mariadb',
  'percona',
  'mongo',
  'mongodb',
  'mssql',
  'cockroachdb',
  'couchdb',
];

/** Words that make a family name something that TALKS to a database, not one. */
const COMPANION_ROLE_WORDS = new Set([
  'adminer',
  'admin',
  'agent',
  'backup',
  'backups',
  'cli',
  'client',
  'dump',
  'exporter',
  'express',
  'init',
  'operator',
  'proxy',
  'restore',
  'ui',
  'web',
]);

function namesACompanionRole(remainder) {
  return remainder.split('-').some((word) => COMPANION_ROLE_WORDS.has(word));
}

function isDatabaseImage(imageRef) {
  if (typeof imageRef !== 'string' || imageRef.trim().length === 0) return false;
  const withoutDigest = imageRef.split('@')[0] ?? '';
  const lastSlash = withoutDigest.lastIndexOf('/');
  const afterSlash = lastSlash >= 0 ? withoutDigest.slice(lastSlash + 1) : withoutDigest;
  const segment = (withoutTagOf(afterSlash) ?? '').toLowerCase().trim();
  if (!segment) return false;
  return DATABASE_IMAGE_FAMILIES.some((family) => {
    if (segment === family) return true;
    if (segment.startsWith(`${family}-`)) return !namesACompanionRole(segment.slice(family.length + 1));
    if (segment.endsWith(`-${family}`)) return !namesACompanionRole(segment.slice(0, -(family.length + 1)));
    return false;
  });
}

function withoutTagOf(segment) {
  return segment.split(':')[0];
}

/**
 * Service name -> image, for every top-level service in compose.yaml.
 *
 * Line-based rather than a YAML parse, for the same reason `serviceExists` is:
 * this script has no dependencies beyond the ajv it spawns, and every compose
 * in this catalog is uniformly two-space indented under a single top-level
 * `services:` key. A service whose image is set some other way (build:, an
 * anchor) simply doesn't appear, which costs a warning, never a false one.
 */
function composeServiceImages(composeText) {
  const out = new Map();
  let inServices = false;
  let current;
  for (const line of composeText.split('\n')) {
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
    const service = line.match(/^ {2}([A-Za-z0-9][A-Za-z0-9._-]*):\s*$/);
    if (service) {
      current = service[1];
      continue;
    }
    if (!current) continue;
    const image = line.match(/^ {4}image:\s*["']?([^"'\s]+)["']?\s*$/);
    if (image) {
      out.set(current, image[1]);
      current = undefined;
    }
  }
  return out;
}

/** Every compose service whose image names a recognised database family. */
function databaseServices(composeText) {
  return [...composeServiceImages(composeText)]
    .filter(([, image]) => isDatabaseImage(image))
    .map(([service]) => service);
}

/**
 * The two halves of a contract have to agree, and neither the JSON Schema nor the
 * server can enforce that here: the server's coercion is deliberately
 * forward-compatible (it drops what it doesn't recognize and reports a block
 * declared without its `accepts`, rather than failing), which is right at runtime
 * and useless as an authoring gate. This is the gate.
 */
function checkContracts(app, manifest, manifestPath, issues, warnings) {
  const accepts = refList(manifest?.accepts);
  const provides = refList(manifest?.provides);

  for (const ref of accepts) {
    const def = CONTRACTS[ref];
    if (!def) {
      issues.push(`${app}/accepts: "${ref}" is not a known capability contract (${Object.keys(CONTRACTS).join(', ')})`);
      continue;
    }
    if (def.acceptable === false) {
      issues.push(
        `${app}/accepts: "${ref}" has no acceptor side — every install is already a subject by virtue of running, so Hola drops this declaration. Remove it.`,
      );
      continue;
    }
    if (def.blockRequired && manifest?.[def.block] === undefined) {
      issues.push(
        `${app}/accepts: "${ref}" requires a "${def.block}" block — accepting it without one declares participation the app can't deliver`,
      );
    }
  }

  // An auth block that provisions nothing. The server skips provisioning for
  // mode "none" unless a forward-auth fallback gates the app, so accepting
  // auth@1 there would list the app as an SSO participant it isn't.
  if (accepts.includes('auth@1') && authProvisionsNothing(manifest?.auth)) {
    issues.push(
      `${app}/accepts: "auth@1" with auth.mode "none" and no fallback declares participation the app can't deliver — Hola provisions no SSO for it. Remove both the auth block and "auth@1".`,
    );
  }

  for (const ref of provides) {
    const def = CONTRACTS[ref];
    if (!def) {
      issues.push(
        `${app}/provides: "${ref}" is not a known capability contract (${Object.keys(CONTRACTS).join(', ')})`,
      );
      continue;
    }
    if (!def.appProvided) {
      issues.push(
        `${app}/provides: "${ref}" is provided by the Hola platform itself, not by a catalog app — remove it`,
      );
    }
  }

  // A typed block without the declaration — for every contract with a block,
  // auth@1 and push@1 included. Reported rather than repaired: inferring
  // acceptance from the block is exactly the derivation ADR 0004 §2 rejects, and
  // opting an app into a contract on its author's behalf is the opposite of what
  // the declaration is for. The server keys its own warning on the block's
  // presence alone (findUndeclaredAcceptorBlocks in try-hola/hola), whatever the
  // block says, so this does too.
  for (const [ref, def] of Object.entries(CONTRACTS)) {
    if (!def.block) continue;
    if (manifest?.[def.block] !== undefined && !accepts.includes(ref)) {
      const hint =
        ref === 'auth@1' && authProvisionsNothing(manifest.auth)
          ? ' — auth.mode "none" with no fallback provisions nothing, so remove the auth block instead'
          : ' — the block says HOW the app participates, accepts[] says WHETHER it does';
      issues.push(`${app}/accepts: a "${def.block}" block is declared but "${ref}" is missing from accepts[]${hint}`);
    }
  }

  // Coverage warnings. Not errors: whether an app is backed up is the bundle
  // author's call to make, and a new app shouldn't be blocked from merging over
  // it. But it should never be an accident, so say so out loud.
  const composePath = join(dirname(manifestPath), 'compose.yaml');
  if (!existsSync(composePath)) return;
  const composeText = readFileSync(composePath, 'utf8');
  const databases = databaseServices(composeText);
  if (databases.length === 0) return;

  if (!accepts.includes('backup@1')) {
    warnings.push(
      `${app}/accepts: runs a database server (${databases.join(', ')}) but accepts nothing — Hola will report it as UNCOVERED. Declare "backup@1" (with hooks) or say why not.`,
    );
    return;
  }

  // Per DATABASE SERVICE, not per app. An app-level check passes the moment ONE
  // hook exists, which is how postiz shipped with its second Postgres
  // (temporal-postgres) never quiesced — the one case plural participations
  // exist for. The pre-hook is the quiesce, so that is what has to name it.
  const quiesced = new Set(
    backupParticipations(manifest?.backup)
      .map((part) => part.preHook?.service)
      .filter((service) => typeof service === 'string' && service),
  );
  const unquiesced = databases.filter((service) => !quiesced.has(service));
  if (unquiesced.length === 0) return;

  if (quiesced.size === 0) {
    warnings.push(
      `${app}/backup: accepts "backup@1" and runs a database server (${unquiesced.join(', ')}), but declares no pre-hook for it — the snapshot will copy live database files, which is crash-consistent at best.`,
    );
  } else {
    warnings.push(
      `${app}/backup: no participation's preHook names ${unquiesced.map((s) => `"${s}"`).join(', ')} — that database is copied live while the rest of the app is quiesced. Hola renders this app as PARTIALLY covered. Add a participation for it.`,
    );
  }
}

/**
 * `backupExclude` (try-hola/hola#705). The schema checks each entry's shape
 * (the server's own pattern, copied verbatim); what it can't express is that the
 * list means nothing outside `backup@1`: the broker reads it only from apps that
 * accept the contract, so without the declaration it is a silent no-op.
 */
function checkBackupExclude(app, manifest, issues) {
  if (manifest?.backupExclude === undefined) return;
  if (!refList(manifest?.accepts).includes('backup@1')) {
    issues.push(
      `${app}/backupExclude: declared but "backup@1" is missing from accepts[] — Hola reads exclusions only from apps that accept the contract, so the list would do nothing`,
    );
  }
}

/**
 * Push targets (#409). The schema already enforces the shape; these are the
 * semantic rules it can't express — unique ids, a path that stays inside the
 * app's data root, and a postHook naming a real compose service.
 *
 * The server re-checks containment against the real data root (and follows
 * symlinks) before it will push anything, so this is about catching a broken
 * manifest at PR time rather than at push time.
 */
function checkPush(app, manifest, manifestPath, issues) {
  if (!Array.isArray(manifest?.push)) return; // non-array is an ajv failure already

  const seen = new Set();
  let composeText;
  let composeRead = false;

  for (const [i, target] of manifest.push.entries()) {
    if (!target || typeof target !== 'object') continue; // ajv reports the shape
    const at = `${app}/push[${i}]`;

    if (typeof target.id === 'string' && target.id) {
      if (seen.has(target.id)) {
        issues.push(`${at}.id: duplicate push target id "${target.id}"`);
      }
      seen.add(target.id);
    }

    const path = target.path;
    if (typeof path === 'string' && path) {
      if (path.startsWith('/')) {
        issues.push(`${at}.path: "${path}" must be relative to the app data root, not absolute`);
      }
      if (path.split('/').includes('..')) {
        issues.push(`${at}.path: "${path}" must not contain ".." — it would escape the app data root`);
      }
      if (/\s/.test(path)) {
        issues.push(`${at}.path: "${path}" must not contain whitespace`);
      }
    }

    const hookService = target?.postHook?.service;
    if (typeof hookService === 'string' && hookService) {
      if (!composeRead) {
        composeText = readCompose(app, manifestPath, 'push', issues);
        composeRead = true;
      }
      if (composeText !== undefined && !serviceExists(composeText, hookService)) {
        issues.push(`${at}.postHook.service: "${hookService}" does not name a service in compose.yaml`);
      }
    }
  }
}

// --- Compose profiles (try-hola/hola#162) -----------------------------------
//
// Mirrors coerceManifestProfiles in try-hola/hola
// packages/server/src/services/core/manifest-profiles.ts: the server keeps an
// entry with a grammar-valid `key`, falls back to the key for a missing label,
// and silently collapses a duplicate key to its first occurrence. The schema
// rejects every shape the server would drop; these are the rules that need the
// compose file next to the manifest.

/**
 * Each top-level compose service's body lines (indented four spaces or more),
 * line-based for the same reason as `composeServiceImages`.
 */
function composeServiceBlocks(composeText) {
  const out = new Map();
  let inServices = false;
  let current;
  for (const line of composeText.split('\n')) {
    if (/^services:\s*(#.*)?$/.test(line)) {
      inServices = true;
      current = undefined;
      continue;
    }
    if (/^\S/.test(line)) {
      inServices = false;
      current = undefined;
      continue;
    }
    if (!inServices) continue;
    const service = line.match(/^ {2}([A-Za-z0-9][A-Za-z0-9._-]*):\s*(#.*)?$/);
    if (service) {
      current = service[1];
      out.set(current, []);
      continue;
    }
    if (current && /^ {4}/.test(line)) out.get(current).push(line);
  }
  return out;
}

const unquote = (v) => v.trim().replace(/^(["'])(.*)\1$/, '$2');
const indentOf = (line) => line.match(/^ */)[0].length;
const isContent = (line) => line.trim() !== '' && !line.trim().startsWith('#');

/** The value lines nested under a four-space `key:` in a service body. */
function nestedUnder(lines, key) {
  const at = lines.findIndex((l) => new RegExp(`^ {4}${key}:`).test(l));
  if (at < 0) return undefined;
  const inline = lines[at]
    .replace(new RegExp(`^ {4}${key}:`), '')
    .replace(/\s+#.*$/, '')
    .trim();
  const nested = [];
  for (const line of lines.slice(at + 1)) {
    if (!isContent(line)) continue;
    if (indentOf(line) <= 4) break;
    nested.push(line);
  }
  return { inline, nested };
}

/** A four-space `key:` holding a list of names (flow `[a, b]` or block `- a`). */
function serviceList(lines, key) {
  const found = nestedUnder(lines, key);
  if (!found) return [];
  if (found.inline.startsWith('[')) {
    return found.inline
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map(unquote)
      .filter(Boolean);
  }
  return found.nested.filter((l) => /^\s+- /.test(l)).map((l) => unquote(l.replace(/^\s+- /, '')));
}

/**
 * `depends_on` as [{ service, required }]. The long form can say
 * `required: false` (Compose 2.20+), which is the only way a service may depend
 * on one that is switched off by a profile.
 */
function serviceDependencies(lines) {
  const found = nestedUnder(lines, 'depends_on');
  if (!found) return [];
  if (found.inline.startsWith('[')) {
    return serviceList(lines, 'depends_on').map((service) => ({ service, required: true }));
  }
  const deps = [];
  let current;
  for (const line of found.nested) {
    const item = line.match(/^ {6}- (.+)$/);
    if (item) {
      deps.push({ service: unquote(item[1]), required: true });
      current = undefined;
      continue;
    }
    const key = line.match(/^ {6}([A-Za-z0-9][A-Za-z0-9._-]*):\s*(#.*)?$/);
    if (key) {
      current = { service: key[1], required: true };
      deps.push(current);
      continue;
    }
    if (current && /^ {8}required:\s*false\s*(#.*)?$/.test(line)) current.required = false;
  }
  return deps;
}

/**
 * The Compose variable that says whether profile `key` is selected, exactly as
 * profileEnvName in hola's manifest-profiles.ts (try-hola/hola#702): the key
 * uppercased, every character outside [A-Z0-9] replaced by `_`, after
 * `HOLA_PROFILE_`. Two different keys with the same name (`gpu.cuda` and
 * `gpu-cuda`) make Hola refuse the manifest.
 */
function profileEnvName(key) {
  return `HOLA_PROFILE_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/** Service name -> the Compose profiles it belongs to (empty: always started). */
function composeServiceProfiles(composeText) {
  const out = new Map();
  for (const [service, lines] of composeServiceBlocks(composeText)) out.set(service, serviceList(lines, 'profiles'));
  return out;
}

/**
 * Profiles (#162). The server only ever activates profiles the manifest
 * declares, so the two files have to agree:
 *   - every declared key gates at least one service (otherwise the wizard
 *     offers a checkbox that does nothing), and is unique (the server keeps the
 *     first and silently drops the rest), and no two keys share a
 *     HOLA_PROFILE_<KEY> variable (the server refuses the manifest);
 *   - every profile a service names is declared (otherwise that service can
 *     never start);
 *   - the ingress service is never profiled (the app would be unreachable with
 *     the profile off);
 *   - nothing always-on depends on a profiled service unless the dependency
 *     says `required: false` (Compose refuses the project otherwise).
 * Hooks that exec into a profiled service fail while it is off, which is a
 * warning: the author may have meant it.
 */
function checkProfiles(app, manifest, manifestPath, issues, warnings) {
  const declared = Array.isArray(manifest?.profiles) ? manifest.profiles : [];
  const composePath = join(dirname(manifestPath), 'compose.yaml');
  if (!existsSync(composePath)) {
    if (declared.length > 0) issues.push(`${app}/profiles: compose.yaml not found alongside manifest.json`);
    return;
  }
  const composeText = readFileSync(composePath, 'utf8');
  const blocks = composeServiceBlocks(composeText);
  const profilesOf = composeServiceProfiles(composeText);
  const used = new Set([...profilesOf.values()].flat());

  const keys = new Set();
  const envOwner = new Map();
  for (const [i, entry] of declared.entries()) {
    const key = entry?.key;
    if (typeof key !== 'string' || !key) continue; // ajv reports the shape
    if (keys.has(key)) {
      issues.push(`${app}/profiles[${i}].key: duplicate profile "${key}" — Hola keeps the first and drops this one`);
      continue;
    }
    keys.add(key);
    const envName = profileEnvName(key);
    const owner = envOwner.get(envName);
    if (owner !== undefined)
      issues.push(
        `${app}/profiles[${i}].key: "${owner}" and "${key}" both map to the variable ${envName} — Hola refuses the manifest; rename one of them`,
      );
    else envOwner.set(envName, key);
    if (!used.has(key))
      issues.push(
        `${app}/profiles[${i}].key: "${key}" is not named by any service's profiles: in compose.yaml, so enabling it changes nothing`,
      );
  }

  for (const [service, profiles] of profilesOf) {
    for (const profile of profiles) {
      if (!keys.has(profile)) {
        issues.push(
          `${app}/profiles: compose service "${service}" is in profile "${profile}", which the manifest does not declare — Hola never activates an undeclared profile, so the service would never start`,
        );
      }
    }
  }

  const profiled = (service) => (profilesOf.get(service) ?? []).length > 0;
  const ingress = manifest?.ingress?.service;
  if (typeof ingress === 'string' && profiled(ingress)) {
    issues.push(
      `${app}/ingress.service: "${ingress}" is in a Compose profile, so the app has no front door while the profile is off`,
    );
  }

  for (const [service, lines] of blocks) {
    if (profiled(service)) continue;
    for (const dep of serviceDependencies(lines)) {
      if (dep.required && profiled(dep.service)) {
        issues.push(
          `${app}/profiles: always-started service "${service}" depends on "${dep.service}", which is in a profile — Compose refuses the project while that profile is off. Drop the dependency or give it \`required: false\``,
        );
      }
    }
  }

  const hookServices = [
    ...backupParticipations(manifest?.backup).flatMap((part) => [
      [participationField(part, 'preHook.service'), part.preHook?.service],
      [participationField(part, 'postHook.service'), part.postHook?.service],
    ]),
    [
      'auth.oidc.setup.service',
      manifest?.auth?.oidc?.setup ? (manifest.auth.oidc.setup.service ?? manifest?.name) : undefined,
    ],
  ];
  for (const [field, service] of hookServices) {
    if (typeof service === 'string' && profiled(service)) {
      warnings.push(
        `${app}/${field}: "${service}" is in a Compose profile, so this command fails on installs that leave the profile off`,
      );
    }
  }
}

// --- Platform floor: minHolaVersion (try-hola/hola spec 015) ----------------
//
// Mirrors HOLA_VERSION_PATTERN / isValidHolaVersion in try-hola/hola
// packages/shared/src/index.ts: the server refuses (fails closed on) a floor it
// cannot read, so the validator rejects the same strings.
const HOLA_VERSION_RE = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

// Required-class manifest features introduced AFTER floor enforcement shipped,
// with the first Hola release that honours each. A host older than that would
// run the app wrongly or broken, so a manifest that uses one needs a floor at
// least that high. Optional/degradable features (push, profiles, multiInstance,
// ingress.largeUploads, upgrade) never belong here — an older host simply goes
// without them. Empty today: every required-class feature predates enforcement.
// Add a row in the same change that adds such a feature to the schema, e.g.
//   { path: ['auth', 'someNewMode'], since: '0.13.0' },
const REQUIRED_FEATURES_SINCE = [];

// The first Hola release that honours `mcp@1` and carries the platform changes the pilot bundles need
// (try-hola/hola spec 002, slices 02 and 06: the gateway sets each target's Host, and `defaultEnv`
// `upgradeValue`). A bundle declaring `mcp` needs a floor at least this high or an older host would run
// it with its endpoints unread. An ERROR, not a warning (unlike the table above): a host that cannot read
// the block cannot offer the endpoint, and nothing about the bundle tells the operator why.
//
// `0.11.0-rc.19` (tag cli-v0.11.0-rc.19) is the first Hola release carrying them (try-hola/hola#769). A
// pre-release floor is deliberate: Hola orders versions by semver (`compareVersions` in @hola/shared), so
// it admits rc.19, every later release candidate and 0.11.0 itself, and refuses rc.18 and older.
// This constant stays the first release that honours the block. The two pilot bundles set a higher floor
// of their own, `0.11.0-rc.20`: their MCP route under enforced app-network isolation needs
// try-hola/hola#779, which first shipped in rc.20 (on rc.19 the public MCP route answered 502).
const MCP_MIN_HOLA_VERSION = '0.11.0-rc.19';

// The first Hola release whose secret generator mints `generate.kind:
// "base64-standard"` (standard base64 with `=` padding, try-hola/hola#707). An
// older host does not know the kind, so it cannot fill the secret the bundle
// needs: an ERROR, like the mcp floor. `null` means no Hola release mints it
// yet, and every use is refused. Set it to that release's version in the change
// that lets the first bundle use the kind.
const BASE64_STANDARD_MIN_HOLA_VERSION = null;

// The first Hola release that honours `auth.oidc.roleClaim.shape: "array"`
// (try-hola/hola#704). An older host ignores `shape` and emits the claim as a
// plain string, so an app that reads roles from a list claim would get no admin:
// an ERROR, like the base64-standard floor. `null` means no Hola release honours
// it yet, and every use is refused. Set it to that release's version in the
// change that lets the first bundle use it. `shape: "string"` is what every host
// already emits, so it needs no floor.
const ROLE_CLAIM_ARRAY_MIN_HOLA_VERSION = null;

/** Semver precedence (prerelease below its release), like compareVersions in hola. */
function compareHolaVersions(a, b) {
  const parse = (v) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
    return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : null;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (x.pre.length === 0 || y.pre.length === 0) return x.pre.length === y.pre.length ? 0 : x.pre.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

function hasPath(obj, path) {
  let cur = obj;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object' || !(key in cur)) return false;
    cur = cur[key];
  }
  return cur !== undefined;
}

// --- MCP endpoints (try-hola/hola spec 002; contracts/mcp-manifest-block.md) ---
//
// Mirrors coerceManifestMcp / resolveMcpEndpoints in try-hola/hola
// packages/server/src/services/core/manifest-mcp.ts: the server DROPS an entry
// that breaks one of these rules (and finalize marks a compose problem
// `invalid`, which is never consentable); here each is an error, so a bundle
// that would register nothing fails CI instead. The schema already enforces
// every shape; these are the rules it cannot express.

const MCP_PARAM_VALUE_RE = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,63}$/;

function mcpPlaceholders(path) {
  return [...String(path).matchAll(/\{([a-z][a-z0-9]{0,15})\}/g)].map((m) => m[1]);
}

/** The compose facts the server judges an endpoint's service by, read line by line. */
function mcpComposeFacts(lines) {
  const facts = { scaled: false, networkMode: false, onDefault: true };
  const scalar = (key) => {
    const l = lines.find((x) => new RegExp(`^ {4}${key}:`).test(x));
    return l === undefined ? undefined : unquote(l.replace(new RegExp(`^ {4}${key}:`), '').replace(/\s+#.*$/, ''));
  };
  const count = (v) => {
    if (v === undefined || v === '') return false;
    return !(/^\d+$/.test(v) && Number(v) <= 1);
  };
  facts.scaled = count(scalar('scale'));
  const deploy = nestedUnder(lines, 'deploy');
  const replicas = deploy?.nested.map((l) => l.match(/^\s+replicas:\s*(.*?)\s*(#.*)?$/)).find(Boolean);
  if (replicas && count(unquote(replicas[1]))) facts.scaled = true;
  facts.networkMode = scalar('network_mode') !== undefined;
  const networks = nestedUnder(lines, 'networks');
  if (networks) {
    const names = networks.inline.startsWith('[')
      ? networks.inline
          .replace(/^\[|\]$/g, '')
          .split(',')
          .map(unquote)
      : networks.nested
          .filter((l) => indentOf(l) === 6)
          .map((l) => unquote(l.trim().replace(/^-\s*/, '').replace(/:.*$/, '')));
    facts.onDefault = names.includes('default');
  }
  return facts;
}

// Mirrors appDnsNameProblem in try-hola/hola packages/shared/src/compose-validate.ts (hola#738 item 3): the
// platform's reserved names and prefixes, and the deployment routing-name shapes, which an app may not hold.
const RESERVED_DNS_NAMES = new Set([
  'hola-docker-proxy',
  'hola-tailscale',
  'hola-server',
  'hola-server-dev',
  'hola-web',
  'hola-web-dev',
  'traefik',
  'traefik-init',
  'authentik-postgres',
  'authentik-server',
  'authentik-worker',
  'authentik-ldap',
  'hola-contracts',
  'hola-api',
  'hola-mcp-gateway',
  'hola-mcp-auth',
  'hola-mcp-init',
  'mcp-init',
  'mcp-gateway',
  'mcp-auth',
]);
const RESERVED_DNS_PREFIXES = ['hola-', 'authentik-'];
function appDnsNameProblem(name) {
  const n = name.trim().toLowerCase().replace(/\.+$/, '');
  if (RESERVED_DNS_NAMES.has(n) || RESERVED_DNS_PREFIXES.some((p) => n.startsWith(p)))
    return 'a reserved platform name';
  if (/-[0-9a-f]{8}$/i.test(n) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(n))
    return 'the shape of a deployment routing name';
  return undefined;
}

function checkMcp(app, manifest, manifestPath, issues) {
  const block = manifest?.mcp;
  if (block === undefined) return;
  if (!Array.isArray(block)) return; // a non-array is an ajv failure already

  const env = new Map(
    (Array.isArray(manifest.defaultEnv) ? manifest.defaultEnv : [])
      .filter((e) => e && typeof e.key === 'string')
      .map((e) => [e.key, e]),
  );
  const seen = new Set();
  let blocks;
  let composeRead = false;

  for (const [i, ep] of block.entries()) {
    if (!ep || typeof ep !== 'object') continue; // ajv reports the shape
    const at = `${app}/mcp[${i}]`;

    if (typeof ep.id === 'string') {
      if (seen.has(ep.id))
        issues.push(`${at}.id: duplicate MCP endpoint id "${ep.id}" — Hola keeps the first and drops this one`);
      seen.add(ep.id);
    }

    const placeholders = typeof ep.path === 'string' ? mcpPlaceholders(ep.path) : [];
    const params = ep.params && typeof ep.params === 'object' ? Object.keys(ep.params) : [];
    for (const name of new Set(placeholders)) {
      if (!params.includes(name)) issues.push(`${at}.path: placeholder "{${name}}" has no entry in params`);
    }
    for (const name of params) {
      if (!placeholders.includes(name)) issues.push(`${at}.params.${name}: no "{${name}}" placeholder in path`);
    }
    if (placeholders.length > 2) issues.push(`${at}.path: ${placeholders.length} placeholders; at most 2 are allowed`);

    for (const name of params) {
      const key = ep.params[name]?.env;
      if (typeof key !== 'string') continue;
      const entry = env.get(key);
      if (!entry) issues.push(`${at}.params.${name}.env: "${key}" is not a defaultEnv key`);
      else {
        if (entry.isSecret === true)
          issues.push(
            `${at}.params.${name}.env: "${key}" is a secret; a path value is not a credential and may be logged`,
          );
        if (typeof entry.value === 'string' && entry.value !== '' && !MCP_PARAM_VALUE_RE.test(entry.value)) {
          issues.push(
            `${at}.params.${name}.env: the default value of "${key}" is not a path-safe value (${MCP_PARAM_VALUE_RE})`,
          );
        }
      }
    }

    if (ep.auth?.mode === 'bearer' && typeof ep.auth.secretEnv === 'string') {
      const entry = env.get(ep.auth.secretEnv);
      if (!entry) issues.push(`${at}.auth.secretEnv: "${ep.auth.secretEnv}" is not a defaultEnv key`);
      else if (entry.isSecret !== true)
        issues.push(`${at}.auth.secretEnv: "${ep.auth.secretEnv}" must be a defaultEnv entry with isSecret: true`);
    }

    if (typeof ep.service === 'string') {
      const nameProblem = appDnsNameProblem(ep.service);
      if (nameProblem)
        issues.push(`${at}.service: "${ep.service}" is ${nameProblem}; Hola refuses an app service of that name`);
      if (!composeRead) {
        const composeText = readCompose(app, manifestPath, 'mcp', issues);
        blocks = composeText === undefined ? undefined : composeServiceBlocks(composeText);
        composeRead = true;
      }
      if (blocks === undefined) continue;
      if (!blocks.has(ep.service)) {
        issues.push(`${at}.service: "${ep.service}" does not name a service in compose.yaml`);
        continue;
      }
      const facts = mcpComposeFacts(blocks.get(ep.service));
      if (facts.scaled)
        issues.push(`${at}.service: "${ep.service}" may run more than one replica; an MCP endpoint is one container`);
      if (facts.networkMode)
        issues.push(`${at}.service: "${ep.service}" sets network_mode, so it is not on the app's default network`);
      if (!facts.onDefault) issues.push(`${at}.service: "${ep.service}" is not on the default network`);
    }
  }

  const floor = manifest?.minHolaVersion;
  if (typeof floor !== 'string' || !HOLA_VERSION_RE.test(floor)) {
    issues.push(
      `${app}/minHolaVersion: declares mcp but no readable floor — set minHolaVersion to at least ${MCP_MIN_HOLA_VERSION}, the first Hola release that honours mcp@1`,
    );
  } else if (compareHolaVersions(floor, MCP_MIN_HOLA_VERSION) < 0) {
    issues.push(
      `${app}/minHolaVersion: "${floor}" is below ${MCP_MIN_HOLA_VERSION}, the first Hola release that honours mcp@1; an older host would run the bundle with its endpoints unread`,
    );
  }
}

/**
 * `defaultEnv[].upgradeValue` is honoured only by a Hola that carries it (the same release as `mcp@1`, spec 002
 * slice 06): an older host would assign the fresh-install default on upgrade, silently changing an existing
 * install. An ERROR, like the mcp floor, for that reason.
 */
function checkUpgradeValueFloor(app, manifest, issues) {
  const uses = (Array.isArray(manifest?.defaultEnv) ? manifest.defaultEnv : []).filter(
    (e) => e && e.upgradeValue !== undefined,
  );
  if (uses.length === 0) return;
  const floor = manifest?.minHolaVersion;
  if (typeof floor !== 'string' || !HOLA_VERSION_RE.test(floor)) {
    issues.push(
      `${app}/minHolaVersion: uses defaultEnv upgradeValue (${uses.map((e) => e.key).join(', ')}) but declares no readable floor — set minHolaVersion to at least ${MCP_MIN_HOLA_VERSION}`,
    );
  } else if (compareHolaVersions(floor, MCP_MIN_HOLA_VERSION) < 0) {
    issues.push(
      `${app}/minHolaVersion: "${floor}" is below ${MCP_MIN_HOLA_VERSION}, the first Hola release that honours defaultEnv upgradeValue; an older host would give an upgraded install the fresh-install default`,
    );
  }
}

/**
 * A `defaultEnv` entry generating `base64-standard` needs a readable floor at or
 * above `since`, the first Hola release that mints that kind; while `since` is
 * null no release does and the entry is refused outright.
 */
function checkGenerateKinds(app, manifest, issues, since = BASE64_STANDARD_MIN_HOLA_VERSION) {
  if (!Array.isArray(manifest?.defaultEnv)) return;
  const floor = manifest.minHolaVersion;
  for (const [i, entry] of manifest.defaultEnv.entries()) {
    if (entry?.generate?.kind !== 'base64-standard') continue;
    const at = `${app}/defaultEnv[${i}].generate.kind`;
    if (since === null) {
      issues.push(
        `${at}: base64-standard is minted by no released Hola yet (try-hola/hola#707) — use hex, base64 or fernet until the release that ships it`,
      );
    } else if (typeof floor !== 'string' || !HOLA_VERSION_RE.test(floor)) {
      issues.push(
        `${at}: base64-standard needs minHolaVersion at least ${since}, the first Hola release that mints it; an older host could not fill this secret`,
      );
    } else if (compareHolaVersions(floor, since) < 0) {
      issues.push(
        `${at}: base64-standard needs minHolaVersion at least ${since}, the first Hola release that mints it; "${floor}" is below that`,
      );
    }
  }
}

function checkRoleClaimShape(app, manifest, issues, since = ROLE_CLAIM_ARRAY_MIN_HOLA_VERSION) {
  if (manifest?.auth?.oidc?.roleClaim?.shape !== 'array') return;
  const at = `${app}/auth.oidc.roleClaim.shape`;
  const floor = manifest.minHolaVersion;
  if (since === null) {
    issues.push(
      `${at}: "array" is honoured by no released Hola yet (try-hola/hola#704) — an older host emits the claim as a string, so the app would see no admin role`,
    );
  } else if (typeof floor !== 'string' || !HOLA_VERSION_RE.test(floor) || compareHolaVersions(floor, since) < 0) {
    issues.push(
      `${at}: "array" needs minHolaVersion at least ${since}, the first Hola release that honours it; an older host would emit the claim as a string`,
    );
  }
}

function checkMinHolaVersion(app, manifest, issues, warnings, sinceTable = REQUIRED_FEATURES_SINCE) {
  const floor = manifest?.minHolaVersion;
  if (floor !== undefined && (typeof floor !== 'string' || !HOLA_VERSION_RE.test(floor))) {
    issues.push(
      `${app}/minHolaVersion: "${floor}" is not a version ([v]major.minor.patch[-prerelease]) — Hola refuses to install a bundle whose floor it cannot read`,
    );
    return;
  }
  for (const { path, since } of sinceTable) {
    if (!hasPath(manifest, path)) continue;
    if (floor === undefined || compareHolaVersions(floor, since) < 0) {
      warnings.push(
        `${app}/minHolaVersion: uses ${path.join('.')} (honoured from Hola ${since}) but declares ${floor === undefined ? 'no floor' : `floor ${floor}`} — older hosts would run it without that feature. Set minHolaVersion to at least ${since}.`,
      );
    }
  }
}

function validateManifest(manifestPath) {
  const app = appLabel(manifestPath);
  const issues = [];
  const warnings = [];

  const { ok, output } = runAjv(manifestPath);
  if (!ok) {
    issues.push(`${app}: schema validation failed\n${output}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    issues.push(`${app}: failed to parse JSON (${err.message})`);
    return { issues, warnings };
  }

  // `defaultEnv` should be an array; a non-array (e.g. `{}`) is already an ajv
  // failure, so just skip the semantic loop rather than throwing
  // "not iterable" and aborting every remaining manifest in the run.
  if (Array.isArray(manifest.defaultEnv)) {
    for (const entry of manifest.defaultEnv) {
      checkParamSpec(app, entry, issues);
    }
  }

  checkIngressService(app, manifest, manifestPath, issues);
  checkBackupHooks(app, manifest, manifestPath, issues);
  checkPush(app, manifest, manifestPath, issues);
  checkProfiles(app, manifest, manifestPath, issues, warnings);
  checkContracts(app, manifest, manifestPath, issues, warnings);
  checkBackupExclude(app, manifest, issues);
  checkMcp(app, manifest, manifestPath, issues);
  checkUpgradeValueFloor(app, manifest, issues);
  checkGenerateKinds(app, manifest, issues);
  checkRoleClaimShape(app, manifest, issues);
  checkMinHolaVersion(app, manifest, issues, warnings);

  return { issues, warnings };
}

function main() {
  const args = process.argv.slice(2);
  const manifestPaths = args.length > 0 ? args.map((p) => resolve(process.cwd(), p)) : discoverManifests();

  if (manifestPaths.length === 0) {
    console.error('No manifest.json files found to validate.');
    process.exit(1);
  }

  let hadFailure = false;

  for (const manifestPath of manifestPaths) {
    if (!existsSync(manifestPath)) {
      console.error(`${manifestPath}: file not found`);
      hadFailure = true;
      continue;
    }

    const { issues, warnings } = validateManifest(manifestPath);
    const app = appLabel(manifestPath);

    if (issues.length > 0) {
      hadFailure = true;
      console.error(`FAIL ${app}`);
      for (const issue of issues) {
        console.error(`  - ${issue}`);
      }
    } else {
      console.log(`OK   ${app} (${relative(REPO_ROOT, manifestPath)})`);
    }

    // Warnings never set the exit code — they flag a judgement call the author
    // should confirm, not a broken manifest. Printed after the verdict so they
    // read as advice on it either way.
    for (const warning of warnings) {
      console.error(`WARN ${app}`);
      console.error(`  - ${warning}`);
    }
  }

  // Set the code and let the event loop drain naturally — `process.exit()` can
  // truncate buffered stdout/stderr on a pipe (CI), dropping the tail of the
  // per-app FAIL detail even though the exit code is correct.
  process.exitCode = hadFailure ? 1 : 0;
}

// Run only as a script: bin/validate-qualification.mjs imports the compose
// helpers below so the two validators judge "database service" identically.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();

export {
  backupParticipations,
  checkGenerateKinds,
  checkRoleClaimShape,
  composeServiceImages,
  composeServiceProfiles,
  databaseServices,
  isDatabaseImage,
};

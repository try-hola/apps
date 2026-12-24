#!/usr/bin/env node
// The publish gate (try-hola/hola spec 023, research R5): a pure function over
// Trivy JSON reports and the reviewed waivers.
//
//   - fixable means Trivy's Status is "fixed";
//   - a fixable CRITICAL with no valid waiver for (advisory id, image repository) fails;
//   - fixable HIGH is reported and never blocks; unfixed findings never block.
//
// Counts are DISTINCT advisory ids per image and platform (one advisory affecting
// several packages or result targets is one finding, at its highest severity, and
// fixable when any occurrence has a fix).
//
// Usage: node bin/scan-gate.mjs --reports <index.json> [--waivers <file>] [--today <date>]
//   <index.json>: [{app, service, ref, repository, platform, report: "<Trivy JSON path>"}]
// Exit 0 pass, 1 gate failure, 2 anything else.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadWaivers, today as utcToday, WAIVERS_PATH } from './validate-waivers.mjs';

export const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];

/** Map of advisory id → { severity, fixable } for one Trivy JSON report. */
export function findingsOf(report) {
  if (!report || typeof report !== 'object' || report.SchemaVersion !== 2)
    throw new Error('not a Trivy JSON report (SchemaVersion 2)');
  const out = new Map();
  for (const result of report.Results ?? []) {
    for (const v of result.Vulnerabilities ?? []) {
      if (!v.VulnerabilityID) throw new Error('a finding has no VulnerabilityID');
      const severity = SEVERITIES.includes(v.Severity) ? v.Severity : 'UNKNOWN';
      const fixable = v.Status === 'fixed';
      const prev = out.get(v.VulnerabilityID);
      if (!prev) out.set(v.VulnerabilityID, { severity, fixable });
      else {
        if (SEVERITIES.indexOf(severity) < SEVERITIES.indexOf(prev.severity)) prev.severity = severity;
        prev.fixable ||= fixable;
      }
    }
  }
  return out;
}

/** The sorted fixable advisory ids of one severity. */
export function fixableIds(findings, severity) {
  return [...findings]
    .filter(([, f]) => f.severity === severity && f.fixable)
    .map(([id]) => id)
    .sort();
}

/** A waiver applies only to its exact id and repository, between created and expires. */
export function isWaived(waivers, id, repository, now) {
  return waivers.find((w) => w.id === id && w.repository === repository && w.created <= now && now <= w.expires);
}

/**
 * @param entries [{app, service, ref, repository, platform, report}]  report = parsed Trivy JSON
 * @returns { result: 'pass'|'fail', blocking, warnings, applied }
 */
export function gate(entries, waivers, now = utcToday()) {
  const blocking = new Map();
  const warnings = [];
  const applied = new Map();
  for (const e of entries) {
    const findings = findingsOf(e.report);
    for (const id of fixableIds(findings, 'CRITICAL')) {
      const waiver = isWaived(waivers, id, e.repository, now);
      if (waiver)
        applied.set(`${id}\n${e.repository}`, {
          id,
          repository: e.repository,
          expires: waiver.expires,
          reason: waiver.reason,
          ...(waiver.issue !== undefined && { issue: waiver.issue }),
          // try-hola/hola spec 024: carried so finalize can copy it into the summary
          // behind --supersession-data (it never changes the gate's verdict).
          ...(waiver.notAffected !== undefined && { notAffected: waiver.notAffected }),
        });
      else
        blocking.set(`${id}\n${e.ref}\n${e.platform}`, {
          id,
          repository: e.repository,
          platform: e.platform,
          app: e.app,
          service: e.service,
          ref: e.ref,
        });
    }
    const high = fixableIds(findings, 'HIGH').length;
    if (high) warnings.push({ app: e.app, service: e.service, ref: e.ref, platform: e.platform, fixableHigh: high });
  }
  return {
    result: blocking.size ? 'fail' : 'pass',
    blocking: [...blocking.values()],
    warnings,
    applied: [...applied.values()],
  };
}

/** Neutral text: what blocks, what is waived, what is only reported. */
export function describeGate(g) {
  const lines = [`gate: ${g.result}`];
  for (const b of g.blocking)
    lines.push(`BLOCKING fixable CRITICAL ${b.id}: ${b.app} ${b.service} ${b.ref} (${b.platform}), no valid waiver`);
  for (const w of g.applied) lines.push(`waived until ${w.expires}: ${w.id} in ${w.repository}`);
  for (const w of g.warnings)
    lines.push(`WARN ${w.fixableHigh} fixable HIGH: ${w.app} ${w.service} ${w.ref} (${w.platform}); not blocking`);
  return lines.join('\n');
}

function main() {
  const argv = process.argv.slice(2);
  const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const index = opt('--reports');
  if (!index) throw new Error('usage: scan-gate.mjs --reports <index.json> [--waivers <file>] [--today <date>]');
  const now = opt('--today') ?? utcToday();
  const waivers = loadWaivers(resolve(opt('--waivers') ?? WAIVERS_PATH), now);
  const entries = JSON.parse(readFileSync(index, 'utf8')).map((e) => ({
    ...e,
    report: JSON.parse(readFileSync(resolve(dirname(resolve(index)), e.report), 'utf8')),
  }));
  if (entries.length === 0) throw new Error('no reports to gate');
  const g = gate(entries, waivers, now);
  console.log(describeGate(g));
  process.exitCode = g.result === 'pass' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (e) {
    console.error(`FAIL ${e.message}`);
    process.exitCode = 2;
  }
}

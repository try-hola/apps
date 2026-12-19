#!/usr/bin/env node
// Keep the contributor docs honest (try-hola/hola spec 017). Fails when:
//   - the README's "Available apps" table and the bundles under src/ disagree
//     (rows are matched to manifest titles);
//   - docs/contributing/manifest-reference.md has no `### \`<property>\`` section
//     for a top-level property of schemas/manifest.schema.json, or has one for a
//     property the schema no longer has;
//   - docs/qualification.md has no `### \`<case>\`` section for a qualification case;
//   - a contributor doc the README links to is missing.
//
// Usage: node bin/check-docs.mjs [--root <dir>]

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CASES } from './validate-qualification.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const REQUIRED_DOCS = [
  'docs/qualification.md',
  'docs/contributing/quickstart.md',
  'docs/contributing/manifest-reference.md',
  'docs/contributing/review-checklist.md',
  'docs/contributing/release-policy.md',
  'examples/hello-hola/README.md',
];

/** The names in the first column of the table under `## <heading>`, emoji and spacing stripped. */
export function tableNames(markdown, heading) {
  const lines = markdown.split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start < 0) return undefined;
  const names = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2} /.test(line)) break;
    const m = /^\|([^|]*)\|/.exec(line.trim());
    if (!m) continue;
    const cell = m[1].trim();
    if (!cell || /^-+$/.test(cell) || cell === 'App') continue;
    names.push(cell.replace(/^[^\p{L}\p{N}]+/u, '').trim());
  }
  return names;
}

/** The `### \`name\`` headings of a markdown document. */
export function codeHeadings(markdown) {
  return [...markdown.matchAll(/^### `([^`]+)`\s*$/gm)].map((m) => m[1]);
}

function diff(label, expected, actual) {
  const errors = [];
  const a = new Set(actual);
  const e = new Set(expected);
  for (const x of e) if (!a.has(x)) errors.push(`${label}: missing "${x}"`);
  for (const x of a) if (!e.has(x)) errors.push(`${label}: "${x}" is not expected`);
  const seen = new Set();
  for (const x of actual) {
    if (seen.has(x)) errors.push(`${label}: "${x}" is listed twice`);
    seen.add(x);
  }
  return errors;
}

export function checkDocs(root) {
  const errors = [];
  const read = (p) => readFileSync(join(root, p), 'utf8');

  for (const doc of REQUIRED_DOCS) if (!existsSync(join(root, doc))) errors.push(`${doc} is missing`);

  // README table ⇔ the bundles under src/ (what the catalog will advertise).
  const srcDir = join(root, 'src');
  const titles = readdirSync(srcDir)
    .filter((d) => existsSync(join(srcDir, d, 'src', 'manifest.json')) && existsSync(join(srcDir, d, 'package.json')))
    .map((d) => JSON.parse(readFileSync(join(srcDir, d, 'src', 'manifest.json'), 'utf8')).title);
  const readme = read('README.md');
  const rows = tableNames(readme, 'Available apps');
  if (rows === undefined) errors.push('README.md has no "## Available apps" section');
  else errors.push(...diff('README.md "Available apps"', titles, rows));
  for (const doc of REQUIRED_DOCS.filter((d) => d.startsWith('docs/'))) {
    if (!readme.includes(doc)) errors.push(`README.md does not link ${doc}`);
  }

  // Manifest reference ⇔ schema top-level properties.
  if (existsSync(join(root, 'docs/contributing/manifest-reference.md'))) {
    const schema = JSON.parse(read('schemas/manifest.schema.json'));
    errors.push(
      ...diff(
        'docs/contributing/manifest-reference.md',
        Object.keys(schema.properties ?? {}),
        codeHeadings(read('docs/contributing/manifest-reference.md')),
      ),
    );
  }

  // Qualification criteria ⇔ the validator's cases.
  if (existsSync(join(root, 'docs/qualification.md'))) {
    errors.push(...diff('docs/qualification.md', CASES, codeHeadings(read('docs/qualification.md'))));
  }
  return errors;
}

function main() {
  const i = process.argv.indexOf('--root');
  const root = i > 0 ? resolve(process.argv[i + 1]) : REPO_ROOT;
  const errors = checkDocs(root);
  for (const e of errors) console.error(`FAIL ${e}`);
  if (errors.length === 0)
    console.log('OK   contributor docs agree with src/, the manifest schema and the qualification cases');
  process.exitCode = errors.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();

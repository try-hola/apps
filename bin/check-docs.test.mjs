// node --test bin/check-docs.test.mjs — the docs drift checks, on a copy of the repo's docs.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkDocs, codeHeadings, tableNames } from './check-docs.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function copy() {
  const dir = mkdtempSync(join(tmpdir(), 'check-docs-'));
  for (const p of ['README.md', 'docs', 'schemas', 'src', 'examples'])
    cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  return dir;
}
const edit = (dir, file, fn) => writeFileSync(join(dir, file), fn(readFileSync(join(dir, file), 'utf8')));

test('tableNames strips the emoji and skips the header and rule', () => {
  const md =
    '## Available apps\n\n| App | Description |\n| --- | --- |\n| 💰 Actual Budget | x |\n| 🛰️ Remo | y |\n\n## Next\n| Not | this |\n';
  assert.deepEqual(tableNames(md, 'Available apps'), ['Actual Budget', 'Remo']);
  assert.equal(tableNames(md, 'Missing'), undefined);
});

test('codeHeadings reads only level-3 code headings', () => {
  assert.deepEqual(codeHeadings('### `a`\n## `b`\n### `c` \n### d\n'), ['a', 'c']);
});

test('the committed docs pass', () => {
  assert.deepEqual(checkDocs(ROOT), []);
});

test('drift fails: a missing app row, a stale or missing schema section, a missing case, a missing doc', () => {
  const dir = copy();
  try {
    edit(dir, 'README.md', (s) => s.replace(/^\| .*Running Man.*\n/m, '').replace(/^(\| .*Stirling-PDF.*\n)/m, '$1$1'));
    edit(dir, 'docs/contributing/manifest-reference.md', (s) => s.replace('### `push`', '### `pushes`'));
    edit(dir, 'docs/qualification.md', (s) => s.replace('### `restore`', '### restore'));
    rmSync(join(dir, 'docs/contributing/release-policy.md'));
    const errors = checkDocs(dir).join('\n');
    assert.match(errors, /missing "Running Man"/);
    assert.match(errors, /"Stirling-PDF" is listed twice/);
    assert.match(errors, /manifest-reference\.md: missing "push"/);
    assert.match(errors, /"pushes" is not expected/);
    assert.match(errors, /qualification\.md: missing "restore"/);
    assert.match(errors, /release-policy\.md is missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

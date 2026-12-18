// node --test scripts/measure-boxel-ui-usage/psql.test.mts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import {
  COMPLETE_MARKER,
  EXPECTED_SANITY,
  readCopyRows,
  unescapeCopyField,
} from './psql.mts';

const dir = mkdtempSync(join(tmpdir(), 'measure-psql-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

async function read(lines: string[]) {
  let file = join(dir, `stream-${n++}.txt`);
  writeFileSync(file, lines.map((l) => `${l}\n`).join(''));
  let rows: (string | null)[][] = [];
  let count = await readCopyRows(file, 'test', (fields) => rows.push(fields));
  return { count, rows };
}

test('a complete stream', async () => {
  let { count, rows } = await read([
    EXPECTED_SANITY,
    'a\t\\N\tline\\none\\ttab\\\\slash',
    '',
    COMPLETE_MARKER,
  ]);
  assert.equal(count, 1);
  assert.deepEqual(rows, [['a', null, 'line\none\ttab\\slash']]);
});

test('U+2028 and U+2029 inside a field do not end the row', async () => {
  let { count, rows } = await read([
    EXPECTED_SANITY,
    'r\tpath\ta\u2028b\u2029c',
    COMPLETE_MARKER,
  ]);
  assert.equal(count, 1);
  assert.deepEqual(rows, [['r', 'path', 'a\u2028b\u2029c']]);
});

test('a stream without the completion marker fails', async () => {
  await assert.rejects(read([EXPECTED_SANITY, 'a\tb']), /didn't finish/);
});

test('a wrong sanity row fails', async () => {
  await assert.rejects(
    read(['postgres|f', 'a', COMPLETE_MARKER]),
    /sanity check/,
  );
});

test('empty output fails', async () => {
  await assert.rejects(read([]), /no output/);
});

test('output after the marker fails', async () => {
  await assert.rejects(
    read([EXPECTED_SANITY, COMPLETE_MARKER, 'late row']),
    /after the completion marker/,
  );
});

test('octal and hex escapes', () => {
  assert.equal(unescapeCopyField('\\101\\x42'), 'AB');
});

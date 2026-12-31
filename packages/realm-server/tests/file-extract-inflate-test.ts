import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { deflateRawSync, deflateSync } from 'zlib';

import { extractDocxMetadata } from '@cardstack/runtime-common/file-extract/docx-meta-extractor';
import { extractFontMetadata } from '@cardstack/runtime-common/file-extract/font-meta-extractor';
import { extractPdfMetadata } from '@cardstack/runtime-common/file-extract/pdf-meta-extractor';

const MB = 1024 * 1024;

// A ZIP whose parts are all deflated.
function zip(parts: Record<string, string>): Buffer {
  let locals: Buffer[] = [];
  let central: Buffer[] = [];
  let offset = 0;
  for (let [name, text] of Object.entries(parts)) {
    let data = deflateRawSync(text);
    let local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    let entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(text.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    central.push(entry, Buffer.from(name));
    offset += local.length + name.length + data.length;
  }
  let directory = Buffer.concat(central);
  let end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function docx(padding: number) {
  return zip({
    '[Content_Types].xml': '<Types/>',
    'docProps/core.xml': '<p><dc:title>Plan</dc:title></p>',
    'word/document.xml': `<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p>${' '.repeat(padding)}</w:body></w:document>`,
  });
}

function pdf(padding: number) {
  let stream = deflateSync(`1 0 << /Title (Packed) >>${' '.repeat(padding)}`);
  return Buffer.concat([
    Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /Length ${stream.length} >>\nstream\n`,
    ),
    stream,
    Buffer.from('\nendstream\nendobj\ntrailer\n<< /Info 1 0 R >>\n%%EOF'),
  ]);
}

function woff(padding: number) {
  let maxp = Buffer.alloc(6);
  maxp.writeUInt16BE(12, 4);
  let head = Buffer.alloc(54 + padding);
  head.writeUInt16BE(1000, 18);
  let packed = deflateSync(head);
  let header = Buffer.alloc(44 + 2 * 20);
  header.write('wOFF', 0, 'latin1');
  header.writeUInt32BE(0x00010000, 4);
  header.writeUInt16BE(2, 12);
  let offset = header.length;
  for (let [i, [tag, data, length]] of (
    [
      ['head', packed, head.length],
      ['maxp', maxp, maxp.length],
    ] as [string, Buffer, number][]
  ).entries()) {
    let at = 44 + i * 20;
    header.write(tag, at, 'latin1');
    header.writeUInt32BE(offset, at + 4);
    header.writeUInt32BE(data.length, at + 8);
    header.writeUInt32BE(length, at + 12);
    offset += data.length;
  }
  return Buffer.concat([header, packed, maxp]);
}

module(basename(import.meta.filename), function () {
  test('a Word part that inflates without end is left unread', async function (assert) {
    let whole = await extractDocxMetadata(docx(0));
    assert.true(whole.previewJson?.includes('Hello'));
    let bomb = docx(200 * MB);
    assert.true(bomb.length < MB, 'the file is small');
    let { title, previewJson } = await extractDocxMetadata(bomb);
    assert.strictEqual(title, 'Plan', 'the other parts are read');
    assert.strictEqual(previewJson, undefined);
  });

  test('a PDF object stream that inflates without end is left unread', async function (assert) {
    assert.strictEqual((await extractPdfMetadata(pdf(0))).title, 'Packed');
    let bomb = pdf(200 * MB);
    assert.true(bomb.length < MB, 'the file is small');
    let { title, pageCount } = await extractPdfMetadata(bomb);
    assert.strictEqual(title, undefined);
    assert.strictEqual(pageCount, 1, 'the rest of the file is read');
  });

  test('a WOFF table that inflates without end is left unread', async function (assert) {
    assert.strictEqual((await extractFontMetadata(woff(0))).unitsPerEm, 1000);
    let bomb = woff(200 * MB);
    assert.true(bomb.length < MB, 'the file is small');
    let { unitsPerEm, glyphCount } = await extractFontMetadata(bomb);
    assert.strictEqual(unitsPerEm, undefined);
    assert.strictEqual(glyphCount, 12, 'the other tables are read');
  });
});

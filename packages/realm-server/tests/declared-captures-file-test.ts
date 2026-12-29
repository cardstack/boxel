import QUnit from 'qunit';
const { module, test } = QUnit;
import { readFileSync } from 'fs';
import { basename } from 'path';
import { fileURLToPath } from 'url';

import {
  declaredCaptureSpecHash,
  putMedia,
  REALM_AUTHORITY_RENDER,
  captureLedgerSourceURL,
  type CaptureManifest,
} from '@cardstack/runtime-common';
import type { DBAdapter, Realm } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { setupPermissionedRealmCached } from './helpers/index.ts';
import { testRowParity } from './helpers/row-parity.ts';
import { FakeMediaCacheAdapter } from './helpers/fake-media-cache-adapter.ts';
import {
  maxPrerenderHtmlJobId,
  prerenderedHtmlRowFor,
  settlePrerenderHtmlJobs,
} from './helpers/indexing.ts';

const testRealm = new URL('http://127.0.0.1:4445/test/');

// PNG magic — enough to prove a real capture reached the encoder.
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

// Declared captures on a FileDef family, captured on the URL's *file* row.
// The `.mismatch` extension resolves its FileDef class from the realm's own
// `./filedef-mismatch` module (the one realm-supplied entry in
// FILEDEF_CODE_REF_BY_EXTENSION), which is what lets this fixture declare a
// family-level poster slot without touching packages/base.
const FILEDEF_MISMATCH_SOURCE = `
      import { FileDef as BaseFileDef } from "@cardstack/base/file-api";
      import { Component, type CaptureSpec } from "@cardstack/base/card-api";

      // Capture-only: referenced only from the declaration, rendered only by
      // the capture render route.
      class PosterShot extends Component<typeof FileDef> {
        <template>
          <h1>Poster: {{@model.name}}</h1>
        </template>
      }

      export class FileDef extends BaseFileDef {
        static captures: Record<string, CaptureSpec> = {
          poster: {
            render: PosterShot,
            width: 320,
            height: 240,
            keyBy: 'file-content',
            useAsThumbnail: true,
          },
        };
        // Consumes the declared capture in a display format, so the file
        // row's prerendered HTML proves the render context's
        // declaration-derived meta.captures covers file renders: the
        // durable URL must land on the very first pass, when the capture
        // itself runs later in that same pass.
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-poster-url={{@model.captureURLs.poster}}>
              File: {{@model.name}}
            </div>
          </template>
        };
      }
    `;

// A minimal ZIP with every part stored uncompressed — the OOXML container the
// office reader opens. CRCs and timestamps stay zero: the reader addresses
// parts via the central directory and never validates them. Same builder as
// packages/host/tests/unit/office-metadata-extractor-test.ts.
function zipOf(parts: { name: string; content: string }[]): Uint8Array {
  let encoder = new TextEncoder();
  let chunks: Uint8Array[] = [];
  let central: Uint8Array[] = [];
  let offset = 0;

  let u16 = (n: number) => new Uint8Array([n & 0xff, (n >> 8) & 0xff]);
  let u32 = (n: number) =>
    new Uint8Array([
      n & 0xff,
      (n >> 8) & 0xff,
      (n >> 16) & 0xff,
      (n >>> 24) & 0xff,
    ]);
  let concat = (list: Uint8Array[]) => {
    let total = list.reduce((sum, c) => sum + c.length, 0);
    let out = new Uint8Array(total);
    let at = 0;
    for (let c of list) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };

  for (let part of parts) {
    let nameBytes = encoder.encode(part.name);
    let data = encoder.encode(part.content);
    let local = concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0), // method 0 (stored)
      u16(0),
      u16(0),
      u32(0), // crc
      u32(data.length),
      u32(data.length),
      u16(nameBytes.length),
      u16(0),
      nameBytes,
      data,
    ]);
    central.push(
      concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(data.length),
        u32(data.length),
        u16(nameBytes.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        nameBytes,
      ]),
    );
    chunks.push(local);
    offset += local.length;
  }

  let cd = concat(central);
  let eocd = concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(parts.length),
    u16(parts.length),
    u32(cd.length),
    u32(offset),
    u16(0),
  ]);
  return concat([...chunks, cd, eocd]);
}

// A well-formed Word package with an empty body: the extract yields no first
// unit, which is what routes the poster capture to its placeholder branch.
function emptyBodyDocx(): Uint8Array {
  return zipOf([
    { name: '[Content_Types].xml', content: '<?xml version="1.0"?><Types/>' },
    {
      name: 'word/document.xml',
      content:
        '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/></w:body></w:document>',
    },
  ]);
}

function makeFileSystem() {
  return {
    'filedef-mismatch.gts': FILEDEF_MISMATCH_SOURCE,
    'sample.mismatch': 'poster me',
    // Exercises the image family's own declared slots (ImageDef ships the
    // `thumb`; the renditions live on RasterImageDef): SVG keeps the fixture
    // textual while still hitting the SvgDef -> ImageDef chain.
    'picture.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#3b82f6"/></svg>`,
  };
}

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let testDbAdapter: DBAdapter;
  // Module-scoped: the cached fixture rebuilds the DB per test, but the
  // object store is content-addressed so leftovers between tests are
  // harmless.
  let mediaCacheAdapter = new FakeMediaCacheAdapter();

  setupPermissionedRealmCached(hooks, {
    mode: 'beforeEach',
    realmURL: testRealm,
    permissions: {
      '*': ['read'],
    },
    fileSystem: makeFileSystem(),
    mediaCacheAdapter,
    onRealmSetup({ dbAdapter, testRealm: r }) {
      testDbAdapter = dbAdapter;
      realm = r;
    },
  });

  testRowParity(() => ({ realm, dbAdapter: testDbAdapter as PgAdapter }), {
    knownGaps: {
      'sample.mismatch': {
        why: 'the extension’s type is one of the realm’s own, as only tests have, and Node leaves out what its templates import',
        differences: ['component', 'template-factory'].map(
          (name) =>
            `file row deps (whole column) https://packages/@ember/${name}, only in the browser`,
        ),
      },
    },
  });

  async function writeAndSettle(path: string, content: string | Uint8Array) {
    let baseline = await maxPrerenderHtmlJobId(testDbAdapter, realm.url);
    await realm.write(path, content);
    await settlePrerenderHtmlJobs(testDbAdapter, realm.url, {
      afterJobId: baseline,
      timeout: 60000,
    });
  }

  async function declaredLedgerRows(sourceURL: string) {
    return (await testDbAdapter.execute(
      `select capture_spec_hash, source_generation, object_key, lane, source_content_hash from media_cache_ledger where source_url = $1 order by source_generation, capture_spec_hash`,
      { bind: [sourceURL] },
    )) as unknown as {
      capture_spec_hash: string;
      source_generation: number;
      object_key: string;
      lane: string;
      source_content_hash: string | null;
    }[];
  }

  function objectBytes(objectKey: string): Uint8Array | undefined {
    return mediaCacheAdapter.objects.get(objectKey);
  }

  function startsWith(bytes: Uint8Array | undefined, magic: number[]) {
    return !!bytes && magic.every((b, i) => bytes[i] === b);
  }

  async function posterSpecHash() {
    return await declaredCaptureSpecHash('poster', {
      width: 320,
      height: 240,
      keyBy: 'file-content',
      useAsThumbnail: true,
      render: true,
    });
  }

  test("the prerender-html pass captures a file family's declared captures onto the file row", async function (assert) {
    // Distinct from the fixture's bytes: an identical write is a no-op that
    // enqueues no indexing pass for the settle to wait on.
    await writeAndSettle('sample.mismatch', 'poster me, freshly written');

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}sample.mismatch`,
      'file',
    );
    assert.ok(fileRow, 'the file row exists');
    let manifest = fileRow!.captures as CaptureManifest | null;
    assert.ok(manifest, 'the manifest landed on the file row');
    assert.deepEqual(Object.keys(manifest!), ['poster']);

    let poster = manifest!.poster;
    assert.strictEqual(
      poster.specHash,
      await posterSpecHash(),
      'the manifest records the declared capture identity',
    );
    assert.strictEqual(poster.contentType, 'image/png');
    assert.strictEqual(poster.width, 320);
    assert.strictEqual(poster.height, 240);
    assert.true(poster.useAsThumbnail, 'the thumbnail flag rides the manifest');
    assert.ok(
      poster.sourceContentHash,
      'a file-content-keyed slot records the source hash it captured from',
    );

    // The ledger keys the file row's captures on the file's own URL,
    // extension intact — only instance ids shed `.json`. The fixture build
    // captured its own generation's row already (older generations are
    // GC-superseded, not overwritten), so scope to this render's generation.
    let ledger = (
      await declaredLedgerRows(`${testRealm}sample.mismatch`)
    ).filter((row) => row.source_generation === fileRow!.generation);
    assert.strictEqual(
      ledger.length,
      1,
      'one ledger row for the slot at this generation',
    );
    assert.strictEqual(ledger[0].lane, 'declared');
    assert.strictEqual(
      ledger[0].source_content_hash,
      poster.sourceContentHash,
      'the ledger row carries the same source content hash as the manifest',
    );
    assert.ok(
      startsWith(objectBytes(poster.objectKey), PNG_MAGIC),
      'the capture is a PNG',
    );

    let errors = (fileRow!.diagnostics as any)?.captureErrors;
    assert.strictEqual(
      errors,
      undefined,
      'no captureErrors diagnostics on a clean capture',
    );
  });

  test("the ?name= URL serves a file row's capture and the file-meta GET joins meta.captures", async function (assert) {
    await writeAndSettle('sample.mismatch', 'poster me, served');
    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}sample.mismatch`,
      'file',
    );
    let manifest = fileRow!.captures as CaptureManifest;

    let imageResponse = await realm.handle(
      new Request(`${testRealm}_capture/sample.mismatch?name=poster`),
    );
    assert.strictEqual(
      imageResponse!.status,
      200,
      "the named capture URL serves the file row's capture",
    );
    assert.strictEqual(imageResponse!.headers.get('content-type'), 'image/png');
    // The body is a node stream, so the served artifact is pinned by its
    // ETag (the capture content hash) and the bytes verified in the store.
    assert.strictEqual(
      imageResponse!.headers.get('etag'),
      `"${manifest.poster.objectKey}"`,
      'the ETag is the capture content hash',
    );
    assert.ok(
      startsWith(objectBytes(manifest.poster.objectKey), PNG_MAGIC),
      'the served artifact is the PNG',
    );

    let metaResponse = await realm.handle(
      new Request(`${testRealm}sample.mismatch`, {
        headers: { Accept: 'application/vnd.card.file-meta+json' },
      }),
    );
    assert.strictEqual(metaResponse!.status, 200);
    let json = await metaResponse!.json();
    assert.deepEqual(
      json.data.meta.captures,
      {
        poster: {
          url: `${testRealm}_capture/sample.mismatch?name=poster`,
          hash: manifest.poster.objectKey,
          contentType: 'image/png',
          width: 320,
          height: 240,
          deviceScaleFactor: 2,
          useAsThumbnail: true,
        },
      },
      'the file-meta GET joins the manifest into meta.captures',
    );
  });

  test("the file's own prerendered HTML embeds the durable URL via the declaration-derived render context", async function (assert) {
    await writeAndSettle('sample.mismatch', 'poster me, embedded');
    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}sample.mismatch`,
      'file',
    );
    let embedded = JSON.stringify(fileRow!.embedded_html ?? {});
    assert.ok(
      embedded.includes(`_capture/sample.mismatch?name=poster`),
      `the embedded rendering carries the durable capture URL (got: ${embedded.slice(0, 500)})`,
    );
  });

  test('a raster image captures its declared thumb and rendition slots', async function (assert) {
    // A real 1×1 PNG: the meta extractor and the capture components decode
    // actual bytes, and the slots are file-content-keyed.
    await writeAndSettle(
      'photo.png',
      Uint8Array.from(
        atob(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        ),
        (c) => c.charCodeAt(0),
      ),
    );

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}photo.png`,
      'file',
    );
    assert.ok(fileRow, 'the file row exists');
    let manifest = fileRow!.captures as CaptureManifest | null;
    assert.ok(manifest, 'the image captures landed on the file row');
    assert.deepEqual(
      Object.keys(manifest!).sort(),
      ['rendition-1280', 'rendition-640', 'thumb'],
      'a raster declares the thumb plus both renditions',
    );
    assert.true(
      manifest!.thumb.useAsThumbnail,
      'the thumb slot feeds the thumbnail chain',
    );
    assert.strictEqual(manifest!.thumb.contentType, 'image/webp');
    assert.strictEqual(
      manifest!['rendition-640'].deviceScaleFactor,
      1,
      'renditions capture at their declared physical width',
    );
  });

  test('a vector image captures only the thumb — the rendition slots live on RasterImageDef', async function (assert) {
    await writeAndSettle(
      'picture.svg',
      `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#0ea5e9"/></svg>`,
    );

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}picture.svg`,
      'file',
    );
    assert.ok(fileRow, 'the file row exists');
    let manifest = fileRow!.captures as CaptureManifest | null;
    assert.ok(manifest, 'the image captures landed on the file row');
    assert.deepEqual(
      Object.keys(manifest!),
      ['thumb'],
      'an SVG pays for no renditions: srcset excludes vectors and the fitted cell uses thumb, so nothing could consume them',
    );
    assert.true(
      manifest!.thumb.useAsThumbnail,
      'the thumb slot feeds the thumbnail chain',
    );

    // The fitted shell prefers the captured thumbnail: the view model reads
    // the render context's declaration-derived meta.captures, so the
    // file's prerendered fitted HTML embeds the durable thumb URL.
    let fitted = JSON.stringify(fileRow!.fitted_html ?? {});
    assert.ok(
      fitted.includes(`_capture/picture.svg?name=thumb`),
      `the fitted rendering carries the captured thumbnail URL (got: ${fitted.slice(0, 500)})`,
    );
  });

  test('the PDF family captures a first-page poster onto the file row', async function (assert) {
    let pdfBytes = new Uint8Array(
      readFileSync(
        fileURLToPath(
          new URL(
            '../../experiments-realm/filedef-fixtures/samples/pdf-simple.pdf',
            import.meta.url,
          ),
        ),
      ),
    );
    await writeAndSettle('doc.pdf', pdfBytes);

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}doc.pdf`,
      'file',
    );
    assert.ok(fileRow, 'the file row exists');
    let manifest = fileRow!.captures as CaptureManifest | null;
    assert.ok(manifest?.poster, 'the first-page poster landed on the file row');
    assert.true(
      manifest!.poster.useAsThumbnail,
      'the poster feeds the thumbnail chain',
    );
    assert.strictEqual(manifest!.poster.contentType, 'image/png');
    assert.ok(
      startsWith(objectBytes(manifest!.poster.objectKey), PNG_MAGIC),
      'the capture is a PNG',
    );

    // The fitted shell prefers the captured poster over the typed page
    // placeholder, via the view model's thumbnail seam.
    let fitted = JSON.stringify(fileRow!.fitted_html ?? {});
    assert.ok(
      fitted.includes(`_capture/doc.pdf?name=poster`),
      `the fitted rendering carries the poster URL (got: ${fitted.slice(0, 500)})`,
    );
  });

  // One assertion body across the three families, so the docx / pptx / xlsx
  // fixtures each exercise their own poster template branch (the document
  // text flow, the deck's title slide, the workbook's first sheet) against
  // the same land-on-the-file-row contract.
  for (let { family, fixture, file } of [
    { family: 'word', fixture: 'docx-simple.docx', file: 'memo.docx' },
    { family: 'presentation', fixture: 'pptx-simple.pptx', file: 'deck.pptx' },
    { family: 'spreadsheet', fixture: 'xlsx-simple.xlsx', file: 'sheet.xlsx' },
  ]) {
    test(`the Office family captures a first-page poster onto the file row (${family})`, async function (assert) {
      let bytes = new Uint8Array(
        readFileSync(
          fileURLToPath(
            new URL(
              `../../experiments-realm/filedef-fixtures/samples/${fixture}`,
              import.meta.url,
            ),
          ),
        ),
      );
      await writeAndSettle(file, bytes);

      let fileRow = await prerenderedHtmlRowFor(
        testDbAdapter,
        `${testRealm}${file}`,
        'file',
      );
      assert.ok(fileRow, 'the file row exists');
      let manifest = fileRow!.captures as CaptureManifest | null;
      assert.ok(manifest?.poster, 'the poster landed on the file row');
      assert.true(
        manifest!.poster.useAsThumbnail,
        'the poster feeds the thumbnail chain',
      );
      assert.ok(
        startsWith(objectBytes(manifest!.poster.objectKey), PNG_MAGIC),
        'the capture is a PNG',
      );
      let fitted = JSON.stringify(fileRow!.fitted_html ?? {});
      assert.ok(
        fitted.includes(`_capture/${file}?name=poster`),
        `the fitted rendering carries the poster URL (got: ${fitted.slice(
          0,
          500,
        )})`,
      );
    });
  }

  test('an office file whose extraction yields no first unit captures the typed-placeholder poster', async function (assert) {
    // A valid OOXML package whose document body carries no text: the office
    // extract succeeds but yields no preview payload, so the capture
    // component takes its typed-placeholder branch. Garbage bytes under a
    // `.docx` name would not reach that branch at all — the parser's
    // FileContentMismatchError falls the file back to plain FileDef, which
    // declares no poster slot.
    await writeAndSettle('empty.docx', emptyBodyDocx());

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}empty.docx`,
      'file',
    );
    assert.ok(fileRow, 'the file row exists');
    let manifest = fileRow!.captures as CaptureManifest | null;
    // The capture must land rather than decline: the prerendered fitted cell
    // serves the declaration-injected poster URL with no image fallback, so
    // a declined slot would leave the tile an empty box. The component's
    // placeholder branch is what keeps the degenerate capture informative.
    assert.ok(
      manifest?.poster,
      'the placeholder poster landed on the file row',
    );
    assert.true(
      manifest!.poster.useAsThumbnail,
      'the poster feeds the thumbnail chain',
    );
    assert.ok(
      startsWith(objectBytes(manifest!.poster.objectKey), PNG_MAGIC),
      'the capture is a PNG',
    );
    let fitted = JSON.stringify(fileRow!.fitted_html ?? {});
    assert.ok(
      fitted.includes(`_capture/empty.docx?name=poster`),
      `the fitted rendering carries the poster URL (got: ${fitted.slice(
        0,
        500,
      )})`,
    );
  });

  test('a corrupt PDF captures no poster and the fitted cell keeps the placeholder', async function (assert) {
    // Not a PDF at all: the capture component's decode fails and it swaps
    // its readiness signal for `data-capture-failed`, so the slot's
    // capture fails immediately (never stalling the engine's pending
    // budget) — no manifest entry may land, or the blank white capture box
    // would masquerade as a first page in every grid.
    await writeAndSettle(
      'broken.pdf',
      new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0xde, 0xad, 0xbe, 0xef]),
    );

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}broken.pdf`,
      'file',
    );
    assert.ok(fileRow, 'the file row still indexes');
    let manifest = fileRow!.captures as CaptureManifest | null;
    assert.notOk(
      manifest?.poster,
      'no poster entry lands for an undecodable document',
    );
    // No capture was ever persisted: the ledger is the durable signal here.
    // (Per-pass failure diagnostics and the retry lane's failure-cap
    // bookkeeping have their own coverage; which pass's diagnostics survive
    // on the row depends on how many retries ran before settle.)
    assert.strictEqual(
      (await declaredLedgerRows(`${testRealm}broken.pdf`)).length,
      0,
      'no ledger row lands for an undecodable document',
    );
    // The declaration-derived injection still embeds the durable URL — it is
    // class-level and cannot know this document is unreadable. With no
    // manifest entry, that URL stays an uncaptured 404 miss; the fitted
    // cell's image fallback is what keeps the tile presentable.
    let fitted = JSON.stringify(fileRow!.fitted_html ?? {});
    assert.ok(
      fitted.includes(`_capture/broken.pdf?name=poster`),
      'the injected durable URL is embedded regardless of capture outcome',
    );
  });

  test("an alias-addressed request serves from the matched row's own ledger spelling", async function (assert) {
    // A `.json` card is the one URL two live rows answer: the instance row
    // (alias sheds `.json`) and the JsonFileDef file row (same alias). No
    // realm-suppliable family can declare slots on `.json` — the extension
    // registry is static — so the file row's manifest and ledger row are
    // seeded here exactly as a slotted family's capture would persist them:
    // manifest on the type-'file' prerendered row, ledger keyed on the file's
    // own URL, extension intact. What this pins is the serving contract those
    // writes rely on: the `?name=` route must derive the ledger key from the
    // matched row's canonical `url`, never the request's spelling — an
    // alias-addressed hit otherwise resolves the manifest and then misses the
    // ledger — and a URL both rows answer must fall through the manifest-less
    // instance row to the file row that actually holds the name.
    await writeAndSettle(
      'note.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: { title: 'Note' },
          meta: {
            adoptsFrom: {
              module: 'https://cardstack.com/base/card-api',
              name: 'CardDef',
            },
          },
        },
      }),
    );
    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}note.json`,
      'file',
    );
    assert.ok(fileRow, 'the .json URL has a file row');
    let instanceRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}note.json`,
      'instance',
    );
    assert.ok(instanceRow, 'and an instance row — both answer the URL');

    let specHash = await posterSpecHash();
    let bytes = new Uint8Array([...PNG_MAGIC, 1, 2, 3]);
    let ledgerSourceURL = captureLedgerSourceURL(
      `${testRealm}note.json`,
      'file',
    );
    assert.strictEqual(
      ledgerSourceURL,
      `${testRealm}note.json`,
      'a file capture keys on the extension-intact URL',
    );
    let { objectKey } = await putMedia(testDbAdapter, mediaCacheAdapter, {
      renderedAs: REALM_AUTHORITY_RENDER,
      realmURL: testRealm.href,
      sourceURL: ledgerSourceURL,
      captureSpecHash: specHash,
      sourceGeneration: Number(fileRow!.generation),
      bytes,
      contentType: 'image/png',
      lane: 'declared',
    });
    let manifest: CaptureManifest = {
      poster: {
        specHash,
        objectKey,
        contentType: 'image/png',
        width: 320,
        height: 240,
        deviceScaleFactor: 2,
      },
    };
    await testDbAdapter.execute(
      `update prerendered_html set captures = $1 where url = $2 and type = 'file'`,
      { bind: [JSON.stringify(manifest), `${testRealm}note.json`] },
    );

    // The alias spelling: the instance row is read first (no registered
    // extension on the path), holds no `poster`, and the loop falls through
    // to the file row — matched on `file_alias`, so only the row's own
    // canonical url can key the ledger.
    let aliasResponse = await realm.handle(
      new Request(`${testRealm}_capture/note?name=poster`),
    );
    assert.strictEqual(
      aliasResponse!.status,
      200,
      'the alias-addressed request serves the capture',
    );
    assert.strictEqual(
      aliasResponse!.headers.get('etag'),
      `"${objectKey}"`,
      'and it is the seeded artifact',
    );

    // The extension spelling reads the file row first (`urlNamesFile`) and
    // matches it on `url` directly.
    let extensionResponse = await realm.handle(
      new Request(`${testRealm}_capture/note.json?name=poster`),
    );
    assert.strictEqual(
      extensionResponse!.status,
      200,
      'the extension-addressed request serves the same capture',
    );
    assert.strictEqual(
      extensionResponse!.headers.get('etag'),
      `"${objectKey}"`,
    );
  });

  test('the video family captures a poster frame onto the file row', async function (assert) {
    let webmBytes = new Uint8Array(
      readFileSync(
        fileURLToPath(
          new URL(
            '../../experiments-realm/filedef-fixtures/samples/webm-simple.webm',
            import.meta.url,
          ),
        ),
      ),
    );
    await writeAndSettle('clip.webm', webmBytes);

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}clip.webm`,
      'file',
    );
    assert.ok(fileRow, 'the file row exists');
    let manifest = fileRow!.captures as CaptureManifest | null;
    assert.ok(manifest?.poster, 'the poster frame landed on the file row');
    assert.true(
      manifest!.poster.useAsThumbnail,
      'the poster feeds the thumbnail chain',
    );
    assert.strictEqual(
      manifest!.poster.contentType,
      'image/jpeg',
      'a photographic frame captures as jpeg',
    );
    // JPEG SOI marker.
    assert.ok(
      startsWith(objectBytes(manifest!.poster.objectKey), [0xff, 0xd8]),
      'the capture is a JPEG',
    );
    let fitted = JSON.stringify(fileRow!.fitted_html ?? {});
    assert.ok(
      fitted.includes(`_capture/clip.webm?name=poster`),
      `the fitted rendering carries the poster URL (got: ${fitted.slice(0, 500)})`,
    );
  });

  test('an undecodable video captures no poster', async function (assert) {
    // A WebM/EBML header followed by garbage: the element fires `error`, and
    // the capture component swaps its readiness signal for
    // `data-capture-failed`, so the slot fails immediately. No manifest
    // entry may land — resolving readiness instead would persist the empty
    // capture box as a solid black poster and serve it as the thumbnail for
    // the life of these bytes.
    await writeAndSettle(
      'broken.webm',
      new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0xde, 0xad, 0xbe, 0xef]),
    );

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}broken.webm`,
      'file',
    );
    assert.ok(fileRow, 'the file row still indexes');
    let manifest = fileRow!.captures as CaptureManifest | null;
    assert.notOk(
      manifest?.poster,
      'no poster entry lands for an undecodable video',
    );
    assert.strictEqual(
      (await declaredLedgerRows(`${testRealm}broken.webm`)).length,
      0,
      'no ledger row lands for an undecodable video',
    );
  });

  test('the 3D family captures a rendered still onto the file row', async function (assert) {
    let glbBytes = new Uint8Array(
      readFileSync(
        fileURLToPath(
          new URL(
            '../../experiments-realm/filedef-fixtures/samples/glb-simple.glb',
            import.meta.url,
          ),
        ),
      ),
    );
    await writeAndSettle('part.glb', glbBytes);

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}part.glb`,
      'file',
    );
    assert.ok(fileRow, 'the file row exists');
    let manifest = fileRow!.captures as CaptureManifest | null;
    // A missing still names the slot's recorded failure, such as the tab
    // having no WebGL context.
    assert.ok(
      manifest?.poster,
      `the rendered still landed on the file row (captureErrors: ${JSON.stringify(
        fileRow!.diagnostics?.captureErrors,
      )})`,
    );
    assert.true(
      manifest!.poster.useAsThumbnail,
      'the still feeds the thumbnail chain',
    );
    assert.ok(
      startsWith(objectBytes(manifest!.poster.objectKey), PNG_MAGIC),
      'the capture is a PNG',
    );
    let fitted = JSON.stringify(fileRow!.fitted_html ?? {});
    assert.ok(
      fitted.includes(`_capture/part.glb?name=poster`),
      `the fitted rendering carries the still URL (got: ${fitted.slice(0, 500)})`,
    );
  });

  test('an unparsable 3D model captures no still', async function (assert) {
    // A GLB magic header followed by garbage: the loader rejects, and the
    // capture component swaps its readiness signal for
    // `data-capture-failed`, so the slot fails immediately. No manifest
    // entry may land — resolving readiness instead would persist the empty
    // capture box as a blank white still and serve it as the thumbnail for
    // the life of these bytes.
    await writeAndSettle(
      'broken.glb',
      new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0xde, 0xad, 0xbe, 0xef]),
    );

    let fileRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}broken.glb`,
      'file',
    );
    assert.ok(fileRow, 'the file row still indexes');
    let manifest = fileRow!.captures as CaptureManifest | null;
    assert.notOk(
      manifest?.poster,
      'no poster entry lands for an unparsable model',
    );
    assert.strictEqual(
      (await declaredLedgerRows(`${testRealm}broken.glb`)).length,
      0,
      'no ledger row lands for an unparsable model',
    );
  });

  test('an unchanged file carries its capture forward; a content change recaptures', async function (assert) {
    await writeAndSettle('sample.mismatch', 'carry me');
    let firstRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}sample.mismatch`,
      'file',
    );
    let firstManifest = firstRow!.captures as CaptureManifest;
    let ledgerAfterFirstWrite = await declaredLedgerRows(
      `${testRealm}sample.mismatch`,
    );

    // Re-render without a byte change: rewriting identical bytes is a no-op
    // write, so the pass comes from invalidating a dependency instead — the
    // family module every .mismatch file row depends on. The
    // file-content-keyed slot then skips the Chrome capture and copies the
    // prior manifest entry; no new ledger row appears.
    await writeAndSettle(
      'filedef-mismatch.gts',
      `${FILEDEF_MISMATCH_SOURCE}\n// touched to invalidate dependents\n`,
    );
    let secondRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}sample.mismatch`,
      'file',
    );
    let secondManifest = secondRow!.captures as CaptureManifest;
    assert.ok(
      secondRow!.generation > firstRow!.generation,
      'the rewrite produced a fresh pass',
    );
    assert.deepEqual(
      secondManifest.poster,
      firstManifest.poster,
      "the unchanged file's manifest entry carried forward",
    );
    let ledgerAfterCarryForward = await declaredLedgerRows(
      `${testRealm}sample.mismatch`,
    );
    assert.strictEqual(
      ledgerAfterCarryForward.length,
      ledgerAfterFirstWrite.length,
      'no new ledger row on a carry-forward',
    );

    // A content change must recapture: new ledger row at the new generation,
    // manifest keyed by the new source hash.
    await writeAndSettle('sample.mismatch', 'carry me, but changed');
    let thirdRow = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}sample.mismatch`,
      'file',
    );
    let thirdManifest = thirdRow!.captures as CaptureManifest;
    assert.notStrictEqual(
      thirdManifest.poster.sourceContentHash,
      firstManifest.poster.sourceContentHash,
      'the recapture keys on the new content hash',
    );
    let ledgerAfterChange = await declaredLedgerRows(
      `${testRealm}sample.mismatch`,
    );
    assert.strictEqual(
      ledgerAfterChange.length,
      ledgerAfterCarryForward.length + 1,
      'the content change persisted a fresh capture',
    );
  });
});

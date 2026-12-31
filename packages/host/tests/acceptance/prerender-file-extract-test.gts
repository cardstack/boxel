import type Transition from '@ember/routing/transition';
import { visit, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import {
  baseRealm,
  baseRRI,
  buildToolFunctionNameFromResolvedRef,
  FILEDEF_CODE_REF_BY_EXTENSION,
  type FileExtractResponse,
  type Realm,
  type RenderRouteOptions,
  type ResolvedCodeRef,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';

import type RenderFileExtractRoute from '@cardstack/host/routes/render/file-extract';
import type RenderStoreService from '@cardstack/host/services/render-store';
import { scheduleNativeTimeout } from '@cardstack/host/utils/render-timer-stub';

import {
  getDbAdapter,
  setupLocalIndexing,
  setupOnSave,
  setupRealmCacheTeardown,
  testRealmURL,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  withCachedRealmSetup,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';

module('Acceptance | prerender | file-extract', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupRealmCacheTeardown(hooks);

  let realm: Realm;
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
  });

  const renderPath = (
    url: string,
    renderOptions: RenderRouteOptions,
    nonce = 0,
  ) =>
    `/render/${encodeURIComponent(url)}/${nonce}/${encodeURIComponent(
      JSON.stringify(renderOptions),
    )}/file-extract`;

  const fileDefCodeRef = (
    moduleName: string,
    name: string,
  ): ResolvedCodeRef => ({
    module: new URL(moduleName, testRealmURL).href as RealmResourceIdentifier,
    name,
  });

  const fileURL = (path: string) => new URL(path, testRealmURL).href;

  async function captureFileExtractResult(
    expectedStatus?: 'ready' | 'error',
  ): Promise<FileExtractResponse> {
    await waitUntil(
      () => {
        let container = document.querySelector(
          '[data-prerender-file-extract]',
        ) as HTMLElement | null;
        if (!container) {
          return false;
        }
        let status = container.getAttribute(
          'data-prerender-file-extract-status',
        );
        if (!status) {
          return false;
        }
        if (expectedStatus && status !== expectedStatus) {
          return false;
        }
        return status === 'ready' || status === 'error';
      },
      { timeout: 5000 },
    );

    let container = document.querySelector(
      '[data-prerender-file-extract]',
    ) as HTMLElement | null;
    if (!container) {
      throw new Error(
        'captureFileExtractResult: missing [data-prerender-file-extract] container after wait',
      );
    }
    let pre = container.querySelector('pre');
    let text = pre?.textContent?.trim() ?? '';
    return JSON.parse(text) as FileExtractResponse;
  }

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () => {
      ({ realm } = await setupAcceptanceTestRealm({
        mockMatrixUtils,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'filedef-success.gts': `
          import { FileDef as BaseFileDef } from "${baseRealm.url}file-api";

          export class SuccessDef extends BaseFileDef {
            static async extractAttributes(url) {
              return {
                url,
                name: "custom-success",
                contentType: "text/plain",
                custom: true,
              };
            }
          }
        `,
          'filedef-refused.gts': `
          import { FileDef as BaseFileDef } from "${baseRealm.url}file-api";

          export class RefusedDef extends BaseFileDef {
            static async extractAttributes(url, getStream, options) {
              window.dispatchEvent(
                new CustomEvent("boxel-auth-error", {
                  detail: { status: 403, message: "refused elsewhere" },
                }),
              );
              return await super.extractAttributes(url, getStream, options);
            }
          }
        `,
          'filedef-mismatch.gts': `
          import {
            FileDef as BaseFileDef,
            FileContentMismatchError,
          } from "${baseRealm.url}file-api";

          export class MismatchDef extends BaseFileDef {
            static async extractAttributes() {
              throw new FileContentMismatchError("content mismatch");
            }
          }
        `,
          'filedef-throws.gts': `
          import { FileDef as BaseFileDef } from "${baseRealm.url}file-api";

          export class ThrowingDef extends BaseFileDef {
            static async extractAttributes() {
              throw new Error("boom");
            }
          }
        `,
          'filedef-stream-retry.gts': `
          import { FileDef as BaseFileDef } from '@cardstack/base/file-api';
          const attempts = [];
          async function failAfterPrefix(getStream) {
            const stream = await getStream();
            if (!(stream instanceof ReadableStream)) throw new Error('Expected stream');
            attempts.push(stream);
            await stream.getReader().read();
            throw new Error('Try parent after reading a prefix');
          }
          export class RetryParent extends BaseFileDef {
            static async extractAttributes(url, getStream) {
              const stream = await getStream();
              if (!(stream instanceof ReadableStream)) throw new Error('Retry was buffered');
              if (attempts.includes(stream)) throw new Error('Retry reused a consumed stream');
              const reader = stream.getReader();
              const { value } = await reader.read();
              await reader.cancel();
              reader.releaseLock();
              return { url, name: 'streamed-retry', contentType: 'text/plain', retryCount: attempts.length, firstByte: value[0] };
            }
          }
          export class RetryMiddle extends RetryParent {
            static async extractAttributes(url, getStream) { return failAfterPrefix(getStream); }
          }
          export class RetryLeaf extends RetryMiddle {
            static async extractAttributes(url, getStream) { return failAfterPrefix(getStream); }
          }
        `,
          'filedef-missing.gts': `
          export const NotFileDef = {};
        `,
          'filedef-passthrough.gts': `
          import { FileDef as BaseFileDef } from "${baseRealm.url}file-api";

          // Inherits the base extractAttributes unchanged, so it exercises the
          // base hash/size handling (including the provided-options shortcut).
          export class PassthroughDef extends BaseFileDef {}
        `,
          'greet-tool.ts': `
          import { Command } from '@cardstack/runtime-common';
          import { CardDef, field, contains } from "${baseRealm.url}card-api";
          import StringField from "${baseRealm.url}string";

          export class GreetInput extends CardDef {
            @field greeting = contains(StringField);
          }

          export default class GreetCommand extends Command {
            description = 'Sends a greeting';

            async getInputType() {
              return GreetInput;
            }

            async run() {
              return undefined;
            }
          }
        `,
          'skills/greeting/SKILL.md': `---
name: greeting
description: A skill that greets
boxel:
  kind: skill
  tools:
    - codeRef:
        module: ../../greet-tool
        name: default
      requiresApproval: false
    - codeRef:
        module: '@cardstack/boxel-host/tools/switch-submode'
        name: default
---
# Greeting

Greets people.
`,
          'skills/broken-tool/SKILL.md': `---
name: broken-tool
boxel:
  kind: skill
  tools:
    - codeRef:
        module: ./missing-tool
        name: default
    - codeRef:
        module: ../../greet-tool
        name: default
---
# Broken Tool

One of my tools does not exist.
`,
          'recipe.md': `---
name: pasta
boxel:
  kind: recipe
  tools:
    - codeRef:
        module: ../greet-tool
        name: default
---
# Pasta
`,
          'sample.txt': 'hello world',
          'mismatch.txt': 'mismatch content',
        },
      }));
    });
  });

  hooks.afterEach(function () {
    delete (globalThis as any).__renderModel;
  });

  test('returns an error when the render model is missing', async function (assert) {
    let route = this.owner.lookup(
      'route:render/file-extract',
    ) as RenderFileExtractRoute;
    (route as any).modelFor = () => undefined;
    delete (globalThis as any).__renderModel;

    let result = await route.model({}, {} as Transition);
    assert.strictEqual(result.status, 'error');
    assert.ok(result.error, 'includes a render error');
  });

  test('returns an error when fileExtract is not enabled', async function (assert) {
    let route = this.owner.lookup(
      'route:render/file-extract',
    ) as RenderFileExtractRoute;
    let aborted = false;
    let transition = { abort: () => (aborted = true) } as unknown as Transition;
    (route as any).modelFor = () => undefined;
    (globalThis as any).__renderModel = {
      cardId: fileURL('sample.txt'),
      nonce: '0',
      renderOptions: { clearCache: true },
    };

    let result = await route.model({}, transition);
    assert.ok(aborted, 'aborts the transition');
    assert.strictEqual(result.status, 'error');
    assert.ok(result.error, 'includes a render error');
  });

  test('uses the provided FileDef to extract attributes', async function (assert) {
    let url = fileURL('sample.txt');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: fileDefCodeRef('filedef-success', 'SuccessDef'),
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.status, 'ready');
    assert.true(result.searchDoc?.custom, 'uses custom extractor');
    assert.ok(
      result.deps.includes(
        fileDefCodeRef('filedef-success', 'SuccessDef').module,
      ),
      'deps include custom file def module',
    );
  });

  test('uses the provided contentHash and contentSize without re-reading the file', async function (assert) {
    // The indexer forwards the realm's already-persisted hash/size so the base
    // FileDef.extractAttributes skips its buffered MD5/size pass. Sentinel
    // values that deliberately do NOT match 'hello world' prove they are used
    // verbatim — a recompute would yield the real md5 and a size of 11.
    let url = fileURL('sample.txt');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: fileDefCodeRef('filedef-passthrough', 'PassthroughDef'),
        fileContentHash: 'sentinel-content-hash',
        fileContentSize: 4242,
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.status, 'ready');
    assert.strictEqual(
      result.searchDoc?.contentHash,
      'sentinel-content-hash',
      'uses the provided content hash instead of recomputing it',
    );
    assert.strictEqual(
      result.searchDoc?.contentSize,
      4242,
      'uses the provided content size instead of re-reading the file',
    );
  });

  test('stamps the provided timestamps onto the resource meta', async function (assert) {
    // The indexer forwards the timestamps it writes to the file's index row,
    // so the resource the fileRender pass hydrates carries the same
    // `meta.lastModified` / `meta.resourceCreatedAt` the realm serves on a
    // live file-meta read. The FileDef shells render the modified time from
    // them; a resource without them prerenders HTML that omits it.
    let url = fileURL('sample.txt');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: fileDefCodeRef('filedef-success', 'SuccessDef'),
        fileLastModified: 1_633_516_195,
        fileCreatedAt: 1_537_321_980,
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.status, 'ready');
    assert.strictEqual(
      result.resource?.meta.lastModified,
      1_633_516_195,
      'the provided lastModified lands in meta',
    );
    assert.strictEqual(
      result.resource?.meta.resourceCreatedAt,
      1_537_321_980,
      'the provided createdAt lands in meta as resourceCreatedAt',
    );
  });

  test('reads the timestamps off the file response when none are provided', async function (assert) {
    // The interactive extract paths (the store's in-render fallback, a room
    // attachment) have no index row to forward from. The base extractor
    // fetches the file, and the realm stamps `last-modified` on that response.
    let url = fileURL('sample.txt');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: fileDefCodeRef('filedef-passthrough', 'PassthroughDef'),
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.status, 'ready');
    assert.strictEqual(
      typeof result.resource?.meta.lastModified,
      'number',
      'lastModified is read off the file response',
    );
  });

  test('falls back when the FileDef module is missing extractAttributes', async function (assert) {
    let url = fileURL('sample.txt');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: fileDefCodeRef('filedef-missing', 'MissingDef'),
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.status, 'ready');
    assert.strictEqual(result.searchDoc?.name, 'sample.txt');
    assert.ok(result.error, 'includes the original extraction error');
  });

  test('each extraction fallback receives a fresh stream after a partial read', async function (assert) {
    await visit(
      renderPath(fileURL('sample.txt'), {
        fileExtract: true,
        fileDefCodeRef: fileDefCodeRef('filedef-stream-retry', 'RetryLeaf'),
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.searchDoc?.name, 'streamed-retry');
    assert.strictEqual(
      result.searchDoc?.retryCount,
      2,
      'both fallbacks stayed streamed',
    );
    assert.strictEqual(
      result.searchDoc?.firstByte,
      104,
      'each stream starts at the first byte',
    );
  });

  test('falls back and marks mismatch when the extractor signals a content mismatch', async function (assert) {
    let url = fileURL('mismatch.txt');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: fileDefCodeRef('filedef-mismatch', 'MismatchDef'),
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.status, 'ready');
    assert.true(result.mismatch, 'sets mismatch flag');
    assert.ok(result.error, 'includes the original extraction error');
  });

  test('stamps LLM tool definitions onto a skill file-meta resource', async function (assert) {
    let url = fileURL('skills/greeting/SKILL.md');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: {
          module: baseRRI('markdown-file-def'),
          name: 'MarkdownDef',
        } as ResolvedCodeRef,
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.status, 'ready');
    assert.strictEqual(
      result.frontmatterDiagnostics,
      undefined,
      'no frontmatter diagnostics',
    );

    let tools = (result.resource?.attributes as Record<string, any>)
      ?.frontmatter?.tools;
    assert.strictEqual(tools?.length, 2, 'both tools are stamped');

    let realmToolModule = fileURL('greet-tool');
    let expectedRealmFn = buildToolFunctionNameFromResolvedRef({
      module: realmToolModule,
      name: 'default',
    });
    let [realmTool, hostTool] = tools;
    assert.strictEqual(
      realmTool.codeRef.module,
      realmToolModule,
      'relative tool module is resolved absolute against the skill URL',
    );
    assert.strictEqual(realmTool.codeRef.name, 'default');
    assert.strictEqual(realmTool.functionName, expectedRealmFn);
    assert.false(realmTool.requiresApproval, 'authored false is preserved');
    assert.strictEqual(realmTool.definition.type, 'function');
    assert.strictEqual(realmTool.definition.function.name, expectedRealmFn);
    assert.strictEqual(
      realmTool.definition.function.description,
      'Sends a greeting',
    );
    assert.ok(
      realmTool.definition.function.parameters.properties.attributes.properties
        .greeting,
      'generated schema carries the input card fields',
    );

    let hostToolModule = '@cardstack/boxel-host/tools/switch-submode';
    assert.strictEqual(
      hostTool.codeRef.module,
      hostToolModule,
      'package specifier passes through verbatim',
    );
    assert.strictEqual(
      hostTool.functionName,
      buildToolFunctionNameFromResolvedRef({
        module: hostToolModule,
        name: 'default',
      }),
    );
    assert.true(
      hostTool.requiresApproval,
      'absent requiresApproval stamps as true',
    );
    assert.ok(
      hostTool.definition.function.parameters.properties.attributes.properties
        .submode,
      'host tool schema carries its input card fields',
    );

    let searchDocTools = (result.searchDoc as Record<string, any>)?.frontmatter
      ?.tools;
    assert.strictEqual(
      searchDocTools?.[0]?.codeRef?.module,
      '../../greet-tool',
      'search doc keeps the tools as authored',
    );
    assert.false(
      'definition' in searchDocTools[0],
      'generated schemas stay out of the search doc',
    );
    assert.false(
      'functionName' in searchDocTools[0],
      'stamped functionName stays out of the search doc',
    );

    assert.ok(
      result.deps.includes(realmToolModule),
      'realm-hosted tool module is a runtime dependency of the extract',
    );
  });

  test('a broken tool ref indexes the remaining tools and reports a tool schema error', async function (assert) {
    let url = fileURL('skills/broken-tool/SKILL.md');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: {
          module: baseRRI('markdown-file-def'),
          name: 'MarkdownDef',
        } as ResolvedCodeRef,
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.status, 'ready', 'extract still succeeds');

    let toolSchemaErrors = result.frontmatterDiagnostics?.toolSchemaErrors;
    assert.strictEqual(toolSchemaErrors?.length, 1);
    let [toolError] = toolSchemaErrors!;
    assert.strictEqual(
      toolError.module,
      fileURL('skills/broken-tool/missing-tool'),
      'error names the resolved module',
    );
    assert.strictEqual(toolError.name, 'default');
    assert.ok(toolError.message, 'error carries a message');

    let tools = (result.resource?.attributes as Record<string, any>)
      ?.frontmatter?.tools;
    assert.strictEqual(tools?.length, 2, 'both tools stay in the list');
    assert.strictEqual(
      tools[0].codeRef.module,
      './missing-tool',
      'failed tool entry stays as authored',
    );
    assert.strictEqual(
      tools[0].definition,
      undefined,
      'failed tool entry has no schema',
    );
    assert.ok(tools[1].definition, 'the remaining tool still enriches');
    assert.strictEqual(
      tools[1].functionName,
      buildToolFunctionNameFromResolvedRef({
        module: fileURL('greet-tool'),
        name: 'default',
      }),
    );
  });

  test('a non-skill markdown file is not enriched even when it declares tools', async function (assert) {
    let url = fileURL('recipe.md');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: {
          module: baseRRI('markdown-file-def'),
          name: 'MarkdownDef',
        } as ResolvedCodeRef,
      }),
    );
    let result = await captureFileExtractResult('ready');
    assert.strictEqual(result.status, 'ready');
    assert.strictEqual(
      result.frontmatterDiagnostics,
      undefined,
      'no frontmatter diagnostics',
    );
    // A non-skill kind keeps only the raw frontmatter (no typed `tools`
    // field), and the kind gate skips enrichment before ever looking.
    let frontmatter = (result.resource?.attributes as Record<string, any>)
      ?.frontmatter;
    assert.strictEqual(
      frontmatter?.tools,
      undefined,
      'no typed tools on a non-skill file',
    );
    assert.strictEqual(
      frontmatter?.rawContent?.boxel?.tools?.[0]?.codeRef?.module,
      '../greet-tool',
      'raw frontmatter is preserved as authored',
    );
  });

  test('returns an error when the file fetch fails', async function (assert) {
    let url = fileURL('missing.txt');
    await visit(renderPath(url, { fileExtract: true }));
    let result = await captureFileExtractResult('error');
    assert.strictEqual(result.status, 'error');
    assert.ok(result.error, 'includes a render error');
  });

  // The indexer supplies the hash and size, so the base FileDef can extract a
  // file without reading it. An extract built that way would replace the file's
  // last good row with one that lacks its content.
  for (let { extension, behavior } of [
    { extension: '.md', behavior: 'fails when the read fails' },
    { extension: '.woff2', behavior: 'carries on when the read fails' },
  ]) {
    test(`a read refused for an expired session is an error for a FileDef that ${behavior}`, async function (assert) {
      let url = fileURL('recipe.md');
      let refused = 0;
      getService('network').mount(
        async (request: Request) => {
          if (request.url !== url) {
            return null;
          }
          refused++;
          return new Response('Token expired', { status: 401 });
        },
        { prepend: true },
      );
      await visit(
        renderPath(url, {
          fileExtract: true,
          fileDefCodeRef: FILEDEF_CODE_REF_BY_EXTENSION[extension],
          fileContentHash: 'content-hash',
          fileContentSize: 11,
        }),
      );
      let result = await captureFileExtractResult();
      assert.strictEqual(refused, 1, 'the read was refused');
      assert.strictEqual(result.status, 'error');
      assert.strictEqual(result.resource, undefined);
      assert.true(
        result.error?.error.sessionExpired,
        "the error says the session expired, so the indexer keeps the file's last good row",
      );
    });
  }

  // Answers each read of `url` with the next of `answers`, then lets reads
  // through, as it does for an answer that is undefined. Returns the count of
  // the reads it saw.
  function answerReads(
    url: string,
    answers: ((() => Response | Promise<Response>) | undefined)[],
  ) {
    let reads = { count: 0 };
    getService('network').mount(
      async (request: Request) =>
        request.url === url ? (answers[reads.count++]?.() ?? null) : null,
      { prepend: true },
    );
    return reads;
  }

  async function extractAs(url: string, extension: string) {
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: FILEDEF_CODE_REF_BY_EXTENSION[extension],
        fileContentHash: 'content-hash',
        fileContentSize: 11,
      }),
    );
    return await captureFileExtractResult();
  }

  let badGateway = () =>
    new Response('<html>502 Bad Gateway</html>', { status: 502 });
  let networkFailure = (): Response => {
    throw new TypeError('Failed to fetch');
  };
  let brokenOffBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          // A PNG's signature, so what was read is no mismatch.
          controller.enqueue(
            new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          );
        },
        pull(controller) {
          controller.error(new TypeError('network error'));
        },
      }),
    );

  // The parent types need no read, so a failed read taken for a verdict on the
  // file gives it a parent type.
  for (let { failure, answer, reads } of [
    { failure: 'a 502', answer: badGateway, reads: 3 },
    {
      failure: 'a 500',
      answer: () => new Response('Internal Server Error', { status: 500 }),
      reads: 3,
    },
    { failure: 'a network failure', answer: networkFailure, reads: 2 },
    {
      failure: 'a 404',
      answer: () => new Response('Not Found', { status: 404 }),
      reads: 1,
    },
    { failure: 'a body that breaks off', answer: brokenOffBody, reads: 1 },
  ]) {
    test(`${failure} on the read of a file is an error, not a parent type`, async function (assert) {
      let url = fileURL('recipe.md');
      let seen = answerReads(url, Array(20).fill(answer));
      let result = await extractAs(url, '.png');
      assert.strictEqual(result.status, 'error');
      assert.strictEqual(result.resource, undefined);
      assert.strictEqual(result.types, undefined);
      assert.true(
        result.error?.error.fileReadFailure,
        "the error says the read failed, so the indexer keeps the file's last good row and reads it again",
      );
      assert.strictEqual(seen.count, reads, 'how often the file was read');
    });
  }

  test('a read that is slow to fail is not tried again', async function (assert) {
    let url = fileURL('recipe.md');
    let seen = answerReads(
      url,
      Array(20).fill(async () => {
        await new Promise<void>((resolve) =>
          scheduleNativeTimeout(resolve, 2500),
        );
        return badGateway();
      }),
    );
    let result = await extractAs(url, '.md');
    assert.strictEqual(result.status, 'error');
    assert.true(result.error?.error.fileReadFailure);
    assert.strictEqual(seen.count, 1);
  });

  test('a read the realm refuses is an error that is not marked as one that may pass', async function (assert) {
    let url = fileURL('recipe.md');
    let seen = answerReads(
      url,
      Array(20).fill(() => new Response('Forbidden', { status: 403 })),
    );
    let result = await extractAs(url, '.md');
    assert.strictEqual(result.status, 'error');
    assert.strictEqual(result.error?.error.status, 403);
    assert.strictEqual(result.error?.error.fileReadFailure, undefined);
    assert.strictEqual(seen.count, 2, 'how often the file was read');
  });

  for (let { failure, answer } of [
    { failure: 'a 502', answer: badGateway },
    { failure: 'a network failure', answer: networkFailure },
  ]) {
    test(`a file whose first read meets ${failure} gets its own type from the next`, async function (assert) {
      let url = fileURL('recipe.md');
      let seen = answerReads(url, [answer]);
      let result = await extractAs(url, '.md');
      assert.strictEqual(result.status, 'ready');
      assert.strictEqual(result.error, undefined);
      assert.true(result.types?.[0]?.endsWith('/MarkdownDef'));
      assert.strictEqual(seen.count, 2);
    });
  }

  // The indexer reads the file first, for its hash and size, and the extract
  // reads it again.
  const indexerRead = undefined;

  async function fileRow(url: string) {
    let [row] = (await (
      await getDbAdapter()
    ).execute(
      `SELECT types, has_error, pristine_doc, error_doc, diagnostics FROM boxel_index WHERE url = $1 AND type = 'file'`,
      {
        bind: [url],
        coerceTypes: {
          types: 'JSON',
          has_error: 'BOOLEAN',
          pristine_doc: 'JSON',
          error_doc: 'JSON',
          diagnostics: 'JSON',
        },
      },
    )) as Record<string, any>[];
    return row;
  }

  test('indexing a new file whose reads fail stores an error, not a parent type', async function (assert) {
    let url = fileURL('notes.md');
    let seen = answerReads(url, [indexerRead, ...Array(20).fill(badGateway)]);
    await realm.write('notes.md', '# Notes');
    let row = await fileRow(url);
    assert.true(seen.count > 1, 'the extract read the file');
    assert.true(row.has_error);
    assert.true(row.error_doc.fileReadFailure);
    assert.deepEqual(
      row.diagnostics.transientRenderFailure,
      ['file'],
      'the file is due to be indexed again',
    );
    assert.notOk(row.types, 'the row claims no type');
  });

  test('indexing a file whose reads fail keeps its last good row', async function (assert) {
    let url = fileURL('recipe.md');
    let before = await fileRow(url);
    assert.true(before.types[0].endsWith('/MarkdownDef'));
    answerReads(url, [indexerRead, ...Array(20).fill(badGateway)]);
    await realm.write('recipe.md', '# A new recipe');
    let row = await fileRow(url);
    assert.false(Boolean(row.has_error));
    assert.deepEqual(row.types, before.types);
    assert.deepEqual(row.pristine_doc, before.pristine_doc);
    assert.deepEqual(row.diagnostics.transientRenderFailure, ['file']);
  });

  test('indexing a file whose read fails once gives it its own type', async function (assert) {
    let url = fileURL('notes.md');
    let seen = answerReads(url, [indexerRead, badGateway]);
    await realm.write('notes.md', '# Notes');
    let row = await fileRow(url);
    assert.true(seen.count > 2, 'the extract read the file again');
    assert.false(Boolean(row.has_error));
    assert.true(row.types[0].endsWith('/MarkdownDef'));
    assert.strictEqual(row.diagnostics.transientRenderFailure, undefined);
  });

  test('a refusal another request met before the read does not fail the extract', async function (assert) {
    let url = fileURL('sample.txt');
    await visit(
      renderPath(url, {
        fileExtract: true,
        fileDefCodeRef: fileDefCodeRef('filedef-refused', 'RefusedDef'),
      }),
    );
    let result = await captureFileExtractResult();
    assert.strictEqual(result.status, 'ready');
    assert.true(result.types?.[0]?.endsWith('/RefusedDef'));
  });

  test('a file read in full whose bytes are not its extension’s format gets the parent type', async function (assert) {
    let result = await extractAs(fileURL('sample.txt'), '.png');
    assert.strictEqual(result.status, 'ready');
    assert.true(result.mismatch);
    assert.true(result.types?.[0]?.endsWith('/RasterImageDef'));
  });

  test('blocks saves while file-extract is active', async function (assert) {
    let renderStore = this.owner.lookup(
      'service:render-store',
    ) as RenderStoreService;
    let savedUrls: string[] = [];
    renderStore._onSave((url) => savedUrls.push(url.href));

    await visit(renderPath(fileURL('sample.txt'), { fileExtract: true }));

    let patchResult = await renderStore.patch(
      fileURL('ModelConfiguration/test-gpt'),
      {
        attributes: { modelId: 'openai/gpt-5' },
      },
    );

    assert.strictEqual(
      patchResult,
      undefined,
      'patch is ignored during file-extract render context',
    );
    assert.deepEqual(savedUrls, [], 'does not emit save events');

    renderStore._unregisterSaveSubscriber();
  });
});

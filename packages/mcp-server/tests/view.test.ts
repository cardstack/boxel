// `boxel_view` with a fake `RealmAccess`: its definition, the capture each
// call asks for, the shape of its answer, how it passes a refusal on, and the
// arguments it refuses itself.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type CaptureInput,
  type CaptureResult,
  type RealmAccess,
  type RealmRefusal,
} from '../src/realm-access.ts';
import { VIEW_TOOL_NAME, viewTool } from '../src/tools/view.ts';
import { MCP_TOOLS } from '../src/tools.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const CARD = 'https://boxel.example/u/notes/person-1';
// The first bytes of a PNG, which is all the tool passes on.
const PNG: CaptureResult = {
  contentType: 'image/png',
  bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
};

function answering(
  outcome: CaptureResult | RealmRefusal,
  seen: { input?: CaptureInput; caller?: McpCaller; calls: number } = {
    calls: 0,
  },
): RealmAccess {
  return realmAccessWith({
    async capture(input, caller) {
      seen.input = input;
      seen.caller = caller;
      seen.calls++;
      return outcome;
    },
  });
}

async function view(
  args: Record<string, unknown>,
  outcome: CaptureResult | RealmRefusal = PNG,
) {
  let seen: { input?: CaptureInput; caller?: McpCaller; calls: number } = {
    calls: 0,
  };
  let report: McpCallReport = {};
  let result = await viewTool.call(args, READER, report, {
    realmAccess: answering(outcome, seen),
    limits: DEFAULT_LIMITS,
    docs: NO_DOCS,
    deadline: Infinity,
  });
  return { result, report, seen };
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(viewTool));
  assert.equal(viewTool.scope, 'boxel:read');
  let { definition } = viewTool;
  assert.equal(definition.name, VIEW_TOOL_NAME);
  assert.equal(definition.name, 'boxel_view');
  assert.equal(definition.title, 'View a card');
  assert.deepEqual(definition.annotations, {
    title: 'View a card',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(definition.inputSchema.required, ['url']);
  assert.deepEqual(Object.keys(definition.inputSchema.properties ?? {}), [
    'url',
    'kind',
    'format',
    'viewport',
  ]);
  let description = definition.description ?? '';
  for (let named of ['render-failed', 'unavailable', 'Regular Tile 250x170']) {
    assert.ok(description.includes(named), `the description names ${named}`);
  }
});

test('views a card in isolated format at the default viewport, named by its URL alone', async () => {
  let { result, seen } = await view({ url: CARD });
  assert.deepEqual(
    seen.input,
    {
      cardId: CARD,
      format: 'isolated',
      captureSpec: { viewport: { width: 800, height: 600 } },
    },
    'no realm',
  );
  assert.strictEqual(seen.caller, READER, 'the caller is passed on as it is');
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent, undefined);
  assert.deepEqual(result.content, [
    {
      type: 'image',
      data: Buffer.from(PNG.bytes).toString('base64'),
      mimeType: 'image/png',
    },
    {
      type: 'text',
      text: JSON.stringify({
        url: CARD,
        kind: 'card',
        format: 'isolated',
        viewport: { width: 800, height: 600 },
      }),
    },
  ]);
});

test('views a card in embedded format at the viewport it names', async () => {
  let { result, seen } = await view({
    url: CARD,
    format: 'embedded',
    viewport: { width: 1200, height: 900 },
  });
  assert.deepEqual(seen.input, {
    cardId: CARD,
    format: 'embedded',
    captureSpec: { viewport: { width: 1200, height: 900 } },
  });
  assert.equal(result.content[1]?.type, 'text');
});

test('views a card in fitted format in the regular tile where it names no box', async () => {
  let { result, seen } = await view({ url: CARD, format: 'fitted' });
  assert.deepEqual(seen.input, {
    cardId: CARD,
    format: 'fitted',
    captureSpec: { envelope: { width: 250, height: 170 } },
  });
  let text = result.content[1];
  assert.ok(text?.type === 'text');
  assert.deepEqual(JSON.parse(text.text).viewport, { width: 250, height: 170 });
});

test('views a card in fitted format in the box its viewport names', async () => {
  let { seen } = await view({
    url: CARD,
    format: 'fitted',
    viewport: { width: 800, height: 600 },
  });
  assert.deepEqual(seen.input, {
    cardId: CARD,
    format: 'fitted',
    captureSpec: { envelope: { width: 800, height: 600 } },
  });
});

test('views a file by its URL', async () => {
  let file = 'https://boxel.example/u/notes/photo.png';
  let { seen } = await view({ url: file, kind: 'file' });
  assert.deepEqual(seen.input, {
    fileURL: file,
    format: 'isolated',
    captureSpec: { viewport: { width: 800, height: 600 } },
  });
});

test('reads a null optional argument as absent', async () => {
  let { result, seen } = await view({
    url: CARD,
    kind: null,
    format: null,
    viewport: null,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(seen.input, {
    cardId: CARD,
    format: 'isolated',
    captureSpec: { viewport: { width: 800, height: 600 } },
  });
});

test('passes each refusal on with its code, message and when to retry', async () => {
  for (let refusal of [
    { refused: 'forbidden', message: 'you may not read this workspace' },
    { refused: 'not-found', message: `there is no card at ${CARD}` },
    { refused: 'render-failed', message: 'the template threw' },
    {
      refused: 'unavailable',
      message: 'The capture is still rendering. Try again in 4 seconds.',
      retryAfterSeconds: 4,
    },
    {
      refused: 'rate-limited',
      message: 'Too many captures.',
      retryAfterSeconds: 6,
    },
  ] satisfies RealmRefusal[]) {
    let { result, report } = await view({ url: CARD }, refusal);
    assert.equal(result.isError, true, refusal.refused);
    assert.deepEqual(result.structuredContent, refusal, refusal.refused);
    assert.equal(report.refused, refusal.refused);
  }
});

test('refuses the arguments that are its own to decide as invalid input, before any capture', async () => {
  for (let args of [
    {},
    { url: '' },
    { url: 42 },
    { url: CARD, kind: 'module' },
    { url: CARD, viewport: { width: 1601, height: 600 } },
    { url: CARD, format: 'fitted', viewport: { width: 250, height: 2000 } },
    { url: CARD, workspace: 'https://boxel.example/u/notes/' },
  ]) {
    let { result, report, seen } = await view(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(
      (result.structuredContent as { refused: string }).refused,
      'invalid-input',
      JSON.stringify(args),
    );
    assert.equal(report.refused, 'invalid-input');
    assert.equal(seen.calls, 0, 'no capture is asked for');
  }
});

test('views a card at the largest viewport it takes', async () => {
  let { result, seen } = await view({
    url: CARD,
    viewport: { width: 1600, height: 1600 },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(seen.input?.captureSpec, {
    viewport: { width: 1600, height: 1600 },
  });
});

test('passes a format or a size the realm decides on to the realm, and its refusal back', async () => {
  let refusal: RealmRefusal = {
    refused: 'invalid-input',
    message: 'format must be one of: "isolated", "embedded", "fitted"',
  };
  for (let [args, input] of [
    [
      { url: CARD, format: 'atom' },
      {
        cardId: CARD,
        format: 'atom',
        captureSpec: { viewport: { width: 800, height: 600 } },
      },
    ],
    [
      { url: CARD, viewport: { width: 0, height: 600 } },
      {
        cardId: CARD,
        format: 'isolated',
        captureSpec: { viewport: { width: 0, height: 600 } },
      },
    ],
    [
      { url: CARD, format: 'fitted', viewport: [250, 170] },
      {
        cardId: CARD,
        format: 'fitted',
        captureSpec: { envelope: [250, 170] },
      },
    ],
  ] as const) {
    let { result, report, seen } = await view({ ...args }, refusal);
    assert.deepEqual(seen.input, input, JSON.stringify(args));
    assert.deepEqual(result.structuredContent, refusal);
    assert.equal(report.refused, 'invalid-input');
  }
});

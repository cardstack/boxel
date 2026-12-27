// The probe: two temporary tools and a page (`probe-page.ts`) that record what
// an AI host's MCP Apps sandbox lets a Boxel widget do, before the widget is
// built (the MCP UI project's W0). Whoever mounts the handler serves them only
// where it chooses to; the realm server serves them behind `BOXEL_MCP_PROBE`.
//
// `boxel_probe_show` is the model's: it takes a public card's URL, and its
// definition names the probe page, so an AI host that renders MCP Apps draws
// the page with the call's input and result. It reads nothing: the page reads
// the card itself, without a credential, as the widget will.
//
// `boxel_probe_record` is the page's: it takes the page's results as fixed
// fields, each a value from a fixed list or a whole number in a fixed range,
// and hands them to whoever built the tools, which logs them. Any card could
// call it from a page, so it accepts no free text.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpCaller, McpTool } from '../types.ts';
import { refusedResult } from '../tool-results.ts';

export const PROBE_SHOW_TOOL_NAME = 'boxel_probe_show';
export const PROBE_RECORD_TOOL_NAME = 'boxel_probe_record';
export const PROBE_RESOURCE_URI = 'ui://boxel/probe/v1';

// The version of the contract between the tools and the page. The page shows
// it, and the show result carries it, so a cached page older than the server
// is visible.
export const PROBE_API = 1;

// A check's outcome, as the page sees it.
const VERDICT = ['works', 'refused', 'asks', 'not-available', 'error'] as const;
const YES_NO = ['yes', 'no', 'unknown'] as const;

// Every field `boxel_probe_record` takes: a list of the values it may hold, or
// `ms`, a whole number of milliseconds up to a year, or `count`, a whole number
// up to 100,000. `phase` says which send this is: `ping` times a round trip
// and carries nothing else, `results` carries the automatic checks, and
// `manual` carries the automatic checks again with the manual steps done so
// far.
export const PROBE_FIELDS = {
  phase: ['ping', 'results', 'manual'],
  probeApi: 'count',

  // The policy the AI host applies, as the page reads it from a `<meta>`
  // policy and from `securitypolicyviolation` events.
  cspSeen: ['meta', 'violation', 'both', 'none'],
  cspUnsafeInline: YES_NO,
  cspNonce: YES_NO,
  cspStrictDynamic: YES_NO,
  cspTrustedTypes: YES_NO,
  cspWildcard: YES_NO,
  cspUnsafeEval: YES_NO,
  evalCall: VERDICT,
  newFunction: VERDICT,
  wasmCompile: VERDICT,
  trustedTypesPolicy: VERDICT,

  // Card code: the inline-script evaluator, and a real card module run by it.
  inlineScript: VERDICT,
  cardModuleFetch: VERDICT,
  cardModuleDefine: VERDICT,
  cardModuleDeps: 'count',

  // The card's prerendered markup and its scoped CSS.
  cardHtmlFetch: VERDICT,
  cardStyles: VERDICT,
  cardStylesCount: 'count',
  appStyles: VERDICT,
  cardBlockedLoads: 'count',

  // Network.
  realmAuthPreflight: VERDICT,
  assetModuleScript: VERDICT,
  assetImport: VERDICT,
  realmModuleScript: VERDICT,
  realmModuleImport: VERDICT,
  assetCors: YES_NO,
  assetTimingAllowOrigin: YES_NO,
  dataImage: VERDICT,
  blobImage: VERDICT,
  fetchedDataImage: VERDICT,
  imageServer: VERDICT,
  declaredFont: VERDICT,
  undeclaredFont: VERDICT,

  // Safety. The manual ones are filled in once the tester runs them.
  modelOnlyToolCall: VERDICT,
  hostAskedPageTools: YES_NO,
  openLink: VERDICT,
  openWindow: VERDICT,
  navigateSelf: VERDICT,
  navigateTop: VERDICT,

  // The handshake. The container's size is updated whenever the AI host
  // changes it, so a send after a display-mode change has that mode's size.
  handshake: VERDICT,
  windowOpenai: YES_NO,
  capOpenLinks: YES_NO,
  capServerTools: YES_NO,
  capServerResources: YES_NO,
  capLogging: YES_NO,
  capMessage: YES_NO,
  capUpdateModelContext: YES_NO,
  capSandboxCsp: YES_NO,
  capViewState: YES_NO,
  displayInline: YES_NO,
  displayFullscreen: YES_NO,
  displayPip: YES_NO,
  theme: ['light', 'dark', 'none'],
  platform: ['web', 'desktop', 'mobile', 'none'],
  containerWidth: 'count',
  containerHeight: 'count',
  containerMaxHeight: 'count',

  // Messages and display.
  updateModelContext: VERDICT,
  uiMessage: VERDICT,
  fullscreen: VERDICT,
  pip: VERDICT,

  // Timing, in milliseconds since the frame started loading, except
  // `shownToFirstScriptMs`, which compares the server's clock at the show with
  // the browser's at the page's first script, and `recordRoundTripMs`, one
  // `boxel_probe_record` call's round trip through the AI host.
  firstScriptMs: 'ms',
  handshakeMs: 'ms',
  toolInputMs: 'ms',
  toolResultMs: 'ms',
  shownToFirstScriptMs: 'ms',
  recordRoundTripMs: 'ms',
  // How long the page had been served when the card was shown: a large value
  // is a cached copy.
  pageAgeAtShowMs: 'ms',

  // State and lifecycle. The origin is recorded only as a hash and a kind.
  originKind: ['claude', 'chatgpt', 'other', 'opaque'],
  originHash: 'hash',
  localStorage: VERDICT,
  indexedDB: VERDICT,
  broadcastChannel: VERDICT,
  markerInLocalStorage: YES_NO,
  markerInWidgetState: ['yes', 'no', 'not-available'],
  // Whether the AI host's tool input or result carries an `openai/session`
  // key in its `_meta`.
  openaiSession: YES_NO,
  peersSeen: 'count',
  outOfView: YES_NO,
  hiddenDocument: YES_NO,
  sizeChanges: 'count',
} as const satisfies Record<
  string,
  readonly string[] | 'ms' | 'count' | 'hash'
>;

export type ProbeField = keyof typeof PROBE_FIELDS;
export type ProbeResults = Partial<Record<ProbeField, string | number>>;

// A year, so a page reopened in an old conversation, or a cached copy, still
// records how old its `shownAt` or `servedAt` is.
const MAX_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_COUNT = 100_000;
// An origin's hash, as the page writes it: 16 hex characters of its SHA-256.
const HASH = /^[0-9a-f]{16}$/;

function fieldSchema(kind: (typeof PROBE_FIELDS)[ProbeField]) {
  if (kind === 'ms') {
    return { type: 'integer', minimum: 0, maximum: MAX_MS };
  }
  if (kind === 'count') {
    return { type: 'integer', minimum: 0, maximum: MAX_COUNT };
  }
  if (kind === 'hash') {
    return { type: 'string', pattern: HASH.source };
  }
  return { type: 'string', enum: [...kind] };
}

// The results, when every field is a known one holding an allowed value;
// else a message naming the first field that isn't.
export function probeResultsOf(
  args: Record<string, unknown>,
): { results: ProbeResults } | { invalid: string } {
  let results: ProbeResults = {};
  for (let [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(PROBE_FIELDS, name)) {
      return { invalid: `unknown field ${JSON.stringify(name.slice(0, 64))}` };
    }
    let kind = PROBE_FIELDS[name as ProbeField];
    let allowed =
      kind === 'ms'
        ? Number.isSafeInteger(value) &&
          (value as number) >= 0 &&
          (value as number) <= MAX_MS
        : kind === 'count'
          ? Number.isSafeInteger(value) &&
            (value as number) >= 0 &&
            (value as number) <= MAX_COUNT
          : kind === 'hash'
            ? typeof value === 'string' && HASH.test(value)
            : (kind as readonly unknown[]).includes(value);
    if (!allowed) {
      return { invalid: `${name} holds a value it doesn't allow` };
    }
    results[name as ProbeField] = value as string | number;
  }
  return { results };
}

// The probe's tools. `record` is told of each `boxel_probe_record` call's
// results, with its caller, and must not throw. The show tool takes only a
// card on `realmServerURL`'s origin, the one origin the page reads cards from.
export function probeTools<C extends McpCaller>({
  realmServerURL,
  record,
  now = () => Date.now(),
}: {
  realmServerURL: string;
  record: (results: ProbeResults, caller: C) => void;
  now?: () => number;
}): McpTool<C>[] {
  let realmOrigin = new URL(realmServerURL).origin;
  let show: McpTool<C> = {
    scope: 'boxel:read',
    definition: {
      name: PROBE_SHOW_TOOL_NAME,
      title: 'Show the Boxel probe',
      description:
        'Shows the Boxel probe for one public card: a test page that checks ' +
        "what this app's widget sandbox lets Boxel do. Use it only when the " +
        'user asks to run the Boxel probe. Takes `card`, the URL of a card ' +
        `in a public workspace on ${realmOrigin}.`,
      inputSchema: {
        type: 'object',
        properties: {
          card: {
            type: 'string',
            description: 'The URL of a card in a public workspace.',
          },
        },
        required: ['card'],
        additionalProperties: false,
      },
      annotations: {
        title: 'Show the Boxel probe',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: PROBE_RESOURCE_URI } },
    },
    async call(args, _caller, report): Promise<CallToolResult> {
      let card = typeof args.card === 'string' ? args.card : undefined;
      let url = card ? URL.parse(card) : null;
      if (!url || url.origin !== realmOrigin) {
        return refusedResult(
          {
            refused: 'invalid-input',
            message: `\`card\` must be the URL of a card on ${realmOrigin}`,
          },
          report,
        );
      }
      let shownAt = now();
      return {
        content: [
          {
            type: 'text',
            text:
              `The Boxel probe is shown for ${url.href}. Its checks run on ` +
              'their own; ask the user to follow the steps on the page.',
          },
        ],
        structuredContent: { card: url.href, shownAt, probeApi: PROBE_API },
      };
    },
  };
  let recordTool: McpTool<C> = {
    scope: 'boxel:read',
    definition: {
      name: PROBE_RECORD_TOOL_NAME,
      title: 'Record the Boxel probe results',
      description:
        "The Boxel probe page's own tool: it records the page's results. " +
        'Not for the model.',
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(PROBE_FIELDS).map(([name, kind]) => [
            name,
            fieldSchema(kind),
          ]),
        ),
        additionalProperties: false,
      },
      annotations: {
        title: 'Record the Boxel probe results',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async call(args, caller, report): Promise<CallToolResult> {
      let checked = probeResultsOf(args);
      if ('invalid' in checked) {
        return refusedResult(
          { refused: 'invalid-input', message: checked.invalid },
          report,
        );
      }
      record(checked.results, caller);
      return { content: [{ type: 'text', text: 'Recorded.' }] };
    },
  };
  return [show, recordTool];
}

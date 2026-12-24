// `boxel_view`: one card, or one file, drawn in a format at a size, answered
// as an image the model can see. A thin wrapper over `RealmAccess.capture`
// (ADR 057 §1.1): the realm server finds the workspace that holds the URL,
// decides whether the user may read it, takes the capture's rate-limit token
// and draws it, and the tool passes its answer, or its refusal, on (ADR 057
// §1.2). The tool refuses only what is its own to decide (`viewOf`).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpTool } from '../types.ts';
import { isRealmRefusal, type CaptureInput } from '../realm-access.ts';
import { refusedResult } from '../tool-results.ts';

export const VIEW_TOOL_NAME = 'boxel_view';

export const VIEW_KINDS = ['card', 'file'] as const;
export const VIEW_FORMATS = ['isolated', 'embedded', 'fitted'] as const;

type ViewKind = (typeof VIEW_KINDS)[number];
type Size = { width: number; height: number };

// The largest side a view may ask for. Claude scales an image whose long
// side is over 1568 pixels down, so a larger one costs render time and bytes
// and shows the model nothing more.
export const VIEW_MAX_SIDE = 1600;

// The window an `isolated` or `embedded` view is drawn in where the call
// names none: the size a capture is drawn at by default.
export const VIEW_DEFAULT_VIEWPORT: Size = { width: 800, height: 600 };

// The box a `fitted` view is drawn in where the call names none: the
// regular tile, the size a Markdown card embed's `tile` means.
export const VIEW_DEFAULT_FITTED_BOX: Size = { width: 250, height: 170 };

// The fitted sizes the app previews a fitted template in, by the names it
// gives them. The realm server's tests check this list against the app's
// own, since the tool can't import it (ADR 057 §1.1).
const FITTED_SIZES =
  'Small Badge 150x40, Medium Badge 150x65, Large Badge 150x105; ' +
  'Single Strip 250x40, Double Strip 250x65, Triple Strip 250x105, ' +
  'Double Wide Strip 400x65, Triple Wide Strip 400x105, ' +
  'Triple Extra Wide Strip 720x105; ' +
  'Small Tile 150x170, Regular Tile 250x170, CardsGrid Tile 170x250, ' +
  'Tall Tile 150x275, Large Tile 250x275; ' +
  'Compact Card 400x170, Full Card 400x275, Expanded Card 400x445, ' +
  'Extra Wide Card 720x240';

const sizeSchema = {
  type: 'object',
  properties: {
    width: { type: 'integer', minimum: 1, maximum: VIEW_MAX_SIDE },
    height: { type: 'integer', minimum: 1, maximum: VIEW_MAX_SIDE },
  },
  required: ['width', 'height'],
  additionalProperties: false,
} as const;

export const viewTool: McpTool = {
  scope: 'boxel:read',
  replaces: ['capture'],
  differs:
    'Draws one card or file in the `isolated`, `embedded` or `fitted` format and answers the picture itself. ' +
    `\`viewport\` sets the window (${VIEW_DEFAULT_VIEWPORT.width}x${VIEW_DEFAULT_VIEWPORT.height} by default), or for \`fitted\` the box (${VIEW_DEFAULT_FITTED_BOX.width}x${VIEW_DEFAULT_FITTED_BOX.height} by default). ` +
    "`realm.capture`'s `fullPage` and `target` options have no equivalent here. " +
    "There is no limit of 3 a run, but each view takes from the connection's capture rate limit.",
  definition: {
    name: VIEW_TOOL_NAME,
    title: 'View a card',
    description:
      'Draws one card, or one file, as the app shows it, and answers with ' +
      'the picture, so you can check that a template renders and looks ' +
      "right. `url` is the card's URL, without `.json`; for a file, give " +
      'its URL and `kind: "file"`. `format`: `isolated` (default) is the ' +
      'card on its own page; `embedded` is the card as it appears inside ' +
      'another card; `fitted` is the card fitted into a box, as in a grid or ' +
      'a list. `viewport` is the window the card is drawn in, ' +
      `${VIEW_DEFAULT_VIEWPORT.width}x${VIEW_DEFAULT_VIEWPORT.height} by ` +
      'default; for `fitted` it is the box, ' +
      `${VIEW_DEFAULT_FITTED_BOX.width}x${VIEW_DEFAULT_FITTED_BOX.height} ` +
      '(Regular Tile) by default. A fitted template lays itself out by its ' +
      "box's size, so check it at the sizes the app uses: " +
      `${FITTED_SIZES}. Each side is at most ${VIEW_MAX_SIDE}. ` +
      'Refused `render-failed`: the card or its template is broken, and ' +
      "viewing it again won't help until its source changes. Refused " +
      '`unavailable`: the message says when, or whether, trying again ' +
      'helps. Views are rate-limited, since each one may draw the card ' +
      'anew.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: "The card's URL (without `.json`), or a file's URL.",
        },
        kind: {
          type: 'string',
          enum: [...VIEW_KINDS],
          description: 'What `url` names: a card (default) or a file.',
        },
        format: {
          type: 'string',
          enum: [...VIEW_FORMATS],
          description: 'How the card is drawn. Default `isolated`.',
        },
        viewport: {
          ...sizeSchema,
          description:
            'The window, in CSS pixels; for `fitted`, the box the card is ' +
            'fitted into.',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: {
      title: 'View a card',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, { realmAccess }) {
    let view = viewOf(args);
    if ('invalid' in view) {
      return refusedResult(
        { refused: 'invalid-input', message: view.invalid },
        report,
      );
    }
    let outcome = await realmAccess.capture(captureOf(view), caller);
    if (isRealmRefusal(outcome)) {
      return refusedResult(outcome, report);
    }
    return viewed(view, outcome.contentType, outcome.bytes);
  },
};

interface View {
  url: string;
  kind: ViewKind;
  // As the call gave them, defaults filled in: the realm decides whether
  // they are a format and a size it draws (ADR 057 §1.2).
  format: unknown;
  viewport: unknown;
}

// The call's arguments as a view, with each default filled in, or why they
// aren't one. The tool refuses only what is its own to decide: an argument
// it doesn't take, a missing `url`, a `kind` other than a card or a file,
// and a side over its cap. A format or a size the realm doesn't draw is the
// realm's to refuse.
function viewOf(args: Record<string, unknown>): View | { invalid: string } {
  let unknown = Object.keys(args).filter(
    (key) => !['url', 'kind', 'format', 'viewport'].includes(key),
  );
  if (unknown.length > 0) {
    return {
      invalid: `${VIEW_TOOL_NAME} takes no argument ${unknown.map((key) => `\`${key}\``).join(', ')}`,
    };
  }
  // A `null` reads as absent, as the capture route reads one.
  let { url } = args;
  let kind = args.kind ?? 'card';
  let format = args.format ?? 'isolated';
  let viewport =
    args.viewport ??
    (format === 'fitted' ? VIEW_DEFAULT_FITTED_BOX : VIEW_DEFAULT_VIEWPORT);
  if (typeof url !== 'string' || url === '') {
    return { invalid: '`url` is required: the URL of a card or a file' };
  }
  if (!isOneOf(VIEW_KINDS, kind)) {
    return { invalid: '`kind` must be "card" or "file"' };
  }
  if (overCap(viewport)) {
    return {
      invalid: `\`viewport\` may be at most ${VIEW_MAX_SIDE} on each side`,
    };
  }
  return { url, kind, format, viewport };
}

// The capture a view asks for, named by its URL alone, so the realm server
// finds the workspace that holds it. A fitted view's size is its box (the
// capture's `envelope`, which is its viewport too); any other's is its
// window.
function captureOf({ url, kind, format, viewport }: View): CaptureInput {
  let source = kind === 'file' ? { fileURL: url } : { cardId: url };
  // Passed on as given; the realm refuses a format or a size it doesn't draw.
  let size = viewport as Size;
  let captureSpec: CaptureInput['captureSpec'] =
    format === 'fitted' ? { envelope: size } : { viewport: size };
  return { ...source, format: format as string, captureSpec };
}

// The view's answer: the picture, as an MCP image, and what it is a picture
// of, so a model viewing several tells them apart. There is no structured
// content, so no client shows the short JSON in the picture's place.
function viewed(
  { url, kind, format, viewport }: View,
  contentType: string,
  bytes: Uint8Array,
): CallToolResult {
  return {
    content: [
      {
        type: 'image',
        data: Buffer.from(bytes).toString('base64'),
        mimeType: contentType,
      },
      {
        type: 'text',
        text: JSON.stringify({ url, kind, format, viewport }),
      },
    ],
  };
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return (
    typeof value === 'string' && (values as readonly string[]).includes(value)
  );
}

// Whether a size names a side over the cap, the one size rule that is the
// tool's own: the realm draws larger, but the model is shown nothing more.
function overCap(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  let { width, height } = value as Record<string, unknown>;
  return [width, height].some(
    (side) => typeof side === 'number' && side > VIEW_MAX_SIDE,
  );
}

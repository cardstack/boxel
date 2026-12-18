// `boxel_view`: one card, or one file, drawn in a format at a size, answered
// as an image the model can see. A thin wrapper over `RealmAccess.capture`
// (ADR 057 §1.1): the realm server finds the workspace that holds the URL,
// decides whether the user may read it, takes the capture's rate-limit token
// and draws it, and the tool passes its answer, or its refusal, on (ADR 057
// §1.2). The tool refuses only arguments that aren't its own.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpTool } from '../types.ts';
import { isRealmRefusal, type CaptureInput } from '../realm-access.ts';
import { refusedResult } from '../tool-results.ts';

export const VIEW_TOOL_NAME = 'boxel_view';

export const VIEW_KINDS = ['card', 'file'] as const;
export const VIEW_FORMATS = ['isolated', 'embedded', 'fitted'] as const;

type ViewKind = (typeof VIEW_KINDS)[number];
type ViewFormat = (typeof VIEW_FORMATS)[number];
type Size = { width: number; height: number };

// The largest side a view may ask for. Claude scales an image whose long
// side is over 1568 pixels down, so a larger one costs render time and bytes
// and shows the model nothing more.
export const VIEW_MAX_SIDE = 1600;

// The window an `isolated` or `embedded` view is drawn in where the call
// names none: the size every stored capture is drawn at, so such a view
// reuses one.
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
      '`unavailable`: try again after the seconds it names. Views are ' +
      'rate-limited, since each one may draw the card anew.',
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
  format: ViewFormat;
  viewport: Size;
}

// The call's arguments as a view, with each default filled in, or why they
// aren't one.
function viewOf(args: Record<string, unknown>): View | { invalid: string } {
  let unknown = Object.keys(args).filter(
    (key) => !['url', 'kind', 'format', 'viewport'].includes(key),
  );
  if (unknown.length > 0) {
    return {
      invalid: `${VIEW_TOOL_NAME} takes no argument ${unknown.map((key) => `\`${key}\``).join(', ')}`,
    };
  }
  let { url, kind = 'card', format = 'isolated', viewport } = args;
  if (typeof url !== 'string' || url === '') {
    return { invalid: '`url` is required: the URL of a card or a file' };
  }
  if (!isOneOf(VIEW_KINDS, kind)) {
    return { invalid: '`kind` must be "card" or "file"' };
  }
  if (!isOneOf(VIEW_FORMATS, format)) {
    return {
      invalid: `\`format\` must be one of: ${VIEW_FORMATS.map((f) => `"${f}"`).join(', ')}`,
    };
  }
  let size: Size;
  if (viewport === undefined) {
    size =
      format === 'fitted' ? VIEW_DEFAULT_FITTED_BOX : VIEW_DEFAULT_VIEWPORT;
  } else if (isSize(viewport)) {
    size = { width: viewport.width, height: viewport.height };
  } else {
    return {
      invalid: `\`viewport\` must be { width, height }, each a whole number from 1 to ${VIEW_MAX_SIDE}`,
    };
  }
  return { url, kind, format, viewport: size };
}

// The capture a view asks for, named by its URL alone, so the realm server
// finds the workspace that holds it. A fitted view's size is its box (the
// capture's `envelope`, which is its viewport too); any other's is its
// window, left out at the default so the view reuses the stored capture.
function captureOf({ url, kind, format, viewport }: View): CaptureInput {
  let source = kind === 'file' ? { fileURL: url } : { cardId: url };
  let captureSpec: CaptureInput['captureSpec'] =
    format === 'fitted'
      ? { envelope: viewport }
      : viewport.width === VIEW_DEFAULT_VIEWPORT.width &&
          viewport.height === VIEW_DEFAULT_VIEWPORT.height
        ? undefined
        : { viewport };
  return { ...source, format, ...(captureSpec ? { captureSpec } : {}) };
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

function isSize(value: unknown): value is Size {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  let keys = Object.keys(value);
  let { width, height } = value as Record<string, unknown>;
  return (
    keys.every((key) => key === 'width' || key === 'height') &&
    isSide(width) &&
    isSide(height)
  );
}

function isSide(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= VIEW_MAX_SIDE
  );
}

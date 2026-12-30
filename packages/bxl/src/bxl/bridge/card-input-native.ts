/**
 * The card-input builtins: `cardDisplayName`, `cardMeta`, `realmName`,
 * `resolveURL`, `formatNumber` and `markdownText`.
 *
 * They are the platform inputs a computed field's JavaScript reached for and
 * BXL had no way to say: the display name of the card's type, the metadata
 * the realm keeps beside a card's fields, the name of the card's realm, a URL
 * resolved against the card it sits on, a number formatted the way
 * `toLocaleString` formats it, and the plain text of a Markdown body. Each one
 * reads only the value it is handed and the card behind it, never the clock,
 * the host's locale or zone, or the network, so a field computed from them
 * gets the same value in the indexer as in any browser.
 *
 * The four that read a card take it as their input, `.`. At the top of a
 * formula that is the card the field is on; after a path it is whatever the
 * path reached, so `.customer | cardDisplayName()` names the linked card's
 * type. A value that isn't a card or field value reads as having no type, no
 * metadata, no realm and no location.
 *
 * A card arrives in one of two shapes. A card-api instance carries its type
 * as its class, its metadata under the `cardstack-meta` symbol and, for a
 * field value, its location under `cardstack-relative-to`. A stand-in the
 * linked-card pass builds from stored data carries the same metadata symbol
 * and its display name under {@link CARD_DISPLAY_NAME}, since it has no class
 * of its own.
 */
import {
  type BareNativeFilter,
  wrapBareNativeFilters,
} from '../../jqtools/evaluate/filters/lib/nativeFilter.ts';
import { JqArgumentError } from '../../jqtools/errors.ts';
import { deepClone } from '../../jqtools/evaluate/utils/utils.ts';
import { chargeWork } from '../../jqtools/evaluate/runtimeState.ts';
import { cardBehind } from './card-input.ts';

/** A stand-in card's display name, for a card that has no class to read. */
export const CARD_DISPLAY_NAME = Symbol.for('cardstack.bxl.displayName');
/** The card's metadata, under the symbol card-api keeps it under. */
export const CARD_META = Symbol.for('cardstack-meta');
/**
 * What a card's realm says of itself, under the symbol card-api keeps it
 * under. Reading it is what makes the card depend on its realm's
 * `realm.json`, in card-api and in a stand-in alike.
 */
export const CARD_REALM_INFO = Symbol.for('cardstack-realm-info');
const RELATIVE_TO = Symbol.for('cardstack-relative-to');

/**
 * The name of the realm a card is in. A field value has none: it is part of
 * whatever card holds it, which it doesn't know.
 */
function realmNameOf(card: object): string | null {
  const info = (card as Record<symbol, unknown>)[CARD_REALM_INFO];
  const name =
    info && typeof info === 'object'
      ? (info as { name?: unknown }).name
      : undefined;
  return typeof name === 'string' ? name : null;
}

function displayNameOf(card: object): string | null {
  const own = (card as Record<symbol, unknown>)[CARD_DISPLAY_NAME];
  if (typeof own === 'string') {
    return own;
  }
  const name = (card.constructor as { displayName?: unknown } | undefined)
    ?.displayName;
  return typeof name === 'string' ? name : null;
}

function metaOf(card: object): Record<string, unknown> | null {
  let meta: unknown;
  try {
    meta = (card as Record<symbol, unknown>)[CARD_META];
  } catch {
    return null;
  }
  return meta && typeof meta === 'object' && !Array.isArray(meta)
    ? (meta as Record<string, unknown>)
    : null;
}

// The metadata keys a computed field may read: those the indexing render
// gives a card with the same value a live read of the card has. The realm
// adds the others after the render (`resourceCreatedAt`), only to the
// documents it serves (`generation`, `renderError`), or from its current
// settings (`realmInfo`), so an indexed value of theirs would be `null` or
// stale while the live card shows another. `realmName` reads the one realm
// setting a formula may, and a card that calls it is indexed again when that
// changes.
const STABLE_META_KEYS = ['lastModified'];

function stableMetaValue(meta: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(meta, key) ? deepClone(meta[key] ?? null) : null;
}

/** Where a relative URL on this card resolves from: its id, else its location. */
function baseOf(card: object): string | null {
  for (const read of [
    () => (card as { id?: unknown }).id,
    () => (card as Record<symbol, unknown>)[RELATIVE_TO],
  ]) {
    let value: unknown;
    try {
      value = read();
    } catch {
      continue;
    }
    if (typeof value === 'string' && value !== '') return value;
    if (value instanceof URL) return value.href;
  }
  return null;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
// Resolves a relative reference against a base that isn't a URL, such as a
// prefix-form id (`@cardstack/catalog/x`), by borrowing an origin no real
// reference can have and taking it off again.
const PLACEHOLDER_ORIGIN = 'https://bxl-relative.invalid/';

/**
 * `reference` resolved against `base`, by the WHATWG URL rules. An absolute
 * reference comes back as the URL parser writes it, and a prefix-form one
 * (`@scope/name/…`) comes back unchanged. Against a prefix-form base the
 * reference resolves inside the base's realm, the `@scope/name` namespace of
 * its first two segments, as `resolveRRIReference` in runtime-common does: a
 * root-relative path starts at the realm's root, `..` stops there, and
 * `$REALM/…` names a path from the realm's root.
 *
 * Three answers differ from `resolveRRIReference`. It returns a reference it
 * can't place unchanged, where this gives `null`: `$REALM/…` against a URL
 * base, whose realm root the base doesn't say, and a protocol-relative
 * `//host/…` against a base that isn't a URL, which has no scheme to lend it.
 * And it returns an absolute reference unchanged, where this gives the URL
 * parser's spelling: `https://cdn.example/a b.png` comes back as
 * `https://cdn.example/a%20b.png`.
 */
function resolveReference(reference: unknown, base: unknown): string | null {
  if (typeof reference !== 'string') {
    return null;
  }
  if (reference.startsWith('@')) {
    return reference;
  }
  if (reference.startsWith('$REALM/')) {
    if (typeof base !== 'string' || !base.startsWith('@')) {
      return null;
    }
    const [scope, name] = base.split('/');
    return name === undefined
      ? null
      : `${scope}/${name}/${reference.slice('$REALM/'.length)}`;
  }
  if (SCHEME.test(reference)) {
    try {
      return new URL(reference).href;
    } catch {
      return null;
    }
  }
  if (typeof base !== 'string' || base === '') {
    return null;
  }
  try {
    if (SCHEME.test(base)) {
      return new URL(reference, base).href;
    }
    let namespace = '';
    let path = base.replace(/^\/+/, '');
    if (base.startsWith('@')) {
      const [scope, name] = base.split('/');
      if (name === undefined) {
        return null;
      }
      namespace = `${scope}/${name}`;
      path = base.slice(namespace.length + 1);
    }
    const resolved = new URL(reference, new URL(path, PLACEHOLDER_ORIGIN));
    if (resolved.origin !== new URL(PLACEHOLDER_ORIGIN).origin) {
      return null;
    }
    const resolvedPath = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    return namespace ? `${namespace}${resolvedPath}` : resolvedPath.slice(1);
  } catch {
    return null;
  }
}

/**
 * `Number.prototype.toLocaleString` in `en-US`, whatever the host's locale:
 * grouped thousands and, by default, at most three fraction digits. With
 * `decimals`, exactly that many, rounded half away from zero.
 */
function formatNumber(value: unknown, decimals?: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  if (decimals !== undefined) {
    if (
      typeof decimals !== 'number' ||
      !Number.isInteger(decimals) ||
      decimals < 0 ||
      decimals > 20
    ) {
      throw new JqArgumentError(
        'formatNumber(value; decimals) takes decimals as a whole number ' +
          `from 0 to 20, not ${JSON.stringify(decimals)}.`,
      );
    }
  }
  return numberFormat(decimals as number | undefined).format(value);
}

// Building an `Intl.NumberFormat` costs far more than formatting with one,
// and a computed field runs once per card, so each `decimals` gets one
// formatter for the life of the module.
const NUMBER_FORMATS = new Map<number | undefined, Intl.NumberFormat>();

function numberFormat(decimals: number | undefined): Intl.NumberFormat {
  let format = NUMBER_FORMATS.get(decimals);
  if (!format) {
    format = new Intl.NumberFormat(
      'en-US',
      decimals === undefined
        ? {}
        : { minimumFractionDigits: decimals, maximumFractionDigits: decimals },
    );
    NUMBER_FORMATS.set(decimals, format);
  }
  return format;
}

const FENCED_CODE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
// Every inline pattern caps the span it may cross, so a body with many
// unclosed openers takes time linear in its length rather than quadratic.
// Regex work isn't counted against the runtime's step budget, so this is the
// only bound on it. Markup spanning more than the cap is left as written.
const INLINE_CODE = new RegExp('`[^`\\n]{0,1000}`', 'g');
// A backslash-escaped punctuation mark is that mark, never markup, so it is
// held aside as a private-use character until the markup is gone.
const ESCAPED = /\\([!-/:-@[-`{-~])/g;
const ESCAPE_BASE = 0xe000;
const HELD_ESCAPE = /[\ue000-\ue07f]/g;
// A body that already holds one of those characters leaves its escapes
// unresolved, so its own characters can't come back as punctuation.
const HAS_HELD_ESCAPE = /[\ue000-\ue07f]/;
const LINK_DEFINITION = /^[ \t]{0,3}\[([^\]\n]{1,500})\]:[ \t]*\S.*$/gm;
const IMAGE_OR_LINK = /!?\[([^\]\n]{0,500})\]\([^)\n]{0,1000}\)/g;
const REFERENCE_LINK = /!?\[([^\]\n]{0,500})\]\[[^\]\n]{0,500}\]/g;
const SHORTCUT_LINK = /!?\[([^\]\n]{1,500})\]/g;
const AUTOLINK =
  /<([a-z][a-z0-9+.-]{1,31}:[^\s<>]{0,1000}|[^\s<>@]{1,256}@[^\s<>]{1,256})>/gi;
const HTML_TAG = /<\/?[a-z][^>\n]{0,500}>/gi;
const LINE_MARKER =
  /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm;
const THEMATIC_BREAK = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm;
// The `===` or `---` line under a setext heading.
const SETEXT_UNDERLINE = /^[ \t]{0,3}(?:=+|-+)[ \t]*$/gm;
const EMPHASIS = /(\*{1,3}|~~)(?=\S)([\s\S]{0,1000}?\S)\1/g;
// Underscores mark emphasis only at a word's edge, as in CommonMark, so
// `snake_case_name` keeps its underscores.
const UNDERSCORE_EMPHASIS =
  /(?<![\p{L}\p{N}_])(_{1,3})(?=\S)([\s\S]{0,1000}?\S)\1(?![\p{L}\p{N}_])/gu;
// Emphasis nests, `***x***` and `**_x_**`; deeper nesting than this is left.
const EMPHASIS_PASSES = 4;
const WHITESPACE = /\s+/g;

/**
 * The text a reader sees in a Markdown body, as one line: code blocks and
 * inline code dropped; inline, reference and shortcut links and images
 * reduced to their text, autolinks to their address, and link definitions
 * dropped; heading, quote and list markers, setext underlines, thematic
 * breaks, HTML tags and emphasis removed; backslash escapes resolved;
 * whitespace collapsed to single spaces. `words(markdownText(Body))` counts
 * its words.
 */
// Units of `chargeWork` per character `markdownText` reads: about 1.4µs at
// about 50ns a unit.
const MARKDOWN_WORK_PER_CHARACTER = 28;

function markdownText(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const holdEscapes = !HAS_HELD_ESCAPE.test(value);
  let text = value.replace(FENCED_CODE, ' ').replace(INLINE_CODE, ' ');
  if (holdEscapes) {
    text = text.replace(ESCAPED, (_match, mark: string) =>
      String.fromCharCode(ESCAPE_BASE + mark.charCodeAt(0)),
    );
  }
  const labels = new Set<string>();
  text = text.replace(LINK_DEFINITION, (_match, label: string) => {
    labels.add(label.trim().toLowerCase());
    return ' ';
  });
  text = text
    .replace(IMAGE_OR_LINK, '$1')
    .replace(REFERENCE_LINK, '$1')
    .replace(SHORTCUT_LINK, (match, label: string) =>
      labels.has(label.trim().toLowerCase()) ? label : match,
    )
    .replace(AUTOLINK, '$1')
    .replace(HTML_TAG, ' ')
    .replace(THEMATIC_BREAK, ' ')
    .replace(SETEXT_UNDERLINE, ' ')
    .replace(LINE_MARKER, '');
  for (let pass = 0; pass < EMPHASIS_PASSES; pass++) {
    const previous = text;
    text = text.replace(EMPHASIS, '$2').replace(UNDERSCORE_EMPHASIS, '$2');
    if (text === previous) break;
  }
  return text
    .replace(HELD_ESCAPE, (held) =>
      holdEscapes
        ? String.fromCharCode(held.charCodeAt(0) - ESCAPE_BASE)
        : held,
    )
    .replace(WHITESPACE, ' ')
    .trim();
}

const bareNativeFilters: Record<string, BareNativeFilter> = {
  'cardDisplayName/0': function* (input) {
    const card = cardBehind(input);
    yield card ? displayNameOf(card) : null;
  },
  'cardMeta/0': function* (input) {
    const card = cardBehind(input);
    const meta = card ? metaOf(card) : null;
    yield meta
      ? Object.fromEntries(
          STABLE_META_KEYS.map((key) => [key, stableMetaValue(meta, key)]),
        )
      : null;
  },
  'cardMeta/1': function* (input, key) {
    if (typeof key !== 'string') {
      throw new JqArgumentError(
        `cardMeta(key) takes a key name as a string, not ${
          key === null ? 'null' : Array.isArray(key) ? 'an array' : typeof key
        }.`,
      );
    }
    if (!STABLE_META_KEYS.includes(key)) {
      throw new JqArgumentError(
        `cardMeta(key) reads ${STABLE_META_KEYS.map((k) => JSON.stringify(k)).join(', ')}, ` +
          `not ${JSON.stringify(key)}: the indexed value of any other ` +
          `metadata differs from a live read of the card.`,
      );
    }
    const card = cardBehind(input);
    const meta = card ? metaOf(card) : null;
    yield meta ? stableMetaValue(meta, key) : null;
  },
  'realmName/0': function* (input) {
    const card = cardBehind(input);
    yield card ? realmNameOf(card) : null;
  },
  'resolveURL/1': function* (input, reference) {
    const card = cardBehind(input);
    yield resolveReference(reference, card ? baseOf(card) : null);
  },
  'resolveURL/2': function* (_input, reference, base) {
    yield resolveReference(reference, base);
  },
  'formatNumber/1': function* (_input, value) {
    yield formatNumber(value);
  },
  'formatNumber/2': function* (_input, value, decimals) {
    yield formatNumber(value, decimals);
  },
  'markdownText/1': function* (_input, value) {
    // Its regular expressions run in one call that the clock can't stop, at
    // about 1.4µs per character on Node 24, so the call is charged by length
    // before it runs and a body too long for the budget never starts.
    if (typeof value === 'string') {
      chargeWork(value.length * MARKDOWN_WORK_PER_CHARACTER);
    }
    yield markdownText(value);
  },
};

export const cardInputNativeFilters = wrapBareNativeFilters(bareNativeFilters);

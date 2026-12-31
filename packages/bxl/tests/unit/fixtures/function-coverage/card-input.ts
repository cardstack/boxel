/**
 * The card-input builtins: `cardDisplayName`, `cardMeta`, `realmName`,
 * `resolveURL`, `formatNumber` and `markdownText`.
 *
 * Each expected value comes from the JavaScript a computed field wrote
 * before the builtin existed, run here on the same value: the class's
 * `displayName`, the card's `[meta]` and `[realmInfo]`, `new URL(reference, base)`,
 * `toLocaleString('en-US', …)`. `markdownText` has no JavaScript original,
 * so its expectations are written out by hand from the Markdown.
 *
 * The card stand-ins carry what a card-api instance carries: the `getFields`
 * stamp that marks a value as a card, a class with a `displayName`, its
 * metadata under `cardstack-meta` and its realm's under `cardstack-realm-info`
 * (prototype getters, as card-api's are), and
 * for a field value its location under `cardstack-relative-to`.
 */
import type { CoverageCase } from './case.ts';

const GET_FIELDS = Symbol.for('cardstack.getFields');
const META = Symbol.for('cardstack-meta');
const REALM_INFO = Symbol.for('cardstack-realm-info');
const RELATIVE_TO = Symbol.for('cardstack-relative-to');

class StubCard {
  static displayName = 'Booking';
  id = 'https://realm.example/bookings/b-1';
  logoURL = '../images/logo.png';
  get [META]() {
    return { lastModified: 1765000000, realmURL: 'https://realm.example/' };
  }
  get [REALM_INFO]() {
    return { name: 'Front Desk', visibility: 'private' };
  }
}
Object.defineProperty(StubCard.prototype, GET_FIELDS, {
  value: () => ({ logoURL: { fieldType: 'contains' } }),
});

class StubField {
  static displayName = 'Venue';
  [RELATIVE_TO] = '@cardstack/catalog/events/event-1';
  photo = './photos/hall.jpg';
}
Object.defineProperty(StubField.prototype, GET_FIELDS, {
  value: () => ({ photo: { fieldType: 'contains' } }),
});

const card = new StubCard();
const venue = new StubField();

const formatValues = [0, 7, -7, 1234, 1234.5, 1234567.891, -0.5, 0.0005, 1e21];

export const cardInputCases: CoverageCase[] = [
  {
    covers: 'cardDisplayName/0',
    source: '"Untitled " & cardDisplayName()',
    input: card,
    expected: `Untitled ${StubCard.displayName}`,
  },
  {
    covers: 'cardDisplayName/0',
    source: 'cardDisplayName()',
    input: venue,
    expected: StubField.displayName,
  },
  {
    covers: 'cardDisplayName/0',
    source: 'cardDisplayName()',
    input: { name: 'plain data, not a card' },
    expected: null,
  },
  {
    covers: 'cardMeta/1',
    source: 'cardMeta("lastModified")',
    input: card,
    expected: card[META].lastModified,
  },
  {
    // A card with no metadata has no lastModified.
    covers: 'cardMeta/1',
    source: 'cardMeta("lastModified")',
    input: venue,
    expected: null,
  },
  {
    // Present on the card, but its indexed value isn't the live one.
    covers: 'cardMeta/1',
    source: 'cardMeta("realmURL")',
    input: card,
    throws: /cardMeta\(key\) reads "lastModified", not "realmURL"/,
  },
  {
    covers: 'cardMeta/1',
    source: 'cardMeta("resourceCreatedAt")',
    input: card,
    throws: /cardMeta\(key\) reads "lastModified", not "resourceCreatedAt"/,
  },
  {
    // A key off the prototype chain is not metadata.
    covers: 'cardMeta/1',
    source: 'cardMeta("toString")',
    input: card,
    throws: /cardMeta\(key\) reads "lastModified", not "toString"/,
  },
  {
    covers: 'cardMeta/1',
    source: 'cardMeta(1)',
    input: card,
    throws: /cardMeta\(key\) takes a key name as a string/,
  },
  {
    covers: 'cardMeta/0',
    source: 'cardMeta()',
    input: card,
    expected: { lastModified: card[META].lastModified },
  },
  {
    covers: 'cardMeta/0',
    source: 'cardMeta()',
    input: 'not a card',
    expected: null,
  },
  {
    covers: 'realmName/0',
    source: 'realmName() & " bookings"',
    input: card,
    expected: `${card[REALM_INFO].name} bookings`,
  },
  {
    // A field value doesn't know its realm.
    covers: 'realmName/0',
    source: 'realmName()',
    input: venue,
    expected: null,
  },
  {
    covers: 'realmName/0',
    source: 'realmName()',
    input: { name: 'plain data, not a card' },
    expected: null,
  },
  {
    covers: 'resolveURL/1',
    source: 'resolveURL(LogoURL)',
    input: card,
    expected: new URL(card.logoURL, card.id).href,
  },
  {
    // A field value has no id; it resolves from the card it sits on, which
    // here is a prefix-form id, so the result stays in prefix form.
    covers: 'resolveURL/1',
    source: 'resolveURL(Photo)',
    input: venue,
    expected: '@cardstack/catalog/events/photos/hall.jpg',
  },
  {
    covers: 'resolveURL/1',
    source: 'resolveURL("https://cdn.example/a b.png")',
    input: card,
    expected: new URL('https://cdn.example/a b.png').href,
  },
  {
    // Nothing to resolve a relative reference against.
    covers: 'resolveURL/1',
    source: 'resolveURL("./x.png")',
    input: { logoURL: './x.png' },
    expected: null,
  },
  {
    covers: 'resolveURL/2',
    source: 'resolveURL("../b?q=1#h", "https://realm.example/a/c/d")',
    expected: new URL('../b?q=1#h', 'https://realm.example/a/c/d').href,
  },
  {
    covers: 'resolveURL/2',
    source: 'resolveURL(null, "https://realm.example/")',
    expected: null,
  },
  {
    // A prefix-form reference is already absolute.
    covers: 'resolveURL/2',
    source:
      'resolveURL("@cardstack/catalog/images/logo.png", "@cardstack/catalog/Listing/l-1")',
    expected: '@cardstack/catalog/images/logo.png',
  },
  {
    // A root-relative path starts at the realm's root, not above it.
    covers: 'resolveURL/2',
    source: 'resolveURL("/images/logo.png", "@cardstack/catalog/Listing/l-1")',
    expected: '@cardstack/catalog/images/logo.png',
  },
  {
    // `..` stops at the realm's root.
    covers: 'resolveURL/2',
    source: 'resolveURL("../../../x.png", "@cardstack/catalog/Listing/l-1")',
    expected: '@cardstack/catalog/x.png',
  },
  {
    covers: 'resolveURL/2',
    source: 'resolveURL("../a?q=1#h", "@cardstack/catalog/Listing/l-1")',
    expected: '@cardstack/catalog/a?q=1#h',
  },
  {
    covers: 'resolveURL/2',
    source: 'resolveURL("$REALM/x.png", "@cardstack/catalog/Listing/l-1")',
    expected: '@cardstack/catalog/x.png',
  },
  {
    // A URL base doesn't say where its realm's root is.
    covers: 'resolveURL/2',
    source: 'resolveURL("$REALM/x.png", "https://realm.example/a/b")',
    expected: null,
  },
  {
    // A prefix-form base has no scheme to lend a protocol-relative reference.
    covers: 'resolveURL/2',
    source: 'resolveURL("//cdn.example/x", "@cardstack/catalog/Listing/l-1")',
    expected: null,
  },
  {
    covers: 'resolveURL/2',
    source: 'resolveURL("//cdn.example/x", "https://realm.example/a/b")',
    expected: new URL('//cdn.example/x', 'https://realm.example/a/b').href,
  },
  ...formatValues.map(
    (value): CoverageCase => ({
      covers: 'formatNumber/1',
      source: 'formatNumber(.)',
      input: value,
      expected: value.toLocaleString('en-US'),
    }),
  ),
  ...formatValues.map(
    (value): CoverageCase => ({
      covers: 'formatNumber/2',
      source: 'formatNumber(., 2)',
      input: value,
      expected: value.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
    }),
  ),
  {
    covers: 'formatNumber/1',
    source: 'formatNumber(.)',
    input: '1234',
    expected: null,
  },
  {
    covers: 'formatNumber/2',
    source: 'formatNumber(1, 1.5)',
    throws: /decimals as a whole number from 0 to 20/,
  },
  {
    covers: 'markdownText/1',
    source: 'markdownText(.)',
    input:
      '# Title\n\nSome **bold** and _soft_ text, with `code` and a ' +
      '[link](https://x.example) and ![alt text](pic.png).\n\n' +
      '```js\nconst skipped = true;\n```\n\n> quoted\n- one\n2. two',
    expected:
      'Title Some bold and soft text, with and a link and alt text. ' +
      'quoted one two',
  },
  {
    covers: 'markdownText/1',
    source: 'words(markdownText(.))',
    input: '## Heading\n\n*one*   two\nthree-four `x`',
    expected: 4,
  },
  {
    // Intraword underscores aren't emphasis, and a thematic break is not text.
    covers: 'markdownText/1',
    source: 'markdownText(.)',
    input: 'Set _max_retries_ in snake_case_name\n\n---\n\n__done__',
    expected: 'Set max_retries in snake_case_name done',
  },
  {
    // An escaped mark is text; an autolink reads as its address.
    covers: 'markdownText/1',
    source: 'markdownText(.)',
    input: 'A \\*literal\\* star, \\_x\\_ and \\[y\\] at <https://x.example/a>',
    expected: 'A *literal* star, _x_ and [y] at https://x.example/a',
  },
  {
    // A setext heading's underline is not a word.
    covers: 'markdownText/1',
    source: 'words(markdownText(.))',
    input: 'Big Title\n=========\n\nSmaller one\n---\n\nBody text',
    expected: 6,
  },
  {
    // Reference and shortcut links read as their text; definitions are dropped.
    covers: 'markdownText/1',
    source: 'markdownText(.)',
    input:
      'See [the docs][d], [Spec][] and [home].\n\n' +
      '[d]: https://x.example/docs\n[spec]: https://x.example/spec "Spec"\n' +
      '[home]: /',
    expected: 'See the docs, Spec and home.',
  },
  {
    // A private-use character in the body stays itself, not the punctuation
    // an escape is held as.
    covers: 'markdownText/1',
    source: 'markdownText(.)',
    input: 'a \ue02a b',
    expected: 'a \ue02a b',
  },
  {
    // Unclosed openers in a large body stay as written, in linear time.
    covers: 'markdownText/1',
    source: 'markdownText(.)',
    input: '*a _a ~~a [a <a '.repeat(2000),
    expected: '*a _a ~~a [a <a '.repeat(2000).trim(),
  },
  {
    // A body too long for the step budget is refused before it is read.
    covers: 'markdownText/1',
    source: 'markdownText(.)',
    input: '*a _a ~~a [a <a '.repeat(20000),
    throws: /step runtime limit/,
  },
  {
    covers: 'markdownText/1',
    source: 'markdownText(.)',
    input: null,
    expected: null,
  },
];

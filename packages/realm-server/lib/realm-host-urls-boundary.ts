import { createHash } from 'crypto';
import type Koa from 'koa';
import type { Readable } from 'stream';
import {
  ensureTrailingSlash,
  HtmlResourceType,
  MAX_REALMS_PER_SEARCH_REQUEST,
  MAX_SEARCH_PAYLOAD_DEPTH,
  RealmPaths,
} from '@cardstack/runtime-common';
import { jsonNestsDeeperThan } from '@cardstack/runtime-common/json-validation';
import {
  fullRequestURL,
  readRequestText,
  servesStoredBytes,
  setRequestText,
} from '../middleware/index.ts';
import { nodeStreamToText } from '../stream.ts';
import {
  requestHostURL,
  type HostURLMatch,
  type HostURLResolver,
  type RenderedAgainstURLs,
} from './realm-host-urls.ts';

// The one place a request on a host URL and its response are translated
// between the host URL and the realm's URL (ADR 033 §1.5). Everything stored
// stays canonical (ADR 002): the realm reads and writes its own URL, and a
// visitor sees only the host URL they came in on.
//
// `resolveHostURLs` has already made the request's path name the realm's URL.
// On the way in this translates the rest of the request: its query string and
// its JSON body, so that card ids and code refs in a `_search`, an
// `_operations` or a `_capabilities` request name the realm's URL. On the way
// out it translates every response header, and the body of an HTML, JSON or
// compiled module response. The realm's URL and its canonical host URL are translated to the
// host URL the request came in on. In stored HTML, each URL that HTML was
// rendered against is translated too, so a page is right whichever of them
// its markup names, also while the realm's HTML is rendered again against a
// new canonical host URL (ADR 033 §1.8). Only stored HTML is translated from
// those URLs: anywhere else, such as in a card's data, a URL that names one
// of them is data the realm holds. A page's canonical link and `og:url` name
// the canonical host URL instead (ADR 033 §1.4). A redirect of a page to
// the canonical host URL (`redirectToCanonicalHostURL`) is not translated.
//
// A response on the realm's own URL names the realm's URL wherever the stored
// HTML it serves names a URL that HTML was rendered against, so that the app
// links into the realm, not to its site (ADR 033 §1.8). Only stored HTML is
// changed: a served page, and the `html` resources of a search or a +html
// read. A canonical link and an `og:url` keep the URL they name (§1.4).
//
// Nothing translated is stored. A response that serves a file's stored bytes
// (a plain file read, a card-source read, or a range of either) is answered
// untranslated, so that a client which writes the file back writes what the
// realm holds. The realm marks such a response itself, whatever the request
// asked for.
//
// A translated response is a different representation from the realm's, and
// it changes when the canonical host URL or the URLs stored HTML was rendered
// against change, which the realm's ETag does not see. So every ETag on a host
// URL carries a suffix that names the translation, and a conditional request
// has the suffix removed before the realm compares it. A validator with
// another suffix, or none, never matches.

// The cache policy of a response on a host URL that sets none of its own.
export const DEFAULT_CACHE_CONTROL = 'private, no-cache';

const UNTRANSLATED_RESPONSE_STATE = 'hostURLResponseUntranslated';

// Answers a request on a host URL with a temporary redirect to `target`, an
// address on the realm's canonical host URL. The response is not translated:
// the translation names the host URL the request came in on wherever a
// response names the canonical host URL, so it would turn the redirect into
// a redirect to the same address. The redirect is a 302, never a 301, since
// a browser keeps a 301 and another host URL can become canonical
// (ADR 033 §1.4). It is not stored, so the next request asks again.
export function redirectToCanonicalHostURL(
  ctxt: Koa.Context,
  target: URL,
): void {
  (ctxt.state as Record<string, unknown>)[UNTRANSLATED_RESPONSE_STATE] = true;
  ctxt.redirect(target.href);
  ctxt.status = 302;
  ctxt.set('Cache-Control', 'no-store');
}

// Whether the response is left as it is on the way out, as a redirect to the
// canonical host URL is.
export function isUntranslatedResponse(ctxt: Koa.Context): boolean {
  return (
    (ctxt.state as Record<string, unknown>)[UNTRANSLATED_RESPONSE_STATE] ===
    true
  );
}

// A request whose body names ids: JSON, JSON:API and the operations envelope.
function isJSONType(contentType: string): boolean {
  let type = contentType.split(';')[0].trim().toLowerCase();
  return type === 'application/json' || type.endsWith('+json');
}

// The card+html and file-meta+html reads: JSON documents that carry markup,
// a `head` rendering's canonical link and `og:url` among it.
function isMarkupEnvelopeType(type: string): boolean {
  return type.endsWith('+html');
}

// A compiled module. Its exports name their own module by the realm's URL,
// which is how the browser identifies a card's type, so on a host URL it
// names the host URL, as the card data and route types beside it do.
function isModuleType(type: string): boolean {
  return type === 'text/javascript' || type === 'application/javascript';
}

// The response types whose bodies are translated.
function isTranslatedResponseType(type: string): boolean {
  return (
    type === 'text/html' ||
    type === 'application/json' ||
    type.endsWith('+json') ||
    type.endsWith('+html') ||
    isModuleType(type)
  );
}

const CONFIG_META =
  /^(<meta name="@cardstack\/host\/config\/environment" content=")([^"]*)("[^>]*>)$/;
const LINK_OR_META = /<(?:link|meta)\b[^>]*>/gi;
const CANONICAL_TAG =
  /\brel\s*=\s*["']?[^"'>]*\bcanonical\b|\bproperty\s*=\s*["']?og:url["'\s/>]/i;

const ENTITY_TAG = /(W\/)?"([^"]*)"/g;
const CONDITIONAL_HEADERS = ['if-match', 'if-none-match', 'if-range'];
// An `If-Range` can name a date in place of an entity tag.
const HTTP_DATE =
  /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// What may follow a URL that names a realm or host root without its trailing
// slash: the end of the text, a query, a fragment, or the end of a quoted or
// delimited value, including a template literal or statement in a module.
// Anything else, such as `realm-two/`, is another URL.
const AFTER_BARE_ROOT = `(?=$|[?#"'\\s<>),;\`])`;

// Replaces each key of `pairs` with its value in one pass, longest key first,
// so that no replacement is translated again. Each key is a URL that ends with
// a slash. The same URL without its slash is replaced too, where it ends a
// URL.
class Replacer {
  #pairs: Map<string, string>;
  #pattern: RegExp | undefined;

  constructor(pairs: [string, string][]) {
    this.#pairs = new Map();
    let bareRoots = new Set<string>();
    for (let [from, to] of pairs) {
      if (from !== to && !this.#pairs.has(from)) {
        this.#pairs.set(from, to);
        // The same URL inside a query string or the encoded config.
        this.#pairs.set(encodeURIComponent(from), encodeURIComponent(to));
        let bareFrom = from.replace(/\/$/, '');
        if (bareFrom !== from && !this.#pairs.has(bareFrom)) {
          this.#pairs.set(bareFrom, to.replace(/\/$/, ''));
          bareRoots.add(bareFrom);
        }
      }
    }
    let keys = [...this.#pairs.keys()].sort((a, b) => b.length - a.length);
    this.#pattern = keys.length
      ? new RegExp(
          keys
            .map((key) =>
              bareRoots.has(key)
                ? `${escapeRegExp(key)}${AFTER_BARE_ROOT}`
                : escapeRegExp(key),
            )
            .join('|'),
          'g',
        )
      : undefined;
  }

  replace(text: string): string {
    if (!this.#pattern) {
      return text;
    }
    return text.replace(this.#pattern, (match) => this.#pairs.get(match)!);
  }
}

// The text that a body must contain to name one of `urls`: each URL without
// its trailing slash, in the forms a `Replacer` finds.
function needlesFor(urls: readonly string[]): string[] {
  return urls.flatMap((url) => {
    let bare = url.replace(/\/$/, '');
    return [bare, encodeURIComponent(bare)];
  });
}

function namesAny(text: string, needles: readonly string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}

// Stored HTML with its URLs mapped by `replacer`, and those in its canonical
// link and `og:url` by `canonical`, or left as they are without one. The host
// app's config in a page is data, not stored HTML, and is left as it is.
function mapStoredHTML(
  html: string,
  replacer: Replacer,
  canonical?: Replacer,
): string {
  let out = '';
  let last = 0;
  for (let match of html.matchAll(LINK_OR_META)) {
    let tag = match[0];
    out += replacer.replace(html.slice(last, match.index));
    if (CONFIG_META.test(tag)) {
      out += tag;
    } else if (CANONICAL_TAG.test(tag)) {
      out += canonical ? canonical.replace(tag) : tag;
    } else {
      out += replacer.replace(tag);
    }
    last = match.index + tag.length;
  }
  return out + replacer.replace(html.slice(last));
}

// A JSON:API document with the markup of each of its `html` resources mapped
// by `map`, which gets the URL of the resource's card. The rest of the
// document is not stored HTML, and is left as it is. A document that isn't
// JSON, or in which nothing changes, is returned as it is.
function mapHTMLResources(
  text: string,
  map: (html: string, cardURL: string) => string,
): string {
  let doc: { data?: unknown; included?: unknown } | null;
  try {
    doc = JSON.parse(text);
  } catch {
    return text;
  }
  if (!doc || typeof doc !== 'object') {
    return text;
  }
  let resources = [
    ...(Array.isArray(doc.data) ? doc.data : [doc.data]),
    ...(Array.isArray(doc.included) ? doc.included : []),
  ] as ({
    type?: unknown;
    id?: unknown;
    attributes?: { html?: unknown };
  } | null)[];
  let changed = false;
  for (let resource of resources) {
    if (
      !resource ||
      typeof resource !== 'object' ||
      resource.type !== HtmlResourceType ||
      typeof resource.id !== 'string' ||
      typeof resource.attributes?.html !== 'string'
    ) {
      continue;
    }
    // An `html` resource's id is its card's URL, then `#` and the rendering
    // it is.
    let html = map(resource.attributes.html, resource.id.split('#')[0]);
    if (html !== resource.attributes.html) {
      resource.attributes.html = html;
      changed = true;
    }
  }
  return changed ? JSON.stringify(doc) : text;
}

export class HostURLTranslator {
  readonly match: HostURLMatch;
  #inbound: Replacer;
  #outbound: Replacer;
  #canonical: Replacer;
  // The URLs stored HTML was rendered against, as the host URL, and in a
  // canonical link and `og:url` as the canonical host URL. These apply only
  // to stored HTML: anything else that names such a URL is data the realm
  // holds, which a client can write back.
  #fromRenderedAgainst: Replacer;
  #fromRenderedAgainstCanonical: Replacer;
  #renderedAgainstNeedles: string[];
  #realmPath: string;
  #hostPath: string;
  #validatorSuffix: string;

  // A translator for one host URL, or for several at once, as a federated
  // search that names more than one needs. Every replacement of every match
  // is made in one pass, longest URL first, so one host URL inside another's
  // path never translates the other. A path, as in a Location, is translated
  // for the first match only.
  constructor(match: HostURLMatch | readonly HostURLMatch[]) {
    let matches = Array.isArray(match)
      ? (match as readonly HostURLMatch[])
      : [match as HostURLMatch];
    this.match = matches[0];
    type URLs = {
      hostURL: string;
      realmURL: string;
      canonicalHostURL: string;
      renderedAgainstURLs: readonly string[];
    };
    let urls: URLs[] = matches.map((match) => ({
      hostURL: match.hostURL,
      realmURL: match.realmURL,
      canonicalHostURL: match.canonicalHostURL ?? match.hostURL,
      renderedAgainstURLs: match.renderedAgainstURLs ?? [],
    }));
    let pairs = (map: (entry: URLs) => [string, string][]) => urls.flatMap(map);
    // A visitor names only the host URLs the realm has now, so a URL that
    // stored HTML was rendered against is translated on the way out only.
    this.#inbound = new Replacer(
      pairs(({ hostURL, realmURL, canonicalHostURL }) => [
        [hostURL, realmURL],
        [canonicalHostURL, realmURL],
      ]),
    );
    this.#outbound = new Replacer(
      pairs(({ hostURL, realmURL, canonicalHostURL }) => [
        [realmURL, hostURL],
        [canonicalHostURL, hostURL],
      ]),
    );
    this.#canonical = new Replacer(
      pairs(({ hostURL, realmURL, canonicalHostURL }) => [
        [realmURL, canonicalHostURL],
        [hostURL, canonicalHostURL],
      ]),
    );
    this.#fromRenderedAgainst = new Replacer(
      pairs(({ hostURL, renderedAgainstURLs }) =>
        renderedAgainstURLs.map((url): [string, string] => [url, hostURL]),
      ),
    );
    this.#fromRenderedAgainstCanonical = new Replacer(
      pairs(({ canonicalHostURL, renderedAgainstURLs }) =>
        renderedAgainstURLs.map((url): [string, string] => [
          url,
          canonicalHostURL,
        ]),
      ),
    );
    this.#renderedAgainstNeedles = needlesFor(
      urls.flatMap(({ renderedAgainstURLs }) => renderedAgainstURLs),
    );
    this.#realmPath = new URL(urls[0].realmURL).pathname;
    this.#hostPath = new URL(urls[0].hostURL).pathname;
    let hash = createHash('sha256')
      .update(
        urls
          .flatMap(
            ({ realmURL, hostURL, canonicalHostURL, renderedAgainstURLs }) => [
              realmURL,
              hostURL,
              canonicalHostURL,
              ...renderedAgainstURLs,
            ],
          )
          .join('\n'),
      )
      .digest('base64url')
      .slice(0, 12);
    this.#validatorSuffix = `.h${hash}`;
  }

  // The realm's ETag, as the ETag of this translation of it. A module's ETag
  // is written without quotes, and gets the same mark.
  outboundETag(value: string): string {
    if (!value.includes('"')) {
      return value.trim() ? `${value}${this.#validatorSuffix}` : value;
    }
    return value.replace(
      ENTITY_TAG,
      (_match, weak: string | undefined, tag: string) =>
        `${weak ?? ''}"${tag}${this.#validatorSuffix}"`,
    );
  }

  // A conditional header's entity tags, as the realm's own. A tag from
  // another translation keeps a mark that matches no realm ETag.
  inboundConditional(value: string): string {
    if (!value.includes('"')) {
      if (HTTP_DATE.test(value.trim())) {
        return value;
      }
      return value
        .split(',')
        .map((token) => {
          let tag = token.trim();
          if (!tag || tag === '*') {
            return tag;
          }
          return tag.endsWith(this.#validatorSuffix)
            ? tag.slice(0, -this.#validatorSuffix.length)
            : `${tag}.stale`;
        })
        .join(', ');
    }
    return value.replace(
      ENTITY_TAG,
      (_match, weak: string | undefined, tag: string) => {
        let realmTag = tag.endsWith(this.#validatorSuffix)
          ? tag.slice(0, -this.#validatorSuffix.length)
          : `${tag}.stale`;
        return `${weak ?? ''}"${realmTag}"`;
      },
    );
  }

  // Text from a visitor, with the host URLs it names as the realm's URL.
  inbound(text: string): string {
    return this.#inbound.replace(text);
  }

  // Text bound for a visitor, with the realm's URL and its canonical host URL
  // as the host URL the request came in on.
  outbound(text: string): string {
    return this.#outbound.replace(text);
  }

  // A path below the realm's URL, as the same path below the host URL.
  // Any other path is returned as it is.
  outboundPath(path: string): string {
    if (path.startsWith(this.#realmPath)) {
      return `${this.#hostPath}${path.slice(this.#realmPath.length)}`;
    }
    if (`${path}/` === this.#realmPath) {
      return this.#hostPath.replace(/\/$/, '') || '/';
    }
    return path;
  }

  outboundHeader(name: string, value: string): string {
    let lowerName = name.toLowerCase();
    if (lowerName === 'etag') {
      return this.outboundETag(value);
    }
    if (lowerName === 'location' && value.startsWith('/')) {
      return this.outboundPath(value);
    }
    return this.outbound(value);
  }

  // A served page. The canonical link and `og:url` name the canonical host
  // URL, and the host app's config is translated as data, since its routing
  // map names paths as well as URLs.
  outboundHTML(html: string): string {
    let out = '';
    let last = 0;
    for (let tag of html.matchAll(LINK_OR_META)) {
      out += this.outbound(html.slice(last, tag.index));
      out += this.#outboundTag(tag[0]);
      last = tag.index + tag[0].length;
    }
    return out + this.outbound(html.slice(last));
  }

  // A response body. A page is built from stored HTML, and in a JSON
  // document the markup of each `html` resource is stored HTML, so these are
  // also translated from the URLs stored HTML was rendered against
  // (ADR 033 §1.8). The rest of the body is translated from the realm's URL
  // and its canonical host URL only.
  outboundBody(text: string, type: string): string {
    if (type === 'text/html') {
      return this.outboundHTML(this.#storedHTML(text));
    }
    if (isModuleType(type)) {
      return this.outbound(text);
    }
    let translated = namesAny(text, this.#renderedAgainstNeedles)
      ? mapHTMLResources(text, (html) => this.#storedHTML(html))
      : text;
    if (isMarkupEnvelopeType(type)) {
      return this.#outboundMarkupEnvelope(translated);
    }
    return this.outbound(translated);
  }

  // Stored HTML, with the URLs it was rendered against as the host URL.
  #storedHTML(html: string): string {
    return mapStoredHTML(
      html,
      this.#fromRenderedAgainst,
      this.#fromRenderedAgainstCanonical,
    );
  }

  // Each string in the document is translated as markup, so a `head`
  // rendering's canonical link and `og:url` name the canonical host URL.
  #outboundMarkupEnvelope(text: string): string {
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      return this.outbound(text);
    }
    let walk = (value: unknown): unknown => {
      if (typeof value === 'string') {
        return this.outboundHTML(value);
      }
      if (Array.isArray(value)) {
        return value.map(walk);
      }
      if (value && typeof value === 'object') {
        return Object.fromEntries(
          Object.entries(value).map(([key, child]) => [
            this.outbound(key),
            walk(child),
          ]),
        );
      }
      return value;
    };
    return JSON.stringify(walk(doc));
  }

  #outboundTag(tag: string): string {
    let config = CONFIG_META.exec(tag);
    if (config) {
      let [, open, content, close] = config;
      try {
        return `${open}${encodeURIComponent(this.#outboundConfig(content))}${close}`;
      } catch (e) {
        if (!(e instanceof URIError)) {
          throw e;
        }
        // Not encoded as the host writes it. Its URLs are still translated,
        // in whatever form they are in.
        return this.outbound(tag);
      }
    }
    if (CANONICAL_TAG.test(tag)) {
      return this.#canonical.replace(tag);
    }
    return this.outbound(tag);
  }

  #outboundConfig(encoded: string): string {
    let decoded = decodeURIComponent(encoded);
    let config: Record<string, unknown>;
    try {
      config = JSON.parse(this.outbound(decoded));
    } catch {
      return this.outbound(decoded);
    }
    // The routing map names each route by its path below the server's root,
    // which is the realm's path on the realm's URL.
    if (Array.isArray(config.hostRoutingMap)) {
      config.hostRoutingMap = config.hostRoutingMap.map((rule: unknown) => {
        if (!rule || typeof rule !== 'object') {
          return rule;
        }
        let translated = { ...(rule as Record<string, unknown>) };
        for (let key of ['path', 'redirectTo']) {
          let value = translated[key];
          if (typeof value === 'string' && value.startsWith('/')) {
            translated[key] = this.outboundPath(value);
          }
        }
        return translated;
      });
    }
    return JSON.stringify(config);
  }
}

// Names the realm's URL wherever stored HTML names a URL it was rendered
// against, in a response on the realm's own URL (ADR 033 §1.8). Each realm's
// HTML is mapped back only from the URLs its own HTML was rendered against.
// A canonical link and an `og:url` keep the URL they name (ADR 033 §1.4).
export class StoredHTMLBackMapper {
  // Longest realm URL first, so a realm inside another one's path wins.
  #realms: {
    realmURL: string;
    paths: RealmPaths;
    replacer: Replacer;
  }[];
  // The text a body must contain for the body to need mapping.
  #needles: string[];

  constructor(renderedAgainstURLs: RenderedAgainstURLs) {
    this.#realms = [...renderedAgainstURLs]
      .map(([realmURL, urls]) => ({
        realmURL,
        paths: new RealmPaths(new URL(realmURL)),
        replacer: new Replacer(
          urls.map((url): [string, string] => [url, realmURL]),
        ),
      }))
      .sort((a, b) => b.realmURL.length - a.realmURL.length);
    this.#needles = needlesFor([...renderedAgainstURLs.values()].flat());
  }

  #realmOf(url: string) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    return this.#realms.find(({ paths }) => paths.inRealm(parsed));
  }

  // Whether stored HTML of the realm that `url` is in can need mapping.
  mapsRealmOf(url: string): boolean {
    return this.#realmOf(url) !== undefined;
  }

  // Stored HTML of the realm that `url` is in, naming the realm's URL.
  html(html: string, url: string): string {
    let realm = this.#realmOf(url);
    return realm ? mapStoredHTML(html, realm.replacer) : html;
  }

  // A response body. A page is mapped as the realm's page at `requestURL`. In
  // a JSON document only the markup of its `html` resources is mapped, each
  // as its card's realm's HTML, since the rest of the document is not stored
  // HTML.
  body(text: string, type: string, requestURL: string): string {
    if (type === 'text/html') {
      return this.html(text, requestURL);
    }
    if (!namesAny(text, this.#needles)) {
      return text;
    }
    return mapHTMLResources(text, (html, cardURL) => this.html(html, cardURL));
  }
}

// The server's search across realms, which serves the stored HTML of the
// realms it searches from a path in none of them.
const FEDERATED_SEARCH_PATH = '/_federated-search';

// The back-mapper for the newest read of the URLs stored HTML was rendered
// against. Each read is a new map, so the map itself is the key.
let lastBackMapper:
  | { source: RenderedAgainstURLs; mapper: StoredHTMLBackMapper }
  | undefined;

function backMapperFor(
  renderedAgainstURLs: RenderedAgainstURLs,
): StoredHTMLBackMapper {
  if (lastBackMapper?.source !== renderedAgainstURLs) {
    lastBackMapper = {
      source: renderedAgainstURLs,
      mapper: new StoredHTMLBackMapper(renderedAgainstURLs),
    };
  }
  return lastBackMapper.mapper;
}

// Whether a response's body is one that may be translated: not a file's
// stored bytes, nor a range of them, nor compressed.
function hasTranslatableBody(ctxt: Koa.Context): boolean {
  // A file's stored bytes, and every range of them, are passed on as they
  // are. Only the realm serves ranges, and only of stored bytes, so a range
  // and the full response it is part of are never translated differently.
  if (servesStoredBytes(ctxt) || ctxt.status === 206) {
    return false;
  }
  // Koa reads an absent header as ''. A compressed body can't be read as
  // text here.
  return (
    isTranslatedResponseType(ctxt.response.type) &&
    ['', 'identity'].includes(ctxt.response.get('content-encoding'))
  );
}

// Maps the stored HTML in a response on the realm's own URL back to the
// realm's URL. While no realm's HTML was rendered against another URL, this
// costs no more than a cached lookup.
async function backMapAtRealmURL(
  ctxt: Koa.Context,
  resolver: HostURLResolver,
): Promise<void> {
  // Only stored HTML is rendered against another URL, so a module has
  // nothing to map back.
  if (
    ctxt.body == null ||
    !hasTranslatableBody(ctxt) ||
    isModuleType(ctxt.response.type)
  ) {
    return;
  }
  let renderedAgainstURLs = await resolver.renderedAgainstURLs();
  if (renderedAgainstURLs.size === 0) {
    return;
  }
  let mapper = backMapperFor(renderedAgainstURLs);
  let requestURL = fullRequestURL(ctxt).href;
  if (!mapper.mapsRealmOf(requestURL) && ctxt.path !== FEDERATED_SEARCH_PATH) {
    return;
  }
  let text = await responseText(ctxt.body);
  if (text === undefined) {
    return;
  }
  let mapped = mapper.body(text, ctxt.response.type, requestURL);
  if (mapped !== text || typeof ctxt.body !== 'string') {
    // Content-Type is already set, so assigning a string keeps it and sets
    // the new length.
    ctxt.body = mapped;
  }
}

// A translator depends only on the URLs of its matches, so one is kept for
// each set of them that requests come in on, up to a bound.
const TRANSLATOR_CACHE_SIZE = 500;
const translators = new Map<string, HostURLTranslator>();

export function translatorFor(
  match: HostURLMatch | readonly HostURLMatch[],
): HostURLTranslator {
  let matches = Array.isArray(match)
    ? (match as readonly HostURLMatch[])
    : [match as HostURLMatch];
  let key = JSON.stringify(
    matches.map((match) => [
      match.hostURL,
      match.realmURL,
      match.canonicalHostURL ?? '',
      ...(match.renderedAgainstURLs ?? []),
    ]),
  );
  let translator = translators.get(key);
  if (translator) {
    // Most recently used last, so the oldest is the first one evicted.
    translators.delete(key);
  } else {
    translator = new HostURLTranslator(match);
    if (translators.size >= TRANSLATOR_CACHE_SIZE) {
      translators.delete(translators.keys().next().value!);
    }
  }
  translators.set(key, translator);
  return translator;
}

async function responseText(body: unknown): Promise<string | undefined> {
  if (typeof body === 'string') {
    return body;
  }
  if (Buffer.isBuffer(body)) {
    return body.toString('utf8');
  }
  if (body && typeof (body as Readable).pipe === 'function') {
    return await nodeStreamToText(body as Readable);
  }
  if (body && typeof body === 'object') {
    return JSON.stringify(body);
  }
  return undefined;
}

const BODY_METHODS = ['POST', 'PATCH', 'PUT', 'QUERY', 'DELETE'];

// A request's conditional headers, query string and, when `body` is set, its
// body, translated into the realm's terms.
async function translateRequest(
  ctxt: Koa.Context,
  translator: HostURLTranslator,
  { body }: { body: boolean },
): Promise<void> {
  let headers = ctxt.req.headers as Record<string, string | undefined>;
  for (let name of CONDITIONAL_HEADERS) {
    let value = headers[name];
    if (typeof value === 'string') {
      headers[name] = translator.inboundConditional(value);
    }
  }
  let querystring = ctxt.querystring;
  if (querystring) {
    let translated = translator.inbound(querystring);
    if (translated !== querystring) {
      ctxt.querystring = translated;
      ctxt.originalUrl = ctxt.url;
    }
  }
  if (body) {
    let text = await readRequestText(ctxt);
    let translated = translator.inbound(text);
    if (translated !== text) {
      setRequestText(ctxt, translated);
    }
  }
}

// A response's headers and body, translated into the terms of the host URLs
// the request named.
async function translateResponse(
  ctxt: Koa.Context,
  translator: HostURLTranslator,
): Promise<void> {
  for (let [name, value] of Object.entries(ctxt.response.headers)) {
    if (typeof value === 'string') {
      let translated = translator.outboundHeader(name, value);
      if (translated !== value) {
        ctxt.set(name, translated);
      }
    }
  }
  let type = ctxt.response.type;
  if (!hasTranslatableBody(ctxt)) {
    return;
  }
  if (ctxt.body == null) {
    // A HEAD answered without its body gives the length of the untranslated
    // body, which is not the length a GET of it returns. Koa sets the
    // length when there is a body to translate below, HEAD or not.
    if (ctxt.method === 'HEAD') {
      ctxt.remove('Content-Length');
    }
    return;
  }
  let text = await responseText(ctxt.body);
  if (text === undefined) {
    return;
  }
  let translated = translator.outboundBody(text, type);
  if (translated !== text || typeof ctxt.body !== 'string') {
    // Content-Type is already set, so assigning a string keeps it and sets
    // the new length.
    ctxt.body = translated;
  }
}

const FEDERATED_SEARCH_TRANSLATOR_STATE = 'federatedSearchHostURLTranslator';

// Translates a request on a host URL and its response, and maps stored HTML
// in a response on the realm's own URL back to the realm's URL. Runs right
// after `resolveHostURLs`, so it is the outermost code that sees the request
// in the realm's terms. A federated search's response is translated here too,
// for the host URLs `translateFederatedSearchAtHostURLs` found in its
// request.
export function translateAtHostURLs(
  resolver: HostURLResolver,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function translateAtHostURL(ctxt, next) {
    let match = requestHostURL(ctxt);
    if (!match) {
      await next();
      await backMapAtRealmURL(ctxt, resolver);
      let federated = (ctxt.state as Record<string, unknown>)[
        FEDERATED_SEARCH_TRANSLATOR_STATE
      ] as HostURLTranslator | undefined;
      if (federated) {
        await translateResponse(ctxt, federated);
      }
      return;
    }
    let translator = translatorFor(match);

    await translateRequest(ctxt, translator, {
      body:
        BODY_METHODS.includes(ctxt.method) &&
        isJSONType(ctxt.get('content-type')),
    });

    await next();

    // A response on a host URL can depend on the visitor: the realm answers
    // a card or file path by the visitor's access, so one visitor can get a
    // response where another gets a 404. A response that doesn't say how it
    // may be cached is kept by no shared cache, and is checked again before
    // each use. Most responses already have a policy here: the server marks
    // every request whose Accept names one of the realm's types, `text/html`
    // among them, as not to be stored before it is handled. So this reaches
    // mostly the responses to a `*/*` request that set no policy of their
    // own.
    if (!ctxt.response.get('Cache-Control')) {
      ctxt.set('Cache-Control', DEFAULT_CACHE_CONTROL);
    }
    if (isUntranslatedResponse(ctxt)) {
      return;
    }
    await translateResponse(ctxt, translator);
  };
}

// Translates a `/_federated-search` that names a realm by one of its host
// URLs, as the realm's own search on that host URL is translated: the request
// here, to the realm's URL, and the response in `translateAtHostURLs`, to the
// host URL, once stored HTML is mapped back to the realm's URL (ADR 033
// §1.5). Only an entry that is a host URL itself counts, as only a realm's
// own URL does. Mounted on the route, so it runs before the procedure's
// Limits step sheds a search under load: a shed search has paid for its
// lookup (a cache, which reads the database on a miss). A request naming
// more realms than a search may fan out to is left as it is, and refused
// like any other.
export function translateFederatedSearchAtHostURLs(
  resolver: HostURLResolver,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function translateFederatedSearchAtHostURL(ctxt, next) {
    if (requestHostURL(ctxt) || !BODY_METHODS.includes(ctxt.method)) {
      await next();
      return;
    }
    let payload: { realms?: unknown } | undefined;
    try {
      payload = JSON.parse(await readRequestText(ctxt));
    } catch {
      // The search refuses a body that isn't JSON itself.
    }
    // Writing the body back out recurses through it, so a body nested too
    // deep is left untranslated for the search to refuse.
    if (jsonNestsDeeperThan(payload, MAX_SEARCH_PAYLOAD_DEPTH)) {
      payload = undefined;
    }
    let realms = Array.isArray(payload?.realms) ? payload.realms : [];
    // Each entry as the URL it names, in the form a host URL is written in.
    let hrefs = realms.map((realm: unknown) => {
      if (typeof realm !== 'string') {
        return undefined;
      }
      let url = URL.parse(ensureTrailingSlash(realm.trim()));
      return url && (url.protocol === 'http:' || url.protocol === 'https:')
        ? url.href
        : undefined;
    });
    let urls = new Set(hrefs.filter((href): href is string => !!href));
    let matches: HostURLMatch[] = [];
    if (urls.size > 0 && urls.size <= MAX_REALMS_PER_SEARCH_REQUEST) {
      for (let match of await Promise.all(
        [...urls].map((url) => resolver.resolve(new URL(url))),
      )) {
        if (match && urls.has(match.hostURL)) {
          matches.push(match);
        }
      }
    }
    if (matches.length > 0) {
      // A realm named by several host URLs is answered on its canonical one,
      // whichever order the search names them in.
      matches.sort((a, b) => Number(b.isCanonical) - Number(a.isCanonical));
      let hostURLs = new Set(matches.map((match) => match.hostURL));
      // An entry that names a host URL in another form, such as with an
      // upper-case host or a default port, is written as the host URL, so
      // the translation of the body finds it.
      if (
        realms.some(
          (realm: unknown, index: number) =>
            hostURLs.has(hrefs[index]!) && realm !== hrefs[index],
        )
      ) {
        payload!.realms = realms.map((realm: unknown, index: number) =>
          hostURLs.has(hrefs[index]!) ? hrefs[index] : realm,
        );
        setRequestText(ctxt, JSON.stringify(payload));
      }
      let translator = translatorFor(matches);
      (ctxt.state as Record<string, unknown>)[
        FEDERATED_SEARCH_TRANSLATOR_STATE
      ] = translator;
      await translateRequest(ctxt, translator, { body: true });
    }
    await next();
  };
}

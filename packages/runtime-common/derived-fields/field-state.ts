// How each rule field of a card stands, carried in the card's own read.
//
// A card with derived fields says, under `meta.annotations` of its card
// document, whether each such field is due a refresh, how it lags and why its
// last refresh failed, as the field's `derived` annotation, so an app can
// show "updating" without a second request. It comes from the card's watch rows, in one query, and a
// card with none is answered as it would be without derived fields.
//
// A field becoming due moves no index row, so the card's validator would not
// move with it. The state is therefore folded into the ETag the read answers
// with, and taken back out of a conditional request before it is compared.

import type { DerivedFieldRule } from '../invalidation/rules.ts';
import type { FieldStatus } from '../invalidation/watches.ts';

export interface DerivedFieldState {
  // Whether the field is due a refresh that the realm will run by itself, so
  // the value read may be behind until that refresh lands. A field due that
  // only a fresh read refreshes is not pending: it is `behind`.
  pending: boolean;
  // How the field refreshes, in the form an author writes: at once, at most
  // once a period, when a field that reads it is refreshed, or when a read
  // asks for it.
  lag: 'immediate' | `${number}ms` | `${number}s` | 'with-reader' | 'on-read';
  // The value read is out of date until somebody reads the card fresh: the
  // field is due and nothing refreshes it but a fresh read, or a field it
  // reads, at some depth, is.
  behind?: true;
  // Why the last refresh failed, when it did. The field keeps the value it
  // had.
  error?: string;
  // A save wrote the field's value over the computed one. The field holds
  // what was written and is not filled until a save clears it.
  overridden?: true;
  // The field has no value yet: nothing has been computed for it, and no
  // save has written one. It reads as empty until its first refresh.
  neverComputed?: true;
}

export type DerivedFieldStates = Record<string, DerivedFieldState>;

export function lagOf(rule: DerivedFieldRule): DerivedFieldState['lag'] {
  switch (rule.lag.kind) {
    case 'zero':
      return 'immediate';
    case 'downstream':
      return 'with-reader';
    case 'read':
      return 'on-read';
    default:
      return rule.lag.ms % 1000 === 0
        ? `${rule.lag.ms / 1000}s`
        : `${rule.lag.ms}ms`;
  }
}

// Which rules' due fields the realm refreshes without being asked, as the
// refresher's drain picks them. A rule that refreshes at once or with a
// period does. One that refreshes with its reader does when some rule that
// reads it does, since a drain that runs a reader runs the downstream rules it
// reads. One that waits for a read does not, and neither does a downstream
// rule whose every reader waits for a read (or that nothing reads).
//
// `firstOnly` are the rules whose fields are filled once without being asked,
// when their watch is first made and has never been computed: the rules that
// wait for a read, and the downstream rules beneath them that are not
// refreshed by themselves anyway.
export interface SelfRefreshing {
  always: Set<string>;
  firstOnly: Set<string>;
}

export function selfRefreshing(
  rules: Iterable<DerivedFieldRule>,
): SelfRefreshing {
  let all = [...rules];
  let byId = new Map(all.map((rule) => [rule.id, rule]));
  let always = new Set(
    all
      .filter((rule) => rule.lag.kind === 'zero' || rule.lag.kind === 'period')
      .map((rule) => rule.id),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (let reader of all) {
      if (!always.has(reader.id)) {
        continue;
      }
      for (let id of reader.reads) {
        if (byId.get(id)?.lag.kind === 'downstream' && !always.has(id)) {
          always.add(id);
          grew = true;
        }
      }
    }
  }
  let firstOnly = new Set(
    all.filter((rule) => rule.lag.kind === 'read').map((rule) => rule.id),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (let id of [...firstOnly]) {
      for (let lower of byId.get(id)?.reads ?? []) {
        if (
          byId.get(lower)?.lag.kind === 'downstream' &&
          !always.has(lower) &&
          !firstOnly.has(lower)
        ) {
          firstOnly.add(lower);
          grew = true;
        }
      }
    }
  }
  return { always, firstOnly };
}

// Whether a due field of this rule is one the realm will refresh by itself.
// A rule it does not know (one retired since) is taken to be, as before rules
// told the two apart.
export function refreshedByItself(
  refreshing: SelfRefreshing,
  ruleId: string,
  computed: boolean,
  known = true,
): boolean {
  return (
    !known ||
    refreshing.always.has(ruleId) ||
    (!computed && refreshing.firstOnly.has(ruleId))
  );
}

// The state of each field the card has a watch for, by field name. Undefined
// when it has none under the rules as they are now.
export function fieldStates(
  rules: Iterable<DerivedFieldRule>,
  kept: FieldStatus[],
): DerivedFieldStates | undefined {
  if (kept.length === 0) {
    return undefined;
  }
  let all = [...rules];
  let byId = new Map(all.map((rule) => [rule.id, rule]));
  let refreshing = selfRefreshing(all);
  let states: DerivedFieldStates = {};
  for (let status of kept) {
    let rule = byId.get(status.ruleId);
    if (!rule || rule.field !== status.field) {
      continue;
    }
    let message = (status.lastError as { message?: unknown } | null)?.message;
    // A value computed under another version of the rule, or of the engine,
    // is due whether or not a reconcile has marked it yet: right after a
    // deploy the first reads can come before it does.
    let otherVersion =
      status.fingerprint !== undefined &&
      status.fingerprint !== rule.fingerprint;
    let due =
      (status.pendingSince !== null || otherVersion) && !status.overridden;
    let owed = due && refreshedByItself(refreshing, rule.id, status.computed);
    let behind = !status.overridden && (status.behind || (due && !owed));
    states[status.field] = {
      pending: owed,
      lag: lagOf(rule),
      ...(behind ? { behind: true as const } : {}),
      ...(status.lastError ? { error: String(message ?? 'failed') } : {}),
      ...(status.overridden ? { overridden: true as const } : {}),
      ...(status.computed ? {} : { neverComputed: true as const }),
    };
  }
  return Object.keys(states).length > 0 ? states : undefined;
}

// A short name for one set of states, to tell two of them apart.
export function stateTag(states: DerivedFieldStates): string {
  let text = JSON.stringify(
    Object.keys(states)
      .sort()
      .map((field) => [field, states[field]]),
  );
  let hash = 0x811c9dc5;
  for (let n = 0; n < text.length; n++) {
    hash ^= text.charCodeAt(n);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

const marker = '-annotations.';

function tagged(etag: string, tag: string): string {
  return etag.endsWith('"') ? `${etag.slice(0, -1)}${marker}${tag}"` : etag;
}

// The validators of a conditional request that were given out under this
// set of states, as the read beneath spells them. One given out under
// another set names a document that differs, so it is dropped.
function untagged(ifNoneMatch: string, tag: string): string | undefined {
  let suffix = `${marker}${tag}"`;
  let kept = ifNoneMatch
    .split(',')
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate === '*' || candidate.endsWith(suffix))
    .map((candidate) =>
      candidate === '*' ? candidate : `${candidate.slice(0, -suffix.length)}"`,
    );
  return kept.length > 0 ? kept.join(', ') : undefined;
}

// A card resource with its field states in its `meta.annotations`, for a
// field the resource carries. One it does not carry (a sparse fieldset, a
// field a policy withholds) gets no state. The resource is not changed.
export function withFieldStates<Resource extends { meta?: any }>(
  resource: Resource & { attributes?: Record<string, unknown> },
  states: DerivedFieldStates,
): Resource {
  let shown = Object.entries(states).filter(
    ([field]) => resource.attributes && field in resource.attributes,
  );
  if (shown.length === 0) {
    return resource;
  }
  let carried = resource.meta?.annotations;
  return {
    ...resource,
    meta: {
      ...resource.meta,
      annotations: {
        ...carried,
        fields: {
          ...carried?.fields,
          ...Object.fromEntries(
            shown.map(([field, derived]) => [
              field,
              { ...carried?.fields?.[field], derived },
            ]),
          ),
        },
      },
    },
  };
}

// Runs a card read and puts the card's field states into the document it
// answers with. Anything but the card document (a redirect, an error, a 304)
// keeps its body.
// The tag a card's field states add to its validator, with the annotations of
// the card itself that one response carries.
function stateTagOf(
  states: DerivedFieldStates,
  card?: Record<string, unknown>,
): string {
  return card
    ? `${stateTag(states)}-${stateTag(card as unknown as DerivedFieldStates)}`
    : stateTag(states);
}

// The request the read underneath `readWithFieldStates` is asked: its
// `If-None-Match` names the validator the index gave, without the states'
// tag, and is dropped where it was given for other states. A read that
// compares the validator before it runs is handed this request.
export function withoutStateTag(
  states: DerivedFieldStates,
  request: Request,
  card?: Record<string, unknown>,
): Request {
  let ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch === null) {
    return request;
  }
  let headers = new Headers(request.headers);
  let own = untagged(ifNoneMatch, stateTagOf(states, card));
  if (own) {
    headers.set('if-none-match', own);
  } else {
    headers.delete('if-none-match');
  }
  return new Request(request, { headers });
}

export async function readWithFieldStates(
  states: DerivedFieldStates,
  request: Request,
  read: (request: Request) => Promise<Response>,
  // Annotations of the card itself that this one response carries, such as
  // what a fresh read did.
  card?: Record<string, unknown>,
): Promise<Response> {
  let tag = stateTagOf(states, card);
  let response = await read(withoutStateTag(states, request, card));
  let etag = response.headers.get('etag');
  if (response.status === 304) {
    if (etag) {
      response.headers.set('etag', tagged(etag, tag));
    }
    return response;
  }
  if (response.status !== 200) {
    return response;
  }
  let text = await response.text();
  let body = text;
  try {
    let doc = JSON.parse(text);
    let data = doc?.data;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      let carried = data.meta?.annotations;
      data.meta = {
        ...data.meta,
        annotations: {
          ...carried,
          ...(card ? { card: { ...carried?.card, ...card } } : {}),
          fields: {
            ...carried?.fields,
            ...Object.fromEntries(
              Object.entries(states).map(([field, derived]) => [
                field,
                { ...carried?.fields?.[field], derived },
              ]),
            ),
          },
        },
      };
      body = JSON.stringify(doc, null, 2);
    }
  } catch {
    // Not a card document: answered as it was.
  }
  let headers = new Headers(response.headers);
  headers.delete('content-length');
  if (etag && body !== text) {
    headers.set('etag', tagged(etag, tag));
  }
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

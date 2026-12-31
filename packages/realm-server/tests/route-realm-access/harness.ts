// The harness of the route ↔ `RealmAccess` table (`table-test.ts`): runs one
// cell of the table on both transports and compares what `executeProcedure`
// answered each, before either encodes it.
//
// A route served from a procedure and the connector's `RealmAccess` call that
// shares it both run the procedure through `executeProcedure` (ADR 055 §1.5),
// which answers an `Executed` value: the result beside the clearance it ran
// under, or the refusal. The HTTP response can't be read back into that
// value, since different causes give one response on purpose, so the harness
// reads each side's value from the procedure call sink, which is handed what
// each call answered, at the moment it answered.
//
// A search answers a plan, and its rows are computed after
// `executeProcedure` answers, by the encoder or from a cache. So the harness
// computes each side's plan once more after the call, and compares the
// document it computes beside the plan.

import {
  setProcedureCallSink,
  type ProcedureCallEvent,
  type ProcedureCallOutcome,
} from '@cardstack/runtime-common/realm-procedures/call-telemetry';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';

// One side of a cell: each procedure call it made, by its procedure's name,
// with what it answered as `normalize` read it then, or what it threw, by
// its class and the status it carries.
export type Side = {
  procedure: string;
  executed?: unknown;
  computed?: unknown;
  threw?: { name: string; status?: unknown };
  refusal?: string;
}[];

// The procedure calls `run` makes that run one of `procedures`, in order.
export async function sideDuring(
  procedures: readonly string[],
  normalize: (value: unknown) => unknown,
  run: () => Promise<unknown>,
): Promise<Side> {
  let side: Side = [];
  let computes = new Map<Side[number], () => Promise<string>>();
  setProcedureCallSink(
    (event: ProcedureCallEvent, outcome: ProcedureCallOutcome) => {
      if (!procedures.includes(event.procedure)) {
        return;
      }
      if ('threw' in outcome) {
        side.push({
          procedure: event.procedure,
          threw: thrownAs(outcome.threw),
          ...(event.refusal ? { refusal: event.refusal } : {}),
        });
        return;
      }
      side.push({
        procedure: event.procedure,
        executed: normalize(outcome.answered),
      });
      let compute = (
        outcome.answered as { result?: { compute?: unknown } } | undefined
      )?.result?.compute;
      if (typeof compute === 'function') {
        computes.set(side[side.length - 1], compute as () => Promise<string>);
      }
    },
  );
  try {
    await run();
  } finally {
    setProcedureCallSink(undefined);
  }
  for (let [call, compute] of computes) {
    call.computed = normalize(JSON.parse(await compute()));
  }
  return side;
}

function thrownAs(error: unknown): { name: string; status?: unknown } {
  let status = (error as { status?: unknown } | undefined)?.status;
  return {
    name:
      error instanceof Error ? error.constructor.name : String(typeof error),
    ...(status !== undefined ? { status } : {}),
  };
}

// The part of the table's assert a comparison uses, so a test of the harness
// can hand it a recorder.
export type CellAssert = Pick<Assert, 'deepEqual'>;

// Compares one cell: what the route's procedures answered against what the
// connector's did. A side that ran none of the cell's procedures is a
// mismatch, not a pass: a cell whose route stopped reaching the procedure
// would otherwise compare two empty lists.
export function compareCell(
  assert: CellAssert,
  cell: string,
  route: Side,
  connector: Side,
): void {
  if (route.length === 0 || connector.length === 0) {
    assert.deepEqual(
      { route: route.length, connector: connector.length },
      { route: 'at least one call', connector: 'at least one call' },
      `${cell}: each side runs the procedure`,
    );
    return;
  }
  assert.deepEqual(route, connector, cell);
}

// What differs between the two sides by design, taken out of a value before
// it is compared:
//
// - the clearance's `transport`, which is how the call came in;
// - an OAuth requester's resource, which is the Boxel API's for a token
//   presented to a route and `/mcp`'s for the connector (`resourceScopes`,
//   `resource`, `connector`), and the grant the provider's lookup found,
//   which `/mcp`'s builder records and a realm's Identify doesn't;
// - what a card read's response cache adds: a route's read offers the cache
//   (`shortcut` in the procedure's input) and `/mcp`'s never does, so only
//   the route's result says how the cache answered (`cacheOutcome`) and
//   names the cache key it was assembled under (`keyEtag`). A read offered
//   the cache peeks the card's index row first, and answers a card it finds
//   no row for as `missing`; a read not offered it assembles the card, and
//   answers the same card as an assembly of what is missing. Both are the
//   same answer, read here as the assembly;
// - which check refuses an OAuth caller whose scopes fall short: over HTTP
//   Clear checks the route map before the ceiling, and `/mcp` meets only
//   the ceiling (`Realm#admitOAuthCaller`), so one refusal is
//   `insufficient-scope` and the other `ceiling-exceeded`, each worded by
//   its check. Both are read as one scope refusal, by the scopes it names to
//   sign in again for;
// - when something happened, which differs because the two sides run one
//   after the other: when a search started, when a file was written, and
//   which index generation a write landed in, and whether its index pass
//   landed within the write's wait (`indexPending`);
// - a body the work answers as a stream, which the side's own encoder reads,
//   so the harness never does;
// - `replace`, the strings each side named differently on purpose: the
//   directory each side writes under, which keeps one side's writes out of
//   the other's way.
const DROPPED_KEYS = new Set([
  'cacheOutcome',
  'keyEtag',
  'startedAt',
  'lastModified',
  'lastModifiedMs',
  'created',
  'generation',
  'indexPending',
]);

export function normalizer(replace: [string, string][] = []) {
  // The objects above the one being read, so a value reached twice is read
  // twice and only a cycle is cut.
  let above = new Set<object>();
  // How many cards' `attributes` the value being read sits in: a card's own
  // fields are compared whole, even one named as a dropped key.
  let inAttributes = 0;
  let normalize = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') {
      let out = value;
      for (let [from, to] of replace) {
        out = out.split(from).join(to);
      }
      return out;
    }
    if (typeof value === 'function') {
      return '<function>';
    }
    if (typeof value !== 'object' || value === null) {
      return value;
    }
    if (above.has(value)) {
      return '<cycle>';
    }
    if (isStream(value)) {
      return '<stream>';
    }
    above.add(value);
    try {
      return normalizeObject(value, key);
    } finally {
      above.delete(value);
    }
  };
  let normalizeObject = (value: object, key?: string): unknown => {
    if (value instanceof Uint8Array) {
      return `<${value.byteLength} bytes>`;
    }
    if (value instanceof Date) {
      return '<date>';
    }
    if (value instanceof URL) {
      return normalize(value.href);
    }
    if (value instanceof Map) {
      return {
        '<map>': [...value.entries()].map(([k, v]) => [
          normalize(k),
          normalize(v),
        ]),
      };
    }
    if (value instanceof Set) {
      return { '<set>': [...value].map((v) => normalize(v)) };
    }
    if (Array.isArray(value)) {
      return value.map((v) => normalize(v));
    }
    if (key === 'requester' || key === 'presented') {
      return normalize(requesterOf(value as Requester));
    }
    let record = Object.fromEntries(
      Object.entries(value).filter(
        ([k, v]) =>
          inAttributes > 0 ||
          (!(k === 'transport' && (v === 'http' || v === 'mcp')) &&
            !DROPPED_KEYS.has(k)),
      ),
    );
    if (
      record.kind === 'missing' &&
      'missing' in record &&
      Object.keys(record).length === 2
    ) {
      return normalize({ kind: 'assembled', assembly: record.missing });
    }
    if (record.refusal === true && isScopeRefusal(record.reason)) {
      let { message: _message, reason, ...refusal } = record;
      return normalize({
        ...refusal,
        reason: {
          code: '<scope>',
          scope: (reason as { scope: unknown }).scope,
        },
      });
    }
    let out: Record<string, unknown> = {};
    for (let [k, v] of Object.entries(record)) {
      if (k === 'attributes') {
        inAttributes++;
      }
      try {
        out[k] = normalize(v, k);
      } finally {
        if (k === 'attributes') {
          inAttributes--;
        }
      }
    }
    return out;
  };
  return (value: unknown) => normalize(value);
}

function isScopeRefusal(reason: unknown): boolean {
  let code = (reason as { code?: unknown } | undefined)?.code;
  return code === 'insufficient-scope' || code === 'ceiling-exceeded';
}

function isStream(value: object): boolean {
  return (
    (typeof ReadableStream !== 'undefined' &&
      value instanceof ReadableStream) ||
    (typeof (value as { pipe?: unknown }).pipe === 'function' &&
      typeof (value as { on?: unknown }).on === 'function')
  );
}

function requesterOf(requester: Requester): unknown {
  if (requester.kind !== 'user' || !requester.oauth) {
    return requester;
  }
  let {
    resourceScopes: _resourceScopes,
    resource: _resource,
    connector: _connector,
    grant: _grant,
    ...oauth
  } = requester.oauth;
  return { ...requester, oauth };
}

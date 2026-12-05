import QUnit from 'qunit';
const { module, test } = QUnit;
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { basename, join } from 'path';
import {
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  insertPermissions,
  rri,
  type Definition,
  type Query,
} from '@cardstack/runtime-common';
import {
  get,
  matchesFilter,
  pageOf,
  same,
  type Doc,
  type TransformRunner,
} from '@cardstack/runtime-common/invalidation/kernel';
import type { DerivedFieldRule } from '@cardstack/runtime-common/invalidation/rules';
import { unionQuery } from '@cardstack/runtime-common/invalidation/union-search';
import {
  changedKeys,
  type ChangeFact,
} from '@cardstack/runtime-common/invalidation/match';
import { IndexQueryEngine } from '@cardstack/runtime-common/index-query-engine';
import { parseSearchEntryQueryFromPayload } from '@cardstack/runtime-common/search-entry';
import { setPauseHook } from '@cardstack/runtime-common/invalidation/jitter';
import { param } from '@cardstack/runtime-common/expression';
import {
  markKeys,
  runOn,
  storeValues,
  type FilledValue,
} from '@cardstack/runtime-common/invalidation/watches';
import type { IncrementalIndexEventContent } from '@cardstack/base/matrix-event';
import { createJWT } from './helpers/index.ts';
import {
  bounded,
  field,
  open,
  replica,
  route,
  row,
  save,
  setupStack,
  shut,
  withheld,
  type Stack,
  type World,
  withDerived,
  type DerivedDeclarations,
  bxl,
} from './helpers/derived-fields-stack.ts';

// Refresh: a save finds the owners whose rules read the saved card, re-runs
// each owner's query and stores the values that moved. The realm, worker,
// index writer and search are the real ones; the prerenderer is the stand-in
// the other derived-field modules use, and transforms are a small JavaScript
// registry, as in the demo apps.

const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);
const boolean = () =>
  field('@cardstack/base/boolean', { serializerName: 'boolean' } as any);

// `lists` adds a card that holds a list of compounds and owners keyed by a
// value inside the list's items: a match's lines, and a scorer for each
// player the lines name.
function world(realmURL: string, lists = false): World {
  let cards = `${realmURL}cards`;
  let compound = (many: boolean) =>
    field(cards, {
      isPrimitive: false,
      type: many ? 'containsMany' : 'contains',
      fieldOrCard: { module: rri(cards), name: 'Compound' },
    });
  let define = (
    name: string,
    fields: Record<string, ReturnType<typeof field>>,
    derived?: DerivedDeclarations,
  ): Definition => {
    let names = Object.keys(fields);
    return withDerived(
      {
        type: 'card-def',
        codeRef: { module: rri(cards), name },
        displayName: name,
        fields: Object.fromEntries(names.map((n, i) => [n, `f${i}`])),
        fieldDefs: Object.fromEntries(
          names.map((n, i) => [`f${i}`, fields[n]]),
        ),
      },
      derived,
    );
  };
  let ofTeam = { eq: { team: '$this.key' } };
  let ofLeague = { eq: { league: '$this.key' } };
  let inLines = { eq: { 'lines.player': '$this.key' } };
  let listTypes: Record<string, Definition> = {
    Line: {
      ...define('Line', { player: string(), team: string(), score: number() }),
      type: 'field-def',
    },
    Match: define('Match', {
      season: string(),
      round: number(),
      lines: field(cards, {
        isPrimitive: false,
        type: 'containsMany',
        fieldOrCard: { module: rri(cards), name: 'Line' },
      }),
    }),
    Scorer: define(
      'Scorer',
      {
        key: string(),
        season: string(),
        appearances: number(),
        scored: number(),
        rounds: number(),
      },
      {
        // A count keyed by a value inside the list's items.
        appearances: { query: { type: 'Match', filter: inLines }, lag: 0 },
        // A transform over the owner's own items, keyed by the item value
        // and by a field of the card.
        scored: {
          query: {
            type: 'Match',
            filter: { every: [inLines, { eq: { season: '$this.season' } }] },
            select: ['lines'],
          },
          transform: bxl`mine:score`,
          lag: 0,
        },
        // Keyed inside the list, reading a field outside it.
        rounds: {
          query: { type: 'Match', filter: inLines, select: ['round'] },
          transform: bxl`sum:round`,
          lag: 0,
        },
      },
    ),
  };
  let byName = {
    ...(lists ? listTypes : {}),
    // What a field holding rows or an object is declared as. A card read
    // looks it up.
    Compound: {
      type: 'field-def',
      codeRef: { module: rri(cards), name: 'Compound' },
      displayName: 'Compound',
      fields: {},
      fieldDefs: {},
    } as Definition,
    Player: define('Player', {
      name: string(),
      team: string(),
      points: number(),
      active: boolean(),
    }),
    Team: define(
      'Team',
      {
        key: string(),
        league: string(),
        players: number(),
        activePoints: number(),
        total: number(),
        quiet: number(),
        top: compound(true),
        summary: compound(false),
      },
      {
        // A keyed count.
        players: { query: { type: 'Player', filter: ofTeam }, lag: 0 },
        // A transform sum, behind a filter that tests more than the key.
        activePoints: {
          query: {
            type: 'Player',
            filter: { every: [ofTeam, { eq: { active: true } }] },
            select: ['points'],
          },
          transform: bxl`sum:points`,
          lag: 0,
        },
        // Refreshed for its readers: a league's standings, at once.
        total: {
          query: { type: 'Player', filter: ofTeam, select: ['points'] },
          transform: bxl`sum:points`,
          lag: 'downstream',
        },
        // Refreshed for its one reader, which waits for a read.
        quiet: {
          query: {
            type: 'Player',
            filter: { every: [ofTeam, { eq: { active: true } }] },
          },
          lag: 'downstream',
        },
        // A top-three board, as rows.
        top: {
          query: {
            type: 'Player',
            filter: ofTeam,
            select: ['name', 'points'],
            sort: { by: 'points', direction: 'desc' },
            limit: 3,
          },
          transform: bxl`rows`,
          lag: 0,
        },
        // One object.
        summary: {
          query: { type: 'Player', filter: ofTeam, select: ['points'] },
          transform: bxl`summary`,
          lag: 0,
        },
      },
    ),
    League: define(
      'League',
      {
        key: string(),
        standings: compound(true),
        population: number(),
        lazy: number(),
        checked: number(),
      },
      {
        standings: {
          query: {
            type: 'Team',
            filter: ofLeague,
            select: ['key', 'total'],
            sort: { by: 'total', direction: 'desc' },
          },
          transform: bxl`rows`,
          lag: 0,
        },
        // No equality with the owner: every league holds the same number.
        population: {
          query: { type: 'Player', filter: { eq: { active: true } } },
          lag: '1500ms',
        },
        lazy: {
          query: { type: 'Team', filter: ofLeague, select: ['quiet'] },
          transform: bxl`sum:quiet`,
          lag: 'read',
        },
        checked: {
          query: { type: 'Team', filter: ofLeague, select: ['key'] },
          transform: bxl`boom`,
          lag: 0,
        },
      },
    ),
  };
  let card = (name: string, attributes: Record<string, unknown>) => ({
    data: {
      type: 'card' as const,
      attributes,
      meta: { adoptsFrom: { module: rri('../cards'), name } },
    },
  });
  let teams = ['a', 'b', 'c', 'd'];
  // Team a holds 10, 20, 30 and three low scores, so its top three is known.
  let points = (n: number) => (n <= 6 ? [10, 20, 30, 1, 2, 3][n - 1] : n);
  // Six matches of three lines each over five players, the last match in
  // another season, and a scorer for each player and one for nobody.
  let listFiles = {
    ...Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => i + 1).map((n) => [
        `Match/${n}.json`,
        card('Match', {
          season: n === 6 ? '2032' : '2031',
          round: n,
          lines: [0, 1, 2].map((k) => line(((n + k) % 5) + 1, n * 10 + k)),
        }),
      ]),
    ),
    ...Object.fromEntries(
      [1, 2, 3, 4, 5, 6].map((n) => [
        `Scorer/${n}.json`,
        card('Scorer', { key: `p${n}`, season: '2031' }),
      ]),
    ),
  };
  return {
    byName,
    fileSystem: {
      ...(lists ? listFiles : {}),
      'League/east.json': card('League', { key: 'east' }),
      'League/west.json': card('League', { key: 'west' }),
      ...Object.fromEntries(
        teams.map((key, n) => [
          `Team/${key}.json`,
          card('Team', { key, league: n < 2 ? 'east' : 'west' }),
        ]),
      ),
      ...Object.fromEntries(
        Array.from({ length: 24 }, (_, i) => i + 1).map((n) => [
          `Player/${n}.json`,
          card('Player', {
            name: `Player ${n}`,
            team: teams[Math.floor((n - 1) / 6)],
            points: points(n),
            active: n % 6 !== 0,
          }),
        ]),
      ),
    },
  };
}

// One line of a match.
function line(player: number, score: number) {
  return { player: `p${player}`, team: player % 2 ? 'odd' : 'even', score };
}

// The transforms the rules above name. `explode` makes `boom` throw.
function transforms(state: { explode: boolean }): TransformRunner {
  return (source, rows, owner) => {
    if (source.startsWith('mine:')) {
      // Of every row's lines, the owner's own.
      let name = source.slice(5);
      return rows
        .flatMap((row) => (row.lines ?? []) as Doc[])
        .filter((item) => item.player === owner.key)
        .reduce((sum, item) => sum + (Number(item[name]) || 0), 0);
    }
    if (source.startsWith('sum:')) {
      let name = source.slice(4);
      return rows.reduce((sum, row) => sum + (Number(row[name]) || 0), 0);
    }
    if (source === 'rows') {
      return rows.map(({ url: _url, ...rest }) => rest);
    }
    if (source === 'summary') {
      let all = rows.map((row) => Number(row.points) || 0);
      return { count: all.length, best: all.length ? Math.max(...all) : null };
    }
    if (source === 'boom') {
      if (state.explode) {
        throw new Error('boom');
      }
      return rows.length;
    }
    throw new Error(`no transform named ${source}`);
  };
}

interface Watch {
  owner_url: string;
  field: string;
  rule_id: string;
  value: unknown;
  pending: boolean;
  last_error: { message: string } | null;
  threshold: { score: unknown; members: number } | null;
  fingerprint: string;
}

async function watches(stack: Stack): Promise<Watch[]> {
  return (await stack.dbAdapter.execute(
    `SELECT owner_url, field, rule_id, value, fingerprint, last_error,
            threshold, pending_since IS NOT NULL AS pending
       FROM invalidation_watches WHERE realm_url = $1 ORDER BY owner_url, field`,
    { bind: [stack.realmURL] },
  )) as unknown as Watch[];
}

async function watch(stack: Stack, id: string, name: string): Promise<Watch> {
  let found = (await watches(stack)).find(
    (w) => w.owner_url === `${stack.realmURL}${id}.json` && w.field === name,
  );
  if (!found) {
    throw new Error(`no watch for ${id}.${name}`);
  }
  return found;
}

interface Indexed {
  url: string;
  types: string[];
  doc: Doc;
}

async function indexed(stack: Stack): Promise<Indexed[]> {
  return (await stack.dbAdapter.execute(
    `SELECT url, types, search_doc AS doc FROM boxel_index
      WHERE realm_url = $1 AND type = 'instance'
        AND is_deleted IS NOT TRUE AND has_error IS NOT TRUE
      ORDER BY url COLLATE "POSIX"`,
    { bind: [stack.realmURL] },
  )) as unknown as Indexed[];
}

async function rulesOf(stack: Stack): Promise<Map<string, DerivedFieldRule>> {
  return (await stack.realm.derivedFieldRules())!.rules;
}

// What a rule gives for one owner, worked out from scratch over the index
// rows with the kernel's own filter, order and page.
function recompute(
  rule: DerivedFieldRule,
  owner: Doc,
  rows: Indexed[],
  runner: TransformRunner,
): unknown {
  if (rule.ownerPaths.some((path) => get(owner, path) == null)) {
    return null;
  }
  let today = Math.floor(Date.now() / 86_400_000);
  let matching = rows
    .filter(
      (row) =>
        row.types.includes(rule.queriedType!) &&
        matchesFilter(rule.filter, row.doc, owner, today),
    )
    .map((row) => ({ ...row.doc, url: row.url }));
  let page = pageOf(matching, rule.sort, rule.limit);
  if (rule.transform === undefined) {
    return page.length;
  }
  let picked = page.map((row) =>
    Object.fromEntries([
      ['url', row.url],
      ...rule.select.map((path) => [path, get(row, path) ?? null]),
    ]),
  );
  return (
    runner(rule.transform, picked, owner, {
      today: () => today,
      link: () => undefined,
    }) ?? null
  );
}

// Compares every watch that is not due with a from-scratch recompute. A
// watch whose last refresh failed keeps the value it had, so it is listed
// and not compared.
async function compare(
  stack: Stack,
  runner: TransformRunner,
): Promise<{
  compared: number;
  pending: Watch[];
  failed: Watch[];
  wrong: string[];
}> {
  let rules = await rulesOf(stack);
  let rows = await indexed(stack);
  let byUrl = new Map(rows.map((row) => [row.url, row]));
  let all = await watches(stack);
  let wrong: string[] = [];
  let compared = 0;
  for (let w of all.filter((w) => !w.pending && !w.last_error)) {
    let owner = byUrl.get(w.owner_url);
    let rule = rules.get(w.rule_id);
    if (!owner || !rule) {
      wrong.push(`${w.owner_url} ${w.field}: no owner row or no rule`);
      continue;
    }
    compared++;
    let expected = recompute(rule, owner.doc, rows, runner);
    if (!same(w.value, expected)) {
      wrong.push(
        `${w.owner_url} ${w.field}: kept ${JSON.stringify(w.value)}, from scratch ${JSON.stringify(expected)}`,
      );
    } else if (!same(owner.doc[w.field] ?? null, expected)) {
      wrong.push(
        `${w.owner_url} ${w.field}: the index row holds ${JSON.stringify(owner.doc[w.field])}, from scratch ${JSON.stringify(expected)}`,
      );
    }
  }
  return {
    compared,
    pending: all.filter((w) => w.pending),
    failed: all.filter((w) => w.last_error),
    wrong,
  };
}

async function expected(
  stack: Stack,
  runner: TransformRunner,
  id: string,
  name: string,
): Promise<unknown> {
  let rules = await rulesOf(stack);
  let rows = await indexed(stack);
  let owner = rows.find((row) => row.url === `${stack.realmURL}${id}.json`)!;
  let rule = [...rules.values()].find(
    (r) => r.field === name && owner.types.includes(r.ownerType),
  )!;
  return recompute(rule, owner.doc, rows, runner);
}

async function atomic(
  stack: Stack,
  operations: { op: 'add' | 'update'; href: string; data: unknown }[],
  opts: { merge?: boolean; headers?: Record<string, string> } = {},
): Promise<void> {
  await atomicAnswer(stack, operations, opts);
}

// The batch's answer, its body read.
async function atomicAnswer(
  stack: Stack,
  operations: { op: 'add' | 'update'; href: string; data: unknown }[],
  // `merge` asks for each update to be merged into the stored card;
  // `headers` are added to the request's.
  opts: { merge?: boolean; headers?: Record<string, string> } = {},
): Promise<Response> {
  let response = await bounded(
    stack.realm.handle(
      new Request(
        `${stack.realmURL}_atomic${opts.merge ? '?update=merge' : ''}`,
        {
          method: 'POST',
          headers: {
            Accept: SupportedMimeType.JSONAPI,
            'Content-Type': SupportedMimeType.JSONAPI,
            [SKIP_INDEX_WAIT_HEADER]: 'true',
            ...opts.headers,
          },
          body: JSON.stringify({ 'atomic:operations': operations }),
        },
      ),
    ),
    'the batch to answer',
  );
  if (!response || response.status >= 300) {
    throw new Error(
      `the batch answered ${response?.status}: ${(response ? await response.text() : '').slice(0, 2000)}`,
    );
  }
  await response.text();
  return response;
}

function playerDoc(attributes: Record<string, unknown>) {
  return {
    type: 'card',
    attributes,
    meta: { adoptsFrom: { module: rri('../cards'), name: 'Player' } },
  };
}

async function remove(stack: Stack, id: string): Promise<void> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}${id}`, {
        method: 'DELETE',
        headers: { Accept: SupportedMimeType.CardJson },
      }),
    ),
    `the DELETE of ${id} to answer`,
  );
  if (!response || response.status !== 204) {
    throw new Error(`DELETE of ${id} answered ${response?.status}`);
  }
}

// A GET of a card as a browser makes it.
async function read(
  stack: Stack,
  id: string,
  headers: Record<string, string> = {},
): Promise<{
  response: Response;
  attributes: Record<string, any>;
  // The `derived` annotation of each field the document carries one for.
  derived: Record<
    string,
    { pending: boolean; lag: string; behind?: boolean; error?: string }
  >;
}> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}${id}`, {
        headers: { Accept: SupportedMimeType.CardJson, ...headers },
      }),
    ),
    `the GET of ${id} to answer`,
  );
  if (!response || response.status !== 200) {
    throw new Error(`GET of ${id} answered ${response?.status}`);
  }
  let { data } = await response.json();
  let fields = (data.meta?.annotations?.fields ?? {}) as Record<string, any>;
  return {
    response,
    attributes: data.attributes,
    derived: Object.fromEntries(
      Object.entries(fields).flatMap(([field, kinds]) =>
        kinds.derived ? [[field, kinds.derived]] : [],
      ),
    ),
  };
}

async function statusOf(stack: Stack, search = ''): Promise<Response> {
  return (await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}_derived-field-status${search}`, {
        headers: { Accept: SupportedMimeType.JSONAPI },
      }),
    ),
    'the status to answer',
  ))!;
}

// The events that tell subscribers which cards to reload.
function reloads(stack: Stack): IncrementalIndexEventContent[] {
  return stack.events.filter(
    (event): event is IncrementalIndexEventContent =>
      event.eventName === 'index' &&
      event.indexType === 'incremental' &&
      !('realmWide' in event),
  );
}

// A PATCH that names its request, as a tab's auto-save does.
async function saveAs(
  stack: Stack,
  requestId: string,
  id: string,
  attributes: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<void> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}${id}`, {
        method: 'PATCH',
        headers: {
          Accept: SupportedMimeType.CardJson,
          'Content-Type': SupportedMimeType.CardJson,
          'X-Boxel-Client-Request-Id': requestId,
          [SKIP_INDEX_WAIT_HEADER]: 'true',
          ...headers,
        },
        body: JSON.stringify({ data: playerDoc(attributes) }),
      }),
    ),
    `the PATCH of ${id} to answer`,
  );
  if (!response || response.status !== 200) {
    throw new Error(`PATCH of ${id} answered ${response?.status}`);
  }
  await response.text();
}

// A signed-in user's session, so their reads are held to their own writes'
// index passes. A request with no credentials is never held.
function signedIn(stack: Stack): Record<string, string> {
  return {
    Authorization: `Bearer ${createJWT(stack.realm, '@writer:localhost', ['read', 'write'])}`,
  };
}

// Whether `work` is still running after `ms`.
async function stillRunningAfter(
  work: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout>;
  let waited = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), ms);
  });
  try {
    return await Promise.race([work.then(() => false), waited]);
  } finally {
    clearTimeout(timer!);
  }
}

async function settle(stack: Stack): Promise<void> {
  await bounded(stack.realm.derivedFieldsSettled(), 'derived fields to settle');
}

async function until(
  what: string,
  check: () => Promise<boolean>,
  ms = 10_000,
): Promise<void> {
  let end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function median(values: number[]): number {
  let sorted = [...values].sort((a, b) => a - b);
  let mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

module(basename(import.meta.filename), function () {
  module('with derived fields on', function (hooks) {
    let state = { explode: false };
    let runner = transforms(state);
    let stack = setupStack(hooks, 'http://127.0.0.1:4461/refresh/', true, {
      ...world('http://127.0.0.1:4461/refresh/'),
      transforms: runner,
    });
    // Each refresh search, as `<rule field> <owner id>`.
    let queries: string[] = [];
    let ran = (name: string, id?: string) =>
      queries.filter(
        (q) => q === `${name} ${id}` || (!id && q.startsWith(name)),
      ).length;
    let player = (
      id: number,
      attributes: Record<string, unknown>,
      opts: { waitForIndex?: boolean } = {},
    ) =>
      save(stack, `Player/${id}`, { attributes }, { ...opts, type: 'Player' });
    let value = (id: string, name: string) =>
      watch(stack, id, name).then((w) => w.value);
    let right = async (assert: Assert, id: string, name: string) =>
      assert.deepEqual(
        await value(id, name),
        await expected(stack, runner, id, name),
        `${id}.${name} equals a from-scratch recompute`,
      );

    hooks.before(async function () {
      let derivedFields = stack.realm.derivedFields;
      derivedFields.transforms = runner;
      derivedFields.refresher!.onQuery = (ruleId, ownerUrl) =>
        queries.push(
          `${ruleId.split('.').pop()} ${ownerUrl
            .slice(stack.realmURL.length)
            .replace(/\.json$/, '')}`,
        );
      await bounded(derivedFields.reconcile(), 'the first reconcile');
    });
    hooks.beforeEach(function () {
      queries.length = 0;
    });

    test('every indexed owner has a watch for each rule, and the fields that refresh at once and the ones that wait for a read are filled', async function (assert) {
      let all = await watches(stack);
      assert.strictEqual(
        all.length,
        4 * 6 + 2 * 4,
        'a watch per owner and rule',
      );
      assert.strictEqual(await value('Team/a', 'players'), 6);
      assert.strictEqual(await value('Team/a', 'activePoints'), 63);
      assert.strictEqual(
        await value('Team/a', 'total'),
        66,
        'pulled for standings',
      );
      assert.deepEqual(await value('Team/a', 'summary'), {
        count: 6,
        best: 30,
      });
      assert.deepEqual(await value('Team/a', 'top'), [
        { name: 'Player 3', points: 30 },
        { name: 'Player 2', points: 20 },
        { name: 'Player 1', points: 10 },
      ]);
      assert.deepEqual((await watch(stack, 'Team/a', 'top')).threshold, {
        score: 10,
        members: 3,
      });
      assert.deepEqual(await value('League/east', 'standings'), [
        { key: 'a', total: 66 },
        { key: 'b', total: 57 },
      ]);
      // A field that waits for a read is filled once when its watch is made,
      // with the downstream field it reads, so a plain read is not empty.
      let lazy = await watch(stack, 'League/east', 'lazy');
      assert.false(lazy.pending, 'filled without being asked');
      assert.strictEqual(lazy.value, 10, 'the active players of teams a and b');
      assert.strictEqual(await value('Team/a', 'quiet'), 5);
      assert.false((await watch(stack, 'Team/a', 'quiet')).pending);
      assert.strictEqual(
        (await read(stack, 'League/east')).attributes.lazy,
        10,
      );
      assert.strictEqual(ran('lazy'), 0, 'and not again by this test');
      let result = await compare(stack, runner);
      assert.deepEqual(result.wrong, []);
    });

    test('a keyed count is right after a save with no index pass awaited, and moving a card refreshes both owners and no other', async function (assert) {
      shut(stack);
      let visits = stack.hold.visits;
      await player(13, { team: 'd' });
      await settle(stack);
      assert.strictEqual(stack.hold.visits, visits, 'no pass has run');
      assert.strictEqual(await value('Team/c', 'players'), 5);
      assert.strictEqual(await value('Team/d', 'players'), 7);
      assert.strictEqual(ran('players', 'Team/c'), 1);
      assert.strictEqual(ran('players', 'Team/d'), 1);
      assert.strictEqual(ran('players', 'Team/a'), 0, 'another key is asleep');
      assert.strictEqual(ran('players', 'Team/b'), 0);
      assert.strictEqual(ran('players'), 2);
      await open(stack);
      assert.strictEqual(
        await value('Team/c', 'players'),
        5,
        'kept by the pass',
      );
      assert.deepEqual((await compare(stack, runner)).wrong, []);
    });

    test("a card whose render failed is still counted: its data is intact, so the owner's query reads it", async function (assert) {
      // A format render that fails, a host asset gone in a redeploy say,
      // lands on the render channel beside the last good row. The index
      // visit read the card's data, so a rule reading that data counts it.
      let errored = `${stack.realmURL}Player/8.json`;
      let [{ generation }] = (await stack.dbAdapter.execute(
        `SELECT generation FROM boxel_index
          WHERE url = $1 AND realm_url = $2 AND type = 'instance'`,
        { bind: [errored, stack.realmURL] },
      )) as unknown as { generation: number }[];
      await stack.dbAdapter.execute(
        `INSERT INTO prerendered_html
           (url, file_alias, realm_url, type, generation, error_doc)
         VALUES ($1, $2, $3, 'instance', $4, $5)
         ON CONFLICT (url, realm_url, type)
           DO UPDATE SET generation = $4, error_doc = $5`,
        {
          bind: [
            errored,
            errored.replace(/\.json$/, ''),
            stack.realmURL,
            generation,
            JSON.stringify({
              message: 'Failed to fetch dynamically imported module',
              status: 500,
            }),
          ],
        },
      );
      try {
        assert.strictEqual(await value('Team/b', 'players'), 6);
        // Moving a player in makes Team/b due, and its query runs again.
        // The index pass is held so it doesn't render Player/8 again.
        shut(stack);
        await player(14, { team: 'b' });
        await settle(stack);
        assert.strictEqual(
          await value('Team/b', 'players'),
          7,
          'the player whose render failed is counted with the one moved in',
        );
        assert.strictEqual(
          ((await value('Team/b', 'summary')) as { count: number }).count,
          7,
          'and handed to a transform',
        );
      } finally {
        await stack.dbAdapter.execute(
          `UPDATE prerendered_html SET error_doc = NULL
            WHERE url = $1 AND realm_url = $2 AND type = 'instance'`,
          { bind: [errored, stack.realmURL] },
        );
        await open(stack);
        await player(14, { team: 'c' }, { waitForIndex: true });
        await settle(stack);
      }
      assert.strictEqual(await value('Team/b', 'players'), 6);
      assert.deepEqual((await compare(stack, runner)).wrong, []);
    });

    test('interest: a card that fails the filter before and after marks nothing', async function (assert) {
      let counters = stack.realm.derivedFields.refresher!.counters;
      let asleep = counters.byInterest;
      // Player 6 is inactive, so it is outside the scan of the active sum.
      await player(6, { points: 4 });
      await settle(stack);
      assert.strictEqual(ran('activePoints'), 0, 'no query for the active sum');
      assert.false((await watch(stack, 'Team/a', 'activePoints')).pending);
      assert.true(counters.byInterest > asleep, 'left asleep by the filter');
      assert.strictEqual(
        await value('Team/a', 'total'),
        67,
        'the plain sum moved',
      );
      await right(assert, 'Team/a', 'activePoints');
    });

    test('a transform sum, an object value and a rows value follow a save', async function (assert) {
      await player(1, { points: 11 });
      await settle(stack);
      assert.strictEqual(await value('Team/a', 'activePoints'), 64);
      assert.deepEqual(await value('Team/a', 'summary'), {
        count: 6,
        best: 30,
      });
      assert.deepEqual(await value('Team/a', 'top'), [
        { name: 'Player 3', points: 30 },
        { name: 'Player 2', points: 20 },
        { name: 'Player 1', points: 11 },
      ]);
      await player(3, { points: 40 });
      await settle(stack);
      assert.deepEqual(await value('Team/a', 'summary'), {
        count: 6,
        best: 40,
      });
      for (let name of ['activePoints', 'summary', 'top']) {
        await right(assert, 'Team/a', name);
      }
    });

    test("a row handed to a transform carries its card's URL, without the file extension", async function (assert) {
      let derivedFields = stack.realm.derivedFields;
      let urls: unknown[] = [];
      derivedFields.transforms = (source, rows, owner, ctx) => {
        urls.push(...rows.map((row) => row.url));
        return runner(source, rows, owner, ctx);
      };
      let was = (await read(stack, 'Player/1')).attributes.points as number;
      try {
        await player(1, { points: was + 1 });
        await settle(stack);
      } finally {
        derivedFields.transforms = runner;
      }
      assert.true(urls.length > 0, 'transforms ran');
      assert.true(urls.includes(`${stack.realmURL}Player/1`));
      assert.deepEqual(
        urls.filter(
          (url) =>
            typeof url !== 'string' ||
            url.endsWith('.json') ||
            !url.startsWith(stack.realmURL),
        ),
        [],
        'every row is named by its card URL',
      );
      await player(1, { points: was });
      await settle(stack);
    });

    test('a top-three board: a change below the page runs no query, a change into the page does, and a tie wakes it', async function (assert) {
      let counters = stack.realm.derivedFields.refresher!.counters;
      assert.deepEqual((await watch(stack, 'Team/a', 'top')).threshold, {
        score: 11,
        members: 3,
      });
      let asleep = counters.byThreshold;
      await player(4, { points: 5 });
      await settle(stack);
      assert.strictEqual(ran('top'), 0, 'below the page: no query');
      assert.strictEqual(counters.byThreshold, asleep + 1);

      await player(4, { points: 25 });
      await settle(stack);
      assert.strictEqual(ran('top', 'Team/a'), 1, 'into the page: one query');
      assert.deepEqual(await value('Team/a', 'top'), [
        { name: 'Player 3', points: 40 },
        { name: 'Player 4', points: 25 },
        { name: 'Player 2', points: 20 },
      ]);

      queries.length = 0;
      await player(5, { points: 20 });
      await settle(stack);
      assert.strictEqual(ran('top', 'Team/a'), 1, 'a tie with the last row');
      await right(assert, 'Team/a', 'top');

      queries.length = 0;
      await player(4, { points: 6 });
      await settle(stack);
      assert.strictEqual(ran('top', 'Team/a'), 1, 'a row leaving the page');
      await right(assert, 'Team/a', 'top');
    });

    test('two levels: a downstream total under standings that refresh at once is right after one save', async function (assert) {
      await player(7, { points: 500 });
      await settle(stack);
      assert.strictEqual(await value('Team/b', 'total'), 550);
      assert.deepEqual(await value('League/east', 'standings'), [
        { key: 'b', total: 550 },
        { key: 'a', total: await value('Team/a', 'total') },
      ]);
      assert.strictEqual(ran('total', 'Team/b'), 1);
      assert.strictEqual(ran('standings', 'League/east'), 1);
      assert.strictEqual(ran('standings', 'League/west'), 0);
      await right(assert, 'League/east', 'standings');
    });

    test('a downstream field under a reader that waits for a read does not move until it is read', async function (assert) {
      let east = `${stack.realmURL}League/east.json`;
      let first = await bounded(
        stack.realm.derivedFields.readFresh(east, ['lazy']),
        'the read',
      );
      assert.deepEqual(first, {
        lazy: await expected(stack, runner, 'League/east', 'lazy'),
      });
      let quiet = (await value('Team/a', 'quiet')) as number;
      assert.strictEqual(quiet, 5);
      assert.false((await watch(stack, 'Team/a', 'quiet')).pending);

      queries.length = 0;
      await player(2, { active: false });
      await settle(stack);
      assert.strictEqual(
        await value('Team/a', 'quiet'),
        quiet,
        'not refreshed',
      );
      assert.true((await watch(stack, 'Team/a', 'quiet')).pending, 'but due');
      assert.strictEqual(ran('quiet'), 0);
      assert.strictEqual(ran('lazy'), 0);
      assert.strictEqual(await value('League/east', 'lazy'), first.lazy);

      let second = await bounded(
        stack.realm.derivedFields.readFresh(east, ['lazy']),
        'the read',
      );
      assert.strictEqual(await value('Team/a', 'quiet'), quiet - 1);
      assert.strictEqual(second.lazy, (first.lazy as number) - 1);
      await right(assert, 'League/east', 'lazy');
      assert.false((await watch(stack, 'League/east', 'lazy')).pending);
    });

    test('a rule with no key refreshes within its period, once for a burst of ten saves', async function (assert) {
      // Let the period that began with the reconcile, and anything since, pass.
      await until('the population to be current', async () => {
        await settle(stack);
        return (
          !(await watch(stack, 'League/east', 'population')).pending &&
          stack.realm.derivedFields.refresher!.timers === 0
        );
      });
      let before = (await value('League/east', 'population')) as number;
      queries.length = 0;
      let started = Date.now();
      for (let n = 13; n <= 22; n++) {
        await player(n, { active: n % 6 === 0 });
      }
      await settle(stack);
      assert.true(
        (await watch(stack, 'League/east', 'population')).pending,
        'due, and waiting for its period',
      );
      assert.strictEqual(ran('population'), 0, 'nothing ran during the burst');
      assert.strictEqual(
        stack.realm.derivedFields.refresher!.timers,
        1,
        'one timer',
      );
      await until('the period to pass', async () => {
        await settle(stack);
        return !(await watch(stack, 'League/west', 'population')).pending;
      });
      let took = Date.now() - started;
      assert.true(took < 6000, `refreshed ${took} ms after the first save`);
      assert.strictEqual(ran('population', 'League/east'), 1, 'once an owner');
      assert.strictEqual(ran('population', 'League/west'), 1);
      assert.notStrictEqual(await value('League/east', 'population'), before);
      await right(assert, 'League/east', 'population');
      await right(assert, 'League/west', 'population');
    });

    test('twenty saves in one batch are one patch commit and one values commit', async function (assert) {
      let counters = stack.realm.derivedFields.refresher!.counters;
      let calls = stack.patchCalls.length;
      let commits = counters.valueCommits;
      shut(stack);
      let rows = await indexed(stack);
      await atomic(
        stack,
        Array.from({ length: 20 }, (_, i) => i + 1).map((n) => {
          let doc = rows.find(
            (row) => row.url === `${stack.realmURL}Player/${n}.json`,
          )!.doc;
          return {
            op: 'update' as const,
            href: `Player/${n}.json`,
            data: playerDoc({
              name: doc.name,
              team: doc.team,
              points: doc.points,
              active: !doc.active,
            }),
          };
        }),
      );
      await settle(stack);
      let made = stack.patchCalls.slice(calls);
      assert.strictEqual(made.length, 2, 'the patch and the values');
      assert.strictEqual(
        made[0].patches,
        20,
        'twenty rows in the patch commit',
      );
      assert.strictEqual(
        made[0].result.rows.filter((r) => r.outcome === 'patched').length,
        20,
      );
      assert.strictEqual(counters.valueCommits, commits + 1);
      assert.true(made[1].result.committed);
      assert.strictEqual(
        made[1].result.rows.length,
        4,
        'every team in the one values commit',
      );
      for (let team of ['a', 'b', 'c', 'd']) {
        await right(assert, `Team/${team}`, 'activePoints');
      }
      await open(stack);
    });

    test('a field named as due is named as settled when its refresh finds the value unchanged, and when it fails', async function (assert) {
      let east = `${stack.realmURL}League/east`;
      let statesIn = (event: IncrementalIndexEventContent) =>
        event.derivedStates?.[east] as
          | Record<string, { pending: boolean; error?: string }>
          | undefined;
      await until('the population to be current', async () => {
        await settle(stack);
        return (
          !(await watch(stack, 'League/east', 'population')).pending &&
          stack.realm.derivedFields.refresher!.timers === 0
        );
      });
      let before = await value('League/east', 'population');
      stack.events.length = 0;
      // A player leaves the active list and comes back inside one period: the
      // count is due, and when the period passes it finds the count it had.
      let mover = (await indexed(stack)).find(
        (r) => r.url.includes('/Player/') && r.doc.active === true,
      )!;
      let id = mover.url.slice(stack.realmURL.length).replace(/\.json$/, '');
      await save(
        stack,
        id,
        { attributes: { active: false } },
        { type: 'Player' },
      );
      await save(
        stack,
        id,
        { attributes: { active: true } },
        { type: 'Player' },
      );
      await settle(stack);
      let named = () =>
        reloads(stack)
          .map(statesIn)
          .filter((states) => states?.population !== undefined);
      assert.true(
        named().some((states) => states!.population.pending),
        'an event named the count as due',
      );
      await until('the period to pass', async () => {
        await settle(stack);
        return !(await watch(stack, 'League/east', 'population')).pending;
      });
      await settle(stack);
      assert.strictEqual(await value('League/east', 'population'), before);
      let last = named().at(-1)!;
      assert.false(
        last.population.pending,
        `a later event names it as settled: ${JSON.stringify(last)}`,
      );

      // A field named as due whose refresh fails is named with the error.
      stack.realm.derivedFields.refresher!.noteAnnouncedDue([
        { ownerUrl: `${east}.json`, field: 'checked' },
      ]);
      state.explode = true;
      stack.events.length = 0;
      try {
        await save(
          stack,
          'Team/b',
          { attributes: { league: 'west' } },
          { type: 'Team' },
        );
        await settle(stack);
      } finally {
        state.explode = false;
      }
      let failed = reloads(stack)
        .map(statesIn)
        .filter((states) => states?.checked?.error !== undefined);
      assert.strictEqual(failed.length, 1, 'one event names the failure');
      assert.strictEqual(failed[0]!.checked.error, 'boom');
      assert.false(failed[0]!.checked.pending);
      // Put the team back, so the tests after this one start where they did.
      await save(
        stack,
        'Team/b',
        { attributes: { league: 'east' } },
        { type: 'Team' },
      );
      await settle(stack);

      // A field that waits, made due before this process heard of it (as by
      // the process before a restart), is named as settled when a read finds
      // its value unchanged.
      await bounded(
        stack.realm.derivedFields.readFresh(`${east}.json`, ['lazy']),
        'the first read',
      );
      await stack.dbAdapter.execute(
        `UPDATE invalidation_watches SET pending_since = now()
        WHERE owner_url = $1 AND field = 'lazy'`,
        { bind: [`${east}.json`] },
      );
      stack.events.length = 0;
      await bounded(
        stack.realm.derivedFields.readFresh(`${east}.json`, ['lazy']),
        'the read',
      );
      let lazy = reloads(stack)
        .map(statesIn)
        .filter((states) => states?.lazy !== undefined);
      assert.strictEqual(lazy.length, 1, 'one event names the settled field');
      assert.false(lazy[0]!.lazy.pending);
    });

    test('a failing transform leaves the value, records the error, and the other fields still refresh', async function (assert) {
      let before = await value('League/east', 'checked');
      assert.strictEqual(before, 2);
      state.explode = true;
      await save(
        stack,
        'Team/b',
        { attributes: { league: 'west' } },
        { type: 'Team' },
      );
      await settle(stack);
      for (let league of ['east', 'west']) {
        let checked = await watch(stack, `League/${league}`, 'checked');
        assert.strictEqual(checked.last_error?.message, 'boom');
        assert.false(checked.pending, 'no longer due');
        await right(assert, `League/${league}`, 'standings');
      }
      assert.strictEqual(await value('League/east', 'checked'), before, 'kept');
      assert.strictEqual(
        ((await value('League/west', 'standings')) as unknown[]).length,
        3,
      );
      let status = await stack.realm.derivedFields.status();
      assert.strictEqual(status.errored, 2);
      let rule = status.rules[`${stack.realmURL}cards/League.checked`];
      assert.deepEqual(
        {
          watches: rule.watches,
          pending: rule.pending,
          errored: rule.errored,
          oldestPending: rule.oldestPending,
        },
        { watches: 2, pending: 0, errored: 2, oldestPending: null },
        'the status shows them as failed and not as due',
      );
      assert.strictEqual(status.watches, (await watches(stack)).length);

      // A save that does not concern the failed field does not run it again,
      // even once it would succeed.
      state.explode = false;
      queries.length = 0;
      await player(1, { points: 12 });
      await settle(stack);
      assert.strictEqual(ran('checked'), 0, 'no query was spent on it');
      assert.strictEqual(
        (await watch(stack, 'League/east', 'checked')).last_error?.message,
        'boom',
      );

      // A read runs it again.
      await bounded(
        stack.realm.derivedFields.readFresh(
          `${stack.realmURL}League/east.json`,
        ),
        'the read',
      );
      let east = await watch(stack, 'League/east', 'checked');
      assert.strictEqual(east.value, 1);
      assert.strictEqual(east.last_error, null);
      assert.false(east.pending);
      assert.strictEqual(
        (await watch(stack, 'League/west', 'checked')).last_error?.message,
        'boom',
        'the other league was not read',
      );

      // And so does the next change that matches it.
      await save(
        stack,
        'Team/b',
        { attributes: { league: 'east' } },
        { type: 'Team' },
      );
      await settle(stack);
      let west = await watch(stack, 'League/west', 'checked');
      assert.strictEqual(west.value, 2);
      assert.strictEqual(west.last_error, null);
      assert.strictEqual((await stack.realm.derivedFields.status()).errored, 0);
      assert.deepEqual((await compare(stack, runner)).wrong, []);
    });

    test('a rule with a transform and nothing to run it fails with a stored reason and keeps its value', async function (assert) {
      let before = await value('Team/a', 'summary');
      stack.realm.derivedFields.transforms = undefined;
      try {
        await player(1, { points: 13 });
        await settle(stack);
        let sum = await watch(stack, 'Team/a', 'summary');
        assert.deepEqual(sum.value, before);
        assert.true(
          /nothing to run transforms with/.test(sum.last_error!.message),
        );
        assert.false(sum.pending);
        assert.strictEqual(ran('summary'), 0, 'no query was spent on it');
      } finally {
        stack.realm.derivedFields.transforms = runner;
      }
      await player(1, { points: 14 });
      await settle(stack);
      await right(assert, 'Team/a', 'summary');
      assert.strictEqual(
        (await watch(stack, 'Team/a', 'summary')).last_error,
        null,
      );
    });

    test('a new card is counted and a deleted one is not, once their passes have landed', async function (assert) {
      let players = (await value('Team/a', 'players')) as number;
      await atomic(stack, [
        {
          op: 'add',
          href: 'Player/100.json',
          data: playerDoc({ name: 'New', team: 'a', points: 99, active: true }),
        },
      ]);
      await open(stack);
      assert.strictEqual(await value('Team/a', 'players'), players + 1);
      assert.deepEqual(
        ((await value('Team/a', 'top')) as { name: string }[])[0].name,
        'New',
      );
      await remove(stack, 'Player/100');
      await open(stack);
      assert.strictEqual(await value('Team/a', 'players'), players);
      await right(assert, 'Team/a', 'top');
      await right(assert, 'Team/a', 'summary');
      assert.deepEqual((await compare(stack, runner)).wrong, []);
    });

    test('a new card moved while its first pass is running, after that pass has read it, is counted where it moved to', async function (assert) {
      let before = {
        b: (await value('Team/b', 'players')) as number,
        c: (await value('Team/c', 'players')) as number,
      };
      let url = `${stack.realmURL}Player/110.json`;
      // The new card's pass reads the file and is then held.
      shut(stack);
      stack.hold.only = url;
      await atomic(stack, [
        {
          op: 'add',
          href: 'Player/110.json',
          data: playerDoc({
            name: 'Mover',
            team: 'b',
            points: 5,
            active: true,
          }),
        },
      ]);
      await until('the first pass to read the new card', async () =>
        stack.hold.seen.some((seen) => seen.url === url),
      );
      // The move is written while that pass holds what it read.
      await player(110, { team: 'c' });
      await open(stack);
      assert.strictEqual(
        (await row(stack, 'Player/110')).search_doc.team,
        'c',
        'the index row holds the move',
      );
      assert.strictEqual(await value('Team/b', 'players'), before.b);
      assert.strictEqual(await value('Team/c', 'players'), before.c + 1);
      for (let team of ['Team/b', 'Team/c']) {
        for (let name of ['players', 'activePoints', 'top', 'summary']) {
          await right(assert, team, name);
        }
      }
      await remove(stack, 'Player/110');
      await open(stack);
      assert.deepEqual((await compare(stack, runner)).wrong, []);
    });

    test('a new card is counted and a deleted one is not as soon as derived fields have settled, with no index pass', async function (assert) {
      let before = {
        players: (await value('Team/b', 'players')) as number,
        top: (await value('Team/b', 'top')) as { name: string }[],
      };
      let named = async (name: string) =>
        (
          await new IndexQueryEngine(
            stack.dbAdapter,
            stack.definitionLookup,
            stack.virtualNetwork,
          ).searchCards(new URL(stack.realmURL), {
            filter: {
              on: { module: rri(`${stack.realmURL}cards`), name: 'Player' },
              eq: { name },
            },
          })
        ).cards.map((card) => card.attributes);
      // No pass can land for as long as this test looks.
      shut(stack);
      let visits = stack.hold.visits;
      await atomic(stack, [
        {
          op: 'add',
          href: 'Player/130.json',
          data: playerDoc({
            name: 'Solo',
            team: 'b',
            points: 9999,
            active: true,
          }),
        },
      ]);
      await settle(stack);
      assert.strictEqual(stack.hold.visits, visits, 'no pass has run');
      assert.strictEqual(await value('Team/b', 'players'), before.players + 1);
      assert.strictEqual(
        ((await value('Team/b', 'top')) as { name: string }[])[0].name,
        'Solo',
      );
      for (let name of ['players', 'activePoints', 'top', 'summary']) {
        await right(assert, 'Team/b', name);
      }
      assert.deepEqual(
        await named('Solo'),
        [{ name: 'Solo', team: 'b', points: 9999, active: true }],
        'a search returns the row built at the write, with the stored fields',
      );

      // Saved again before any pass: the row built at the write is patched
      // like any other.
      await player(130, { points: 1 });
      await settle(stack);
      assert.deepEqual(await value('Team/b', 'top'), before.top);
      await right(assert, 'Team/b', 'summary');

      await remove(stack, 'Player/130');
      await settle(stack);
      assert.strictEqual(stack.hold.visits, visits, 'still no pass');
      assert.strictEqual(await value('Team/b', 'players'), before.players);
      for (let name of ['players', 'activePoints', 'top', 'summary']) {
        await right(assert, 'Team/b', name);
      }
      assert.deepEqual(await named('Solo'), [], 'and a search no longer does');

      await open(stack);
      assert.deepEqual((await compare(stack, runner)).wrong, []);
      assert.strictEqual(await value('Team/b', 'players'), before.players);
    });

    test('two saves of one card whose patches commit in reverse order leave the owners right once the passes land', async function (assert) {
      let before = {
        a: (await value('Team/a', 'players')) as number,
        d: (await value('Team/d', 'players')) as number,
      };
      // A move and then a save of another field, both durable, with neither
      // handed to the refresher yet and no pass able to land.
      shut(stack);
      let [move, points] = await withheld(stack, async () => {
        await player(3, { team: 'd' });
        await player(3, { points: 31 });
      });
      // The later write's patch commits first. It carries only the points, so
      // the row is patched without the move, and the move's own patch finds a
      // later write on record and writes nothing.
      let derivedFields = stack.realm.derivedFields;
      await bounded(derivedFields.onWrite(points), 'the later write');
      let moved = await bounded(
        derivedFields.onWrite(move),
        'the earlier write',
      );
      assert.strictEqual(moved.cards[0].row, 'superseded');
      await settle(stack);
      assert.strictEqual((await row(stack, 'Player/3')).search_doc.team, 'a');
      assert.strictEqual(
        await value('Team/a', 'players'),
        before.a,
        'the move is held: the index does not show it yet',
      );

      await open(stack);
      assert.strictEqual((await row(stack, 'Player/3')).search_doc.team, 'd');
      assert.strictEqual(await value('Team/a', 'players'), before.a - 1);
      assert.strictEqual(await value('Team/d', 'players'), before.d + 1);
      assert.deepEqual((await compare(stack, runner)).wrong, []);
      await player(3, { team: 'a', points: 30 });
      await open(stack);
    });

    test('a held move of a card that a later save brought into a filter takes it out of the owner it was read under', async function (assert) {
      await player(6, { team: 'a', active: false });
      await open(stack);
      let points = (await row(stack, 'Player/6')).search_doc.points as number;
      assert.true(points > 0, 'the card adds to a sum');
      let before = {
        a: (await value('Team/a', 'activePoints')) as number,
        d: (await value('Team/d', 'activePoints')) as number,
      };
      // A move and then a save that makes the card pass the filter, both
      // durable, with neither handed to the refresher yet and no pass able to land.
      shut(stack);
      let [move, activate] = await withheld(stack, async () => {
        await player(6, { team: 'd' });
        await player(6, { active: true });
      });
      // The later write's patch commits first, onto a row that still holds the
      // old team. So the index shows the card active in the team it has left,
      // which is a state neither write's own before and after describe.
      let derivedFields = stack.realm.derivedFields;
      await bounded(derivedFields.onWrite(activate), 'the later write');
      let moved = await bounded(
        derivedFields.onWrite(move),
        'the earlier write',
      );
      assert.strictEqual(moved.cards[0].row, 'superseded');
      await settle(stack);
      assert.strictEqual(
        await value('Team/a', 'activePoints'),
        before.a + points,
        'counted where the index shows it',
      );

      // The pass moves the row. The held move is matched then, and has to wake
      // the team the card was counted under although the card, as the move's
      // write found it, was not active there.
      await open(stack);
      assert.strictEqual((await row(stack, 'Player/6')).search_doc.team, 'd');
      assert.strictEqual(await value('Team/a', 'activePoints'), before.a);
      assert.strictEqual(
        await value('Team/d', 'activePoints'),
        before.d + points,
      );
      assert.false((await watch(stack, 'Team/a', 'activePoints')).pending);
      assert.deepEqual((await compare(stack, runner)).wrong, []);
      await player(6, { team: 'a', active: false });
      await open(stack);
    });

    test('a new owner gets its watches when its pass lands, a moved key is followed, and a deleted owner loses them', async function (assert) {
      await atomic(stack, [
        {
          op: 'add',
          href: 'Team/e.json',
          data: {
            type: 'card',
            attributes: { key: 'e', league: 'east' },
            meta: { adoptsFrom: { module: rri('../cards'), name: 'Team' } },
          },
        },
      ]);
      await open(stack);
      assert.strictEqual(await value('Team/e', 'players'), 0);
      assert.deepEqual(await value('Team/e', 'top'), []);
      await right(assert, 'League/east', 'standings');

      // Team e takes over team d's players by taking its key.
      await save(
        stack,
        'Team/d',
        { attributes: { key: 'gone' } },
        { type: 'Team' },
      );
      await save(
        stack,
        'Team/e',
        { attributes: { key: 'd' } },
        { type: 'Team' },
      );
      await settle(stack);
      assert.strictEqual(await value('Team/d', 'players'), 0);
      assert.true(((await value('Team/e', 'players')) as number) > 0);
      await right(assert, 'Team/e', 'players');
      await right(assert, 'Team/e', 'top');

      await remove(stack, 'Team/e');
      await open(stack);
      assert.deepEqual(
        (await watches(stack)).filter((w) =>
          w.owner_url.endsWith('Team/e.json'),
        ),
        [],
      );
      await right(assert, 'League/east', 'standings');
      assert.deepEqual((await compare(stack, runner)).wrong, []);
    });

    test('a watch computed under another version of its rule is refreshed when the rules are read again', async function (assert) {
      await stack.dbAdapter.execute(
        `UPDATE invalidation_watches SET fingerprint = 'older', value = '999'::jsonb
        WHERE owner_url = $1 AND field = 'top'`,
        { bind: [`${stack.realmURL}Team/a.json`] },
      );
      let stale = await watch(stack, 'Team/a', 'top');
      assert.notStrictEqual(stale.threshold, null);
      await bounded(stack.realm.derivedFields.reconcile(), 'the reconcile');
      let fresh = await watch(stack, 'Team/a', 'top');
      let rule = (await rulesOf(stack)).get(`${stack.realmURL}cards/Team.top`)!;
      assert.strictEqual(fresh.fingerprint, rule.fingerprint);
      assert.false(fresh.pending);
      assert.strictEqual(ran('top', 'Team/a'), 1);
      await right(assert, 'Team/a', 'top');
    });
    test('a save sends subscribers one event for each commit: its own card under its request id, and the owners it refreshed', async function (assert) {
      let team = (await indexed(stack)).find((r) =>
        r.url.endsWith('Player/2.json'),
      )!.doc.team as string;
      let before = (await value(`Team/${team}`, 'summary')) as { best: number };
      // The pass is held, so every event seen is one the refresher sent.
      shut(stack);
      stack.events.length = 0;
      let commits = stack.patchCalls.length;
      await saveAs(stack, 'instance:delivery-test', 'Player/2', {
        points: before.best + 100,
      });
      await settle(stack);
      let all = reloads(stack);
      // An owner with a field that waits is named once more, when the save
      // makes that field due. No row moved for it, so the event names no types,
      // and it carries the owner's field states, so a tab changes the fields'
      // annotations and does not read the owner.
      let due = all.filter((event) => event.invalidatedTypes?.length === 0);
      assert.strictEqual(due.length, 1, 'one event for the fields newly due');
      assert.deepEqual(due[0].invalidations, [`${stack.realmURL}Team/${team}`]);
      assert.false('clientRequestId' in due[0], 'every tab hears of the owner');
      let states = due[0].derivedStates?.[`${stack.realmURL}Team/${team}`] as
        | Record<string, { pending: boolean; lag: string }>
        | undefined;
      assert.ok(states, "the event carries the owner's field states");
      assert.true(
        Object.values(states ?? {}).some(
          (state) => state.pending && state.lag !== 'immediate',
        ),
        `a field that waits is pending in them: ${JSON.stringify(states)}`,
      );
      assert.true(
        all
          .filter((event) => !due.includes(event))
          .every((event) => event.derivedStates === undefined),
        'an event of a commit carries no states: its cards are read',
      );
      let sent = all.filter((event) => !due.includes(event));
      let committed = stack.patchCalls
        .slice(commits)
        .filter(
          (call) =>
            call.result.committed &&
            call.result.rows.some((row) => row.outcome === 'patched'),
        );
      // The write's own commit is announced as it lands; the refresh's commits,
      // one a level, are announced together once the refresh is over, under
      // the last one's generation.
      let [writeCommit, ...refreshCommits] = committed;
      assert.true(refreshCommits.length > 0, 'the refresh committed');
      assert.strictEqual(
        sent.length,
        2,
        'one event for the write, one for the refresh',
      );
      assert.deepEqual(
        sent.map((event) => event.generation),
        [
          writeCommit.result.generation,
          Math.max(...refreshCommits.map((call) => call.result.generation)),
        ],
        "each under its last commit's generation",
      );

      let own = sent.filter((event) =>
        event.invalidations.includes(`${stack.realmURL}Player/2`),
      );
      assert.strictEqual(own.length, 1, 'one event names the written card');
      assert.deepEqual(own[0].invalidations, [`${stack.realmURL}Player/2`]);
      assert.strictEqual(own[0].clientRequestId, 'instance:delivery-test');

      let owner = sent.filter((event) =>
        event.invalidations.includes(`${stack.realmURL}Team/${team}`),
      );
      assert.strictEqual(owner.length, 1, 'one event names the owner');
      assert.false(
        'clientRequestId' in owner[0],
        'nobody sent the owner, so every tab reloads it',
      );
      assert.true(
        owner[0].invalidatedTypes!.includes(`${stack.realmURL}cards/Team`),
      );
      assert.strictEqual(owner[0].realmURL, stack.realmURL);
      assert.false(
        sent.some((event) =>
          event.invalidations.some((url) => url.endsWith('.json')),
        ),
        'cards are spelled as a pass spells them',
      );

      // The pass then sends its own, as it always has.
      await open(stack);
      let pass = reloads(stack).slice(all.length);
      assert.strictEqual(pass.length, 1);
      assert.true(pass[0].invalidations.includes(`${stack.realmURL}Player/2`));
      assert.strictEqual(pass[0].clientRequestId, 'instance:delivery-test');
    });

    test("a writer that names its request can ask for its write's events, which are the ones the realm sent, once its at-once refreshes are done", async function (assert) {
      let team = (await indexed(stack)).find((r) =>
        r.url.endsWith('Player/3.json'),
      )!.doc.team as string;
      let before = (await value(`Team/${team}`, 'summary')) as { best: number };
      shut(stack);
      stack.events.length = 0;
      let response = (await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}Player/3`, {
            method: 'PATCH',
            headers: {
              Accept: SupportedMimeType.CardJson,
              'Content-Type': SupportedMimeType.CardJson,
              'X-Boxel-Client-Request-Id': 'instance:follow-up-test',
              [SKIP_INDEX_WAIT_HEADER]: 'true',
            },
            body: JSON.stringify({
              data: playerDoc({ points: before.best + 50 }),
            }),
          }),
        ),
        'the PATCH to answer',
      ))!;
      assert.strictEqual(response.status, 200);
      await response.text();
      let at = response.headers.get('X-Boxel-Derived-Write');
      assert.strictEqual(
        at,
        `${stack.realmURL}_derived-write-result?request=${encodeURIComponent('instance:follow-up-test')}`,
        'the write says where to ask',
      );
      // Asked before derived fields have settled: the answer waits for the write's
      // at-once refreshes.
      let answer = (await bounded(
        stack.realm.handle(
          new Request(at!, { headers: { Accept: SupportedMimeType.JSONAPI } }),
        ),
        'the events to answer',
      ))!;
      assert.strictEqual(answer.status, 200);
      let attributes = JSON.parse(await answer.text()).data.attributes;
      let events = attributes.events as IncrementalIndexEventContent[];
      assert.strictEqual(
        attributes.cards[`${stack.realmURL}Team/${team}`]?.data?.attributes
          ?.summary?.best,
        before.best + 50,
        'the owner the refresh moved comes with the events, as a read gives it',
      );
      assert.false(
        `${stack.realmURL}Player/3` in attributes.cards,
        'the written card does not: its writer holds it',
      );
      assert.strictEqual(
        ((await value(`Team/${team}`, 'summary')) as { best: number }).best,
        before.best + 50,
        'the at-once field was current when the answer came',
      );
      let sent = reloads(stack);
      assert.true(
        events.length >= 2,
        `the patch and a refresh: ${events.length}`,
      );
      assert.deepEqual(
        events,
        sent.slice(0, events.length),
        'the events are the ones the realm sent, in order',
      );
      assert.strictEqual(events[0].clientRequestId, 'instance:follow-up-test');
      assert.true(
        events.some((event) =>
          event.invalidations.includes(`${stack.realmURL}Team/${team}`),
        ),
        'the owner the write moved is named',
      );
      // Asked for once: a second ask finds nothing.
      let again = (await stack.realm.handle(
        new Request(at!, { headers: { Accept: SupportedMimeType.JSONAPI } }),
      ))!;
      assert.strictEqual(again.status, 404);
      await again.text();
      await settle(stack);

      // A write without a request id, and one of a field no rule reads, keep
      // nothing.
      stack.events.length = 0;
      await player(3, { points: before.best + 51 });
      assert.false(
        stack.realm.derivedFields.keepsWriteEvents(''),
        'no request id, nothing kept',
      );
      let player3 = (await indexed(stack)).find((r) =>
        r.url.endsWith('Player/3.json'),
      )!;
      assert.false(
        await stack.realm.derivedFields.mayMove([
          {
            url: player3.url,
            path: 'Player/3.json',
            kind: 'update',
            type: [...(await rulesOf(stack)).values()].find((rule) =>
              rule.queriedType?.endsWith('/Player'),
            )!.queriedType,
            changed: { attributes: ['nickname'], relationships: [] },
            fields: { attributes: {}, relationships: {} },
          } as any,
        ]),
        'a change to a field no rule reads moves nothing',
      );
      await settle(stack);
    });

    test("the write answer's cards are what a GET of each gives the writer, and are read from the index without the card read handler", async function (assert) {
      let player4 = (await indexed(stack)).find((r) =>
        r.url.endsWith('Player/4.json'),
      )!.doc;
      let team = `${stack.realmURL}Team/${player4.team as string}`;
      let before = (await value(
        `Team/${player4.team as string}`,
        'summary',
      )) as {
        best: number;
      };
      let auth = signedIn(stack);
      let requestId = 'instance:index-read-test';
      let at = `${stack.realmURL}_derived-write-result?request=${encodeURIComponent(requestId)}`;
      // Every card+json read the realm handles under the writer's session, by
      // URL. Indexing and rendering read through the realm too, but not as the
      // writer.
      let realm = stack.realm as unknown as {
        internalHandle: (request: Request, ...rest: unknown[]) => unknown;
      };
      let original = realm.internalHandle;
      let handled: string[] = [];
      realm.internalHandle = function (
        this: unknown,
        request: Request,
        ...rest: unknown[]
      ) {
        if (
          request.headers.get('Accept') === SupportedMimeType.CardJson &&
          request.headers.get('Authorization') === auth.Authorization
        ) {
          handled.push(request.url);
        }
        return original.call(this, request, ...rest);
      };
      try {
        shut(stack);
        await saveAs(
          stack,
          requestId,
          'Player/4',
          { points: before.best + 70 },
          auth,
        );
        handled.length = 0;
        let answer = (await bounded(
          stack.realm.handle(
            new Request(at, {
              headers: { Accept: SupportedMimeType.JSONAPI, ...auth },
            }),
          ),
          'the write answer',
        ))!;
        assert.strictEqual(answer.status, 200);
        let cards = JSON.parse(await answer.text()).data.attributes
          .cards as Record<string, any>;
        assert.deepEqual(
          handled,
          [],
          'no card was read through the card read handler',
        );
        assert.true(
          team in cards,
          'the owner the write moved is among the cards',
        );
        assert.strictEqual(
          cards[team].data.attributes.summary.best,
          before.best + 70,
          'with its moved value',
        );
        for (let [url, card] of Object.entries(cards)) {
          let read = (await bounded(
            stack.realm.handle(
              new Request(url, {
                headers: { Accept: SupportedMimeType.CardJson, ...auth },
              }),
            ),
            `the GET of ${url}`,
          ))!;
          assert.strictEqual(read.status, 200, `${url} reads`);
          let got = JSON.parse(await read.text());
          // A refresh with a lag (1.5 s here) can land between the answer and
          // this GET on a slow machine; then the GET is a later generation of
          // the card, and the answer was the document at its own generation.
          let answered = card.data?.meta?.generation;
          let current = got.data?.meta?.generation;
          if (
            typeof answered === 'number' &&
            typeof current === 'number' &&
            current > answered
          ) {
            assert.true(
              current > answered,
              `${url} moved on after the answer (generation ${answered} to ${current})`,
            );
            continue;
          }
          assert.deepEqual(
            card,
            got,
            `${url} is the document a GET gives the same caller`,
          );
        }
      } finally {
        delete (realm as { internalHandle?: unknown }).internalHandle;
        await open(stack);
        await settle(stack);
        await player(4, { points: player4.points });
        await settle(stack);
      }
    });

    test('a caller who may not read the realm is given none of the cards of a write answer, and the writer still is', async function (assert) {
      let player5 = (await indexed(stack)).find((r) =>
        r.url.endsWith('Player/5.json'),
      )!.doc;
      let team = `${stack.realmURL}Team/${player5.team as string}`;
      let before = (await value(
        `Team/${player5.team as string}`,
        'summary',
      )) as {
        best: number;
      };
      let realmURL = new URL(stack.realmURL);
      let requestId = 'instance:outsider-test';
      let at = `${stack.realmURL}_derived-write-result?request=${encodeURIComponent(requestId)}`;
      let ask = (authorization: Record<string, string>) =>
        bounded(
          stack.realm.handle(
            new Request(at, {
              headers: { Accept: SupportedMimeType.JSONAPI, ...authorization },
            }),
          ),
          'the write answer',
        );
      // The write and its index pass land while the realm is public, and the
      // realm is closed to all but the writer only for the outsider's ask.
      await save(
        stack,
        'Player/5',
        { attributes: { points: before.best + 80 } },
        {
          type: 'Player',
          waitForIndex: true,
          headers: {
            'X-Boxel-Client-Request-Id': requestId,
            ...signedIn(stack),
          },
        },
      );
      await settle(stack);
      await insertPermissions(stack.dbAdapter, realmURL, {
        '*': [],
        '@writer:localhost': ['read', 'write'],
      });
      let refused: Response;
      try {
        refused = (await ask({
          Authorization: `Bearer ${createJWT(stack.realm, '@outsider:localhost', ['read'])}`,
        }))!;
      } finally {
        await insertPermissions(stack.dbAdapter, realmURL, {
          '*': ['read', 'write'],
          '@writer:localhost': [],
        });
      }
      try {
        assert.notStrictEqual(refused.status, 200, 'the outsider is refused');
        let text = await refused.text();
        assert.false(
          text.includes(team),
          'and is given nothing of the card the write moved',
        );
        let answer = (await ask(signedIn(stack)))!;
        assert.strictEqual(answer.status, 200, 'the writer is answered');
        let cards = JSON.parse(await answer.text()).data.attributes.cards;
        assert.strictEqual(
          cards[team]?.data?.attributes?.summary?.best,
          before.best + 80,
          'with the card the write moved',
        );
      } finally {
        await settle(stack);
        await player(5, { points: player5.points });
        await settle(stack);
      }
    });

    test('a batch update that merges is matched as a PATCH is: its old and new values, and the owners it left and joined are right', async function (assert) {
      let moving = (await indexed(stack)).find((r) =>
        r.url.endsWith('Player/8.json'),
      )!.doc;
      let from = moving.team as string;
      let to = from === 'c' ? 'd' : 'c';
      let seen: { cards: any[] }[] = [];
      stack.realm.derivedFields.observer = (outcome) =>
        seen.push(outcome as any);
      try {
        await atomic(
          stack,
          [
            {
              op: 'update',
              href: 'Player/8.json',
              data: {
                type: 'card',
                attributes: { team: to },
                meta: {
                  adoptsFrom: { module: rri('../cards'), name: 'Player' },
                },
              },
            },
          ],
          { merge: true },
        );
        await settle(stack);
      } finally {
        stack.realm.derivedFields.observer = undefined;
      }
      let card = seen.flatMap((outcome) => outcome.cards)[0];
      assert.deepEqual(
        [card.changedPaths, card.oldValues, card.newValues, card.row],
        [['team'], { team: from }, { team: to }, 'patched'],
        'the merge changed the one field it named',
      );
      let now = (await indexed(stack)).find((r) =>
        r.url.endsWith('Player/8.json'),
      )!.doc;
      assert.deepEqual(
        [now.name, now.points, now.active],
        [moving.name, moving.points, moving.active],
        'and kept the others',
      );
      for (let team of [from, to]) {
        for (let name of ['players', 'activePoints', 'summary', 'top']) {
          await right(assert, `Team/${team}`, name);
        }
      }
      await right(assert, 'League/east', 'standings');
      await right(assert, 'League/west', 'standings');
      await player(8, { team: from });
      await settle(stack);
    });

    test("a batch's write answer holds at most a mebibyte of cards: a card past it is left out and comes by its event", async function (assert) {
      // Names this long for team a's top three put its read past the bound on
      // their own.
      let top = (await value('Team/a', 'top')) as { name: string }[];
      let ids = top.map((row) => Number(/^Player (\d+)$/.exec(row.name)![1]));
      assert.strictEqual(ids.length, 3);
      let long = (n: number) => `Player ${n} ${'x'.repeat(400 * 1024)}`;
      let rename = (name: (n: number) => string, requestId?: string) =>
        atomicAnswer(
          stack,
          ids.map((n) => ({
            op: 'update' as const,
            href: `Player/${n}.json`,
            data: {
              type: 'card',
              attributes: { name: name(n) },
              meta: { adoptsFrom: { module: rri('../cards'), name: 'Player' } },
            },
          })),
          {
            merge: true,
            ...(requestId
              ? { headers: { 'X-Boxel-Client-Request-Id': requestId } }
              : {}),
          },
        );
      try {
        let response = await rename(long, 'instance:big-batch');
        let at = response.headers.get('X-Boxel-Derived-Write');
        assert.ok(at, 'the batch says where to ask');
        let answer = (await bounded(
          stack.realm.handle(
            new Request(at!, {
              headers: { Accept: SupportedMimeType.JSONAPI },
            }),
          ),
          'the write answer',
        ))!;
        assert.strictEqual(answer.status, 200);
        let text = await answer.text();
        let { events, cards } = JSON.parse(text).data.attributes as {
          events: IncrementalIndexEventContent[];
          cards: Record<string, unknown>;
        };
        let team = `${stack.realmURL}Team/a`;
        assert.true(
          events.some((event) => event.invalidations.includes(team)),
          'the refresh that moved the team is among the events',
        );
        assert.false(team in cards, 'the team is left out of the cards');
        assert.true(
          JSON.stringify(cards).length <= 1024 * 1024,
          'the cards are within the bound',
        );
        let read = await bounded(
          stack.realm.handle(
            new Request(team, {
              headers: { Accept: SupportedMimeType.CardJson },
            }),
          ),
          'the team read',
        );
        let teamText = await read!.text();
        assert.true(
          teamText.length > 1024 * 1024,
          `the team read on its event is past the bound: ${teamText.length}`,
        );
        assert.strictEqual(
          JSON.parse(teamText).data.attributes.top[0].name,
          long(ids[0]),
          'and carries the refreshed value',
        );
      } finally {
        await settle(stack);
        await rename((n) => `Player ${n}`);
        await settle(stack);
      }
    });

    test('a plain GET of an owner returns its filled values, before and after its index pass', async function (assert) {
      let team = (await indexed(stack)).find((r) =>
        r.url.endsWith('Player/3.json'),
      )!.doc.team as string;
      let other = team === 'a' ? 'b' : 'a';
      shut(stack);
      await player(3, { team: other });
      await settle(stack);
      for (let id of [`Team/${team}`, `Team/${other}`]) {
        let { attributes } = await read(stack, id);
        for (let name of ['players', 'activePoints', 'top', 'summary']) {
          assert.deepEqual(
            attributes[name],
            await value(id, name),
            `${id}.${name} is in the read`,
          );
          await right(assert, id, name);
        }
      }
      // A pass over the owner builds its row from the file, which holds none
      // of them.
      let league = (await indexed(stack)).find((r) =>
        r.url.endsWith(`Team/${other}.json`),
      )!.doc.league as string;
      for (let to of [league === 'east' ? 'west' : 'east', league]) {
        await save(
          stack,
          `Team/${other}`,
          { attributes: { league: to } },
          { type: 'Team' },
        );
        await open(stack);
        let { attributes } = await read(stack, `Team/${other}`);
        assert.strictEqual(attributes.league, to);
        for (let name of ['players', 'top']) {
          assert.deepEqual(
            attributes[name],
            await value(`Team/${other}`, name),
          );
          await right(assert, `Team/${other}`, name);
        }
      }
    });

    test('with its index pass held open, the writer reads the owner and the written card at once, and the events have been sent', async function (assert) {
      let auth = signedIn(stack);
      let before = (await read(stack, 'Team/a')).attributes.summary;
      stack.events.length = 0;
      shut(stack);
      await saveAs(stack, 'instance:gate', 'Player/1', { points: 9000 }, auth);
      await settle(stack);
      assert.ok(stack.realm.incrementalIndexing(), 'the pass is held');

      let started = Date.now();
      let owner = await read(stack, 'Team/a', auth);
      let written = await read(stack, 'Player/1', auth);
      let took = Date.now() - started;
      assert.ok(stack.realm.incrementalIndexing(), 'the pass is still held');
      assert.ok(took < 2_000, `neither read waited for the pass (${took}ms)`);
      assert.strictEqual(written.attributes.points, 9000);
      assert.notDeepEqual(owner.attributes.summary, before);
      assert.strictEqual(owner.attributes.summary.best, 9000);
      await right(assert, 'Team/a', 'summary');

      // The events a tab reloads on went out with the commits, not the pass.
      let sent = reloads(stack).map((event) => event.invalidations);
      assert.ok(
        sent.some((urls) => urls.includes(`${stack.realmURL}Player/1`)),
        'the written card was announced',
      );
      assert.ok(
        sent.some((urls) => urls.includes(`${stack.realmURL}Team/a`)),
        'the owner was announced',
      );

      // From a save's answer to a read of the owner returning the new value,
      // with every pass still held.
      let times: number[] = [];
      for (let n = 1; n <= 15; n++) {
        await saveAs(
          stack,
          `instance:gate-${n}`,
          'Player/1',
          { points: 9000 + n },
          auth,
        );
        let answered = performance.now();
        await until('the owner to read as refreshed', async () => {
          let { attributes } = await read(stack, 'Team/a', auth);
          return attributes.summary.best === 9000 + n;
        });
        times.push(performance.now() - answered);
      }
      console.log(
        `# DERIVED FIELDS save answer to owner read, pass held: median ${median(times).toFixed(1)}ms over ${times.length} saves (min ${Math.min(...times).toFixed(1)}, max ${Math.max(...times).toFixed(1)})`,
      );
      assert.ok(stack.realm.incrementalIndexing(), 'the passes are still held');
      await open(stack);
      await player(1, { points: 10 });
      await open(stack);
    });

    test('a field that waits for a read is stale in a plain GET and current in one that asks for fresh', async function (assert) {
      let fresh = { 'x-boxel-fresh-read': 'true' };
      let east = `${stack.realmURL}League/east.json`;
      let derivedFields = stack.realm.derivedFields;
      await bounded(derivedFields.readFresh(east, ['lazy']), 'the read');
      let was = (await value('League/east', 'lazy')) as number;
      let teams = (await indexed(stack)).filter(
        (r) => r.url.includes('/Team/') && r.doc.league === 'east',
      );
      let mover = (await indexed(stack)).find(
        (r) =>
          r.url.includes('/Player/') &&
          teams.some((t) => t.doc.key === r.doc.team),
      )!;
      let id = mover.url.slice(stack.realmURL.length).replace(/\.json$/, '');
      let flip = async (active: boolean) => {
        await save(stack, id, { attributes: { active } }, { type: 'Player' });
        await settle(stack);
      };
      let step = mover.doc.active ? -1 : 1;
      await flip(!mover.doc.active);

      let plain = await read(stack, 'League/east');
      assert.strictEqual(
        plain.attributes.lazy,
        was,
        'stale without the header',
      );
      assert.false(
        plain.derived.lazy.pending,
        'a change does not mark a field that waits for a read',
      );

      let asked = await read(stack, 'League/east', fresh);
      assert.strictEqual(asked.attributes.lazy, was + step, 'current with it');
      assert.false(asked.derived.lazy.pending, 'and the field is not due');
      assert.false((await watch(stack, 'League/east', 'lazy')).pending);
      await right(assert, 'League/east', 'lazy');
      assert.notStrictEqual(
        asked.response.headers.get('etag'),
        plain.response.headers.get('etag'),
        'under a validator of its own',
      );

      // A refresh that outlasts the budget: the read answers with what is kept
      // and says so.
      await flip(Boolean(mover.doc.active));
      derivedFields.freshReadBudgetMs = 0;
      try {
        let late = await read(stack, 'League/east', fresh);
        assert.strictEqual(late.attributes.lazy, was + step, 'what was there');
        assert.deepEqual(
          late.derived.lazy,
          { pending: false, behind: true, lag: 'on-read' },
          'and says it is behind',
        );
      } finally {
        derivedFields.freshReadBudgetMs = 5000;
      }
      // The refresh it started carries on, and the next read finds its result.
      let next = await read(stack, 'League/east', fresh);
      assert.strictEqual(next.attributes.lazy, was);
      assert.false(next.derived.lazy.pending);
    });

    test('a card read carries the state of each rule field, and a card without rules carries none', async function (assert) {
      let get = async (id: string, headers: Record<string, string> = {}) => {
        let response = (await bounded(
          stack.realm.handle(
            new Request(`${stack.realmURL}${id}`, {
              headers: { Accept: SupportedMimeType.CardJson, ...headers },
            }),
          ),
          `the GET of ${id} to answer`,
        ))!;
        let meta =
          response.status === 200
            ? (await response.json()).data.meta
            : undefined;
        return { response, meta };
      };
      await bounded(
        stack.realm.derivedFields.readFresh(
          `${stack.realmURL}League/east.json`,
        ),
        'the read',
      );
      await until('the period to pass', async () => {
        await settle(stack);
        return !(await watch(stack, 'League/east', 'population')).pending;
      });

      let team = await get('Team/a');
      let derivedOf = (card: any) =>
        Object.fromEntries(
          Object.entries(card.meta.annotations.fields).map(
            ([field, kinds]: [string, any]) => [field, kinds.derived],
          ),
        );
      assert.strictEqual(team.meta.annotations.card, undefined);
      assert.deepEqual(derivedOf(team), {
        activePoints: { pending: false, lag: 'immediate' },
        players: { pending: false, lag: 'immediate' },
        quiet: { pending: false, lag: 'with-reader' },
        summary: { pending: false, lag: 'immediate' },
        top: { pending: false, lag: 'immediate' },
        total: { pending: false, lag: 'with-reader' },
      });
      let league = await get('League/east');
      assert.deepEqual(derivedOf(league), {
        checked: { pending: false, lag: 'immediate' },
        lazy: { pending: false, lag: 'on-read' },
        population: { pending: false, lag: '1500ms' },
        standings: { pending: false, lag: 'immediate' },
      });
      let plain = await get('Player/2');
      assert.false('annotations' in plain.meta, 'a card with no rule fields');
      assert.deepEqual(
        Object.keys(league.meta)
          .filter((key) => key !== 'annotations')
          .sort(),
        Object.keys(plain.meta).sort(),
        'the rest of meta is what any card carries',
      );
      assert.strictEqual(
        typeof league.meta.generation,
        typeof plain.meta.generation,
      );

      // The read revalidates while the states stand.
      let etag = league.response.headers.get('etag')!;
      assert.ok(etag, 'the read has a validator');
      let again = await get('League/east', { 'If-None-Match': etag });
      assert.strictEqual(again.response.status, 304);
      assert.strictEqual(again.response.headers.get('etag'), etag);

      // A field becoming due moves no index row. The read says so anyway, and
      // the validator given out before no longer matches. A period an earlier
      // test began is let pass first, or it would refresh the field before it
      // is read.
      await until('no period to be running', async () => {
        await settle(stack);
        return stack.realm.derivedFields.refresher!.timers === 0;
      });
      let active = (await read(stack, 'Player/2')).attributes.active;
      await player(2, { active: !active });
      await settle(stack);
      let due = await get('League/east', { 'If-None-Match': etag });
      assert.strictEqual(due.response.status, 200);
      assert.notStrictEqual(due.response.headers.get('etag'), etag);
      assert.deepEqual(due.meta.annotations.fields.population.derived, {
        pending: true,
        lag: '1500ms',
      });
      await player(2, { active });

      // A failed refresh is named, until one succeeds.
      let home = (await read(stack, 'Team/b')).attributes.league as string;
      let move = async (league: string) => {
        await save(
          stack,
          'Team/b',
          { attributes: { league } },
          { type: 'Team' },
        );
        await settle(stack);
      };
      state.explode = true;
      try {
        await move(home === 'east' ? 'west' : 'east');
        assert.deepEqual(
          (await get('League/east')).meta.annotations.fields.checked.derived,
          {
            pending: false,
            lag: 'immediate',
            error: 'boom',
          },
        );
      } finally {
        state.explode = false;
      }
      await move(home);
      assert.deepEqual(
        (await get('League/east')).meta.annotations.fields.checked.derived,
        {
          pending: false,
          lag: 'immediate',
        },
      );
    });

    test('the status route answers for the realm, and not for one card', async function (assert) {
      assert.deepEqual(
        stack.realm
          .routeDescriptions()
          .filter((route) => route.path === '/_derived-field-status')
          .map((route) => [route.method, route.mimeType, route.aclOnly]),
        [['GET', SupportedMimeType.JSONAPI, true]],
        'read by whoever the ACL lets read the realm',
      );
      let response = await statusOf(stack);
      assert.strictEqual(response.status, 200);
      let { data } = await response.json();
      assert.strictEqual(data.type, 'derived-field-status');
      assert.strictEqual(data.id, stack.realmURL);
      assert.deepEqual(data.attributes, {
        ...(await stack.realm.derivedFields.status()),
        degraded: false,
        refused: (await stack.realm.derivedFieldRules())!.refused,
        unresolved: [],
      });
      assert.strictEqual(
        data.attributes.watches,
        (await watches(stack)).length,
      );
      assert.deepEqual(
        Object.keys(data.attributes.rules).sort(),
        [...(await rulesOf(stack)).keys()].sort(),
      );

      // A field whose last run failed.
      let teamD = (await indexed(stack)).find((r) =>
        r.url.endsWith('Team/d.json'),
      )!;
      state.explode = true;
      try {
        await save(
          stack,
          'Team/d',
          {
            attributes: {
              league: teamD.doc.league === 'east' ? 'west' : 'east',
            },
          },
          { type: 'Team' },
        );
        await settle(stack);
        let whole = (await (await statusOf(stack)).json()).data.attributes;
        assert.strictEqual(whole.errored, 2);
      } finally {
        state.explode = false;
      }
      await save(
        stack,
        'Team/d',
        { attributes: { league: teamD.doc.league } },
        { type: 'Team' },
      );
      await settle(stack);

      // The route answers for the realm whatever card is named: a card's own
      // read says how its fields stand.
      let named = await statusOf(stack, '?url=League/east');
      assert.strictEqual(
        (await named.json()).data.type,
        'derived-field-status',
      );
    });

    test('a field that waits for a read, made due by a write, is behind and not pending everywhere its state is told, until a fresh read; a field refreshed at once is pending until its refresh lands', async function (assert) {
      let fresh = { 'x-boxel-fresh-read': 'true' };
      let rules = [...(await rulesOf(stack)).values()];
      let lazyId = rules.find((rule) => rule.field === 'lazy')!.id;
      let standingsId = rules.find((rule) => rule.field === 'standings')!.id;
      let freshen = async () => {
        for (let league of ['east', 'west']) {
          await bounded(
            stack.realm.derivedFields.readFresh(
              `${stack.realmURL}League/${league}.json`,
            ),
            `the fresh read of ${league}`,
          );
        }
        await until('no period to be running', async () => {
          await settle(stack);
          return stack.realm.derivedFields.refresher!.timers === 0;
        });
      };
      let ruleStatus = async (id: string) =>
        (await (await statusOf(stack)).json()).data.attributes.rules[id];
      let searchLeagues = async () => {
        let page = await bounded(
          stack.realm.searchEntries(
            parseSearchEntryQueryFromPayload({
              filter: {
                'item.on': { module: `${stack.realmURL}cards`, name: 'League' },
              },
              fields: { entry: ['item'] },
            }),
          ),
          'the search over leagues',
        );
        return Object.fromEntries(
          [...page.data, ...(page.included ?? [])]
            .filter((resource: any) => resource.type === 'card')
            .map((card: any) => [
              card.id.slice(stack.realmURL.length),
              card.meta?.annotations?.fields?.lazy?.derived,
            ]),
        );
      };
      await freshen();
      let home = (await read(stack, 'Team/b')).attributes.league as string;
      let move = async (league: string) => {
        await save(
          stack,
          'Team/b',
          { attributes: { league } },
          { type: 'Team' },
        );
        await settle(stack);
      };
      stack.events.length = 0;
      try {
        // Moving a team between leagues makes both leagues' sums due, and
        // only a fresh read refreshes them.
        await move(home === 'east' ? 'west' : 'east');
        assert.true(
          (await watch(stack, 'League/east', 'lazy')).pending,
          'the write made the field due',
        );
        let stale = { pending: false, behind: true, lag: 'on-read' };
        assert.deepEqual(
          (await read(stack, 'League/east')).derived.lazy,
          stale,
          'a card read says it is behind, not pending',
        );
        assert.deepEqual(
          await searchLeagues(),
          { 'League/east': stale, 'League/west': stale },
          'and so does a search page',
        );
        assert.deepEqual(
          await ruleStatus(lazyId),
          {
            watches: 2,
            pending: 0,
            errored: 0,
            behind: 2,
            oldestPending: null,
          },
          'the status route counts both under behind',
        );
        let announced = reloads(stack)
          .map(
            (event) =>
              event.derivedStates?.[`${stack.realmURL}League/east`] as
                | Record<string, unknown>
                | undefined,
          )
          .filter((states) => states?.lazy !== undefined)
          .map((states) => states!.lazy);
        assert.ok(announced.length > 0, 'an event announced the field');
        assert.deepEqual(
          announced,
          announced.map(() => stale),
          'as behind, never as pending',
        );

        // A fresh read refreshes it and clears both.
        let asked = await read(stack, 'League/east', fresh);
        assert.deepEqual(asked.derived.lazy, {
          pending: false,
          lag: 'on-read',
        });
        assert.deepEqual(
          (await read(stack, 'League/east')).derived.lazy,
          { pending: false, lag: 'on-read' },
          'and a plain read after it',
        );
        assert.strictEqual(
          (await ruleStatus(lazyId)).behind,
          1,
          'the league not read is still behind',
        );
        await right(assert, 'League/east', 'lazy');

        // A field the realm refreshes at once is pending while it is due.
        await stack.dbAdapter.execute(
          `UPDATE invalidation_watches SET pending_since = now()
            WHERE owner_url = $1 AND field = 'standings'`,
          { bind: [`${stack.realmURL}League/east.json`] },
        );
        assert.deepEqual(
          (await read(stack, 'League/east')).derived.standings,
          { pending: true, lag: 'immediate' },
          'a field refreshed at once is pending',
        );
        let owed = await ruleStatus(standingsId);
        assert.strictEqual(owed.pending, 1, 'counted as pending');
        assert.strictEqual(owed.behind, 0);
        assert.strictEqual(typeof owed.oldestPending, 'number');
        await bounded(
          stack.realm.derivedFields.refresher!.due([standingsId]),
          'the refresh',
        );
        await settle(stack);
        assert.deepEqual(
          (await read(stack, 'League/east')).derived.standings,
          { pending: false, lag: 'immediate' },
          'and not once its refresh has landed',
        );
        assert.strictEqual((await ruleStatus(standingsId)).pending, 0);
      } finally {
        await move(home);
        await freshen();
      }
    });
  });

  // One changed item of a list concerns the owners keyed by that item, not
  // every owner the list names.
  module('keyed inside a list', function (hooks) {
    let state = { explode: false };
    let runner = transforms(state);
    const realmURL = 'http://127.0.0.1:4461/refresh-lists/';
    let stack = setupStack(hooks, realmURL, true, {
      ...world(realmURL, true),
      transforms: runner,
    });
    let queries: string[] = [];
    let ran = (name: string) =>
      queries
        .filter((q) => q.startsWith(`${name} `))
        .map((q) => q.slice(name.length + 1))
        .sort();
    let match = (id: number, attributes: Record<string, unknown>) =>
      save(stack, `Match/${id}`, { attributes }, { type: 'Match' });
    let allRight = async (assert: Assert) =>
      assert.deepEqual((await compare(stack, runner)).wrong, []);

    hooks.before(async function () {
      let derivedFields = stack.realm.derivedFields;
      derivedFields.transforms = runner;
      derivedFields.refresher!.onQuery = (ruleId, ownerUrl) =>
        queries.push(
          `${ruleId.split('.').pop()} ${ownerUrl
            .slice(stack.realmURL.length)
            .replace(/\.json$/, '')}`,
        );
      await bounded(derivedFields.reconcile(), 'the first reconcile');
      // The realm's start is taken up on its own, and may still be running.
      await settle(stack);
    });
    hooks.beforeEach(function () {
      queries.length = 0;
    });

    test('one changed item refreshes the owner keyed by it and no other owner the list names', async function (assert) {
      let counters = stack.realm.derivedFields.refresher!.counters;
      let asleep = counters.byItems;
      assert.strictEqual(
        (await watch(stack, 'Scorer/2', 'scored')).value,
        10 + 42 + 51,
        'the scorer adds up its own lines to begin with',
      );
      // Match 1 names players 2, 3 and 4. Only player 3's line changes.
      shut(stack);
      await match(1, { lines: [line(2, 10), line(3, 99), line(4, 12)] });
      await settle(stack);
      assert.deepEqual(
        ran('scored'),
        ['Scorer/3'],
        'the one owner whose line it is',
      );
      assert.deepEqual(
        ran('appearances'),
        [],
        'a count reads nothing of the line but its key, which did not move',
      );
      assert.deepEqual(
        ran('rounds'),
        [],
        'nor does a sum over a field outside it',
      );
      assert.true(counters.byItems > asleep, 'the other keys were left asleep');
      await allRight(assert);
      await open(stack);
      await allRight(assert);
    });

    test('an item given to another player, an item added and an item removed refresh the owners gaining and losing one', async function (assert) {
      // Match 2 names players 3, 4 and 5.
      await match(2, { lines: [line(3, 20), line(1, 21), line(5, 22)] });
      await settle(stack);
      assert.deepEqual(ran('scored'), ['Scorer/1', 'Scorer/4']);
      assert.deepEqual(ran('appearances'), ['Scorer/1', 'Scorer/4']);
      await allRight(assert);

      queries.length = 0;
      await match(2, {
        lines: [line(3, 20), line(1, 21), line(5, 22), line(2, 23)],
      });
      await settle(stack);
      assert.deepEqual(ran('scored'), ['Scorer/2']);
      assert.deepEqual(ran('appearances'), ['Scorer/2']);
      await allRight(assert);

      queries.length = 0;
      await match(2, { lines: [line(1, 21), line(5, 22), line(2, 23)] });
      await settle(stack);
      assert.deepEqual(ran('scored'), ['Scorer/3']);
      assert.deepEqual(ran('appearances'), ['Scorer/3']);
      await allRight(assert);
    });

    test('a second item for a player already named refreshes that player alone, and a list reordered refreshes nobody', async function (assert) {
      // Match 3 names players 4, 5 and 1.
      await match(3, {
        lines: [line(4, 30), line(5, 31), line(1, 32), line(5, 7)],
      });
      await settle(stack);
      assert.deepEqual(ran('scored'), ['Scorer/5']);
      await allRight(assert);

      queries.length = 0;
      await match(3, {
        lines: [line(1, 32), line(4, 30), line(5, 31), line(5, 7)],
      });
      await settle(stack);
      assert.deepEqual(
        ran('scored'),
        [],
        'each player holds the lines it held',
      );
      await allRight(assert);
    });

    test('a field outside the list that the rule reads, changed with the list or alone, refreshes every owner the list names', async function (assert) {
      // Match 4 names players 5, 1 and 2. Its season is one part of a key.
      await match(4, {
        season: '2032',
        lines: [line(5, 40), line(1, 41), line(2, 77)],
      });
      await settle(stack);
      assert.deepEqual(ran('scored'), ['Scorer/1', 'Scorer/2', 'Scorer/5']);
      assert.deepEqual(ran('appearances'), [], 'which reads neither change');
      await allRight(assert);

      queries.length = 0;
      await match(4, { round: 40 });
      await settle(stack);
      assert.deepEqual(ran('rounds'), ['Scorer/1', 'Scorer/2', 'Scorer/5']);
      assert.deepEqual(ran('scored'), []);
      await allRight(assert);
    });

    test('a list emptied and filled again refreshes every owner it named or names', async function (assert) {
      // Match 5 names players 1, 2 and 3.
      await match(5, { lines: [] });
      await settle(stack);
      assert.deepEqual(ran('scored'), ['Scorer/1', 'Scorer/2', 'Scorer/3']);
      assert.deepEqual(ran('appearances'), [
        'Scorer/1',
        'Scorer/2',
        'Scorer/3',
      ]);
      await allRight(assert);

      queries.length = 0;
      await match(5, { lines: [line(6, 1)] });
      await settle(stack);
      assert.deepEqual(ran('scored'), ['Scorer/6']);
      assert.deepEqual(ran('appearances'), ['Scorer/6']);
      await allRight(assert);
      await open(stack);
      await allRight(assert);
    });

    test('a write with a field the row patch cannot write is matched at once by the rules that do not read that field, and when its pass lands by the ones that do', async function (assert) {
      // Match 6 names players 2, 3 and 4, and is of another season than
      // the scorers, so its season comes too. A number written as a string
      // has no form the patch can write: the round waits for the pass.
      shut(stack);
      let visits = stack.hold.visits;
      await match(6, {
        season: '2031',
        round: '7',
        lines: [line(2, 60), line(3, 61), line(4, 62)],
      });
      await settle(stack);
      assert.strictEqual(stack.hold.visits, visits, 'no pass has run');
      assert.deepEqual(
        ran('scored'),
        ['Scorer/2', 'Scorer/3', 'Scorer/4'],
        'the rule that reads the season and the lines ran from the patched row',
      );
      assert.deepEqual(
        ran('rounds'),
        [],
        'the rule that reads the round waits for the pass',
      );
      assert.strictEqual(
        (await watch(stack, 'Scorer/2', 'scored')).value,
        await expected(stack, runner, 'Scorer/2', 'scored'),
      );

      queries.length = 0;
      await open(stack);
      assert.deepEqual(
        ran('rounds'),
        ['Scorer/2', 'Scorer/3', 'Scorer/4'],
        'which the rule that reads the round then follows',
      );
      assert.deepEqual(ran('scored'), [], 'and no rule a second time');
      await allRight(assert);
    });

    test('two saves of one list whose patches commit in reverse order refresh the owner of an item only the earlier save changed', async function (assert) {
      // Match 1 names players 2, 3 and 4. The earlier save changes player
      // 2's line, and the later one keeps it and changes player 4's.
      let before = (await row(stack, 'Match/1')).search_doc.lines as Doc[];
      let scores = (changes: Record<string, number>) =>
        before.map((item) => ({
          ...item,
          score: changes[item.player as string] ?? item.score,
        }));
      shut(stack);
      let [earlier, later] = await withheld(stack, async () => {
        await match(1, { lines: scores({ p2: 555 }) });
        await match(1, { lines: scores({ p2: 555, p4: 666 }) });
      });
      // The later write's patch commits first and writes the whole list, so
      // the row moves both lines although the later write itself changed
      // only player 4's. The earlier write's patch then finds the later one
      // on record and writes nothing.
      let derivedFields = stack.realm.derivedFields;
      await bounded(derivedFields.onWrite(later), 'the later write');
      let superseded = await bounded(
        derivedFields.onWrite(earlier),
        'the earlier write',
      );
      assert.strictEqual(superseded.cards[0].row, 'superseded');
      await settle(stack);
      assert.true(
        ran('scored').includes('Scorer/2'),
        'the owner of the line the row moved is refreshed before any pass',
      );
      assert.deepEqual(
        (await compare(stack, runner)).wrong,
        [],
        'every field that is not due is right, with no pass run',
      );
      await open(stack);
      await allRight(assert);
    });

    test('every key the card reaches is taken when the change is not one of items alone', function (assert) {
      let rule = (over: Record<string, unknown> = {}) =>
        ({
          joinKeys: [{ queriedPath: 'lines.player', ownerPath: 'key' }],
          filter: { eq: { 'lines.player': '$this.key' } },
          select: ['lines'],
          readsPaths: ['lines.player', 'lines'],
          ...over,
        }) as unknown as DerivedFieldRule;
      let fact = (over: Partial<ChangeFact> = {}): ChangeFact => ({
        url: 'Match/1.json',
        types: [],
        kind: 'update',
        changed: ['lines'],
        old: { lines: [line(1, 1), line(2, 2)], season: '2031' },
        new: { lines: [line(1, 1), line(2, 3)], season: '2031' },
        ...over,
      });
      assert.deepEqual(changedKeys(rule(), fact()), ['"p2"'], 'items alone');
      assert.deepEqual(
        changedKeys(
          rule({
            joinKeys: [
              { queriedPath: 'lines.player', ownerPath: 'key' },
              { queriedPath: 'season', ownerPath: 'season' },
            ],
          }),
          fact(),
        ),
        ['"p2"\u0001"2031"'],
        'with the part of the key outside the list, which did not change',
      );
      let plain: [string, DerivedFieldRule, ChangeFact][] = [
        ['a create', rule(), fact({ kind: 'create', old: undefined })],
        ['a delete', rule(), fact({ kind: 'delete', new: undefined })],
        ['a change held for its pass', rule(), fact({ oldUnseen: true })],
        [
          'a field outside the list that the rule reads changed too',
          rule({ readsPaths: ['lines.player', 'lines', 'season'] }),
          fact({ changed: ['lines', 'season'] }),
        ],
        [
          'the filter tests something else inside the list',
          rule({
            filter: {
              every: [
                { eq: { 'lines.player': '$this.key' } },
                { range: { 'lines.score': { gt: 1 } } },
              ],
            },
          }),
          fact(),
        ],
        [
          'the filter tests the key a second time',
          rule({
            filter: {
              every: [
                { eq: { 'lines.player': '$this.key' } },
                { not: { eq: { 'lines.player': 'p9' } } },
              ],
            },
          }),
          fact(),
        ],
        [
          'the sort reads the list',
          rule({ sort: { by: 'lines.score', direction: 'desc' } }),
          fact(),
        ],
        [
          'two parts of the key are inside the list',
          rule({
            joinKeys: [
              { queriedPath: 'lines.player', ownerPath: 'key' },
              { queriedPath: 'lines.team', ownerPath: 'team' },
            ],
          }),
          fact(),
        ],
        [
          'the key is a list of plain values',
          rule({ joinKeys: [{ queriedPath: 'lines', ownerPath: 'key' }] }),
          fact({ old: { lines: ['a'] }, new: { lines: ['b'] } }),
        ],
        [
          'the list holds something that is not a compound',
          rule(),
          fact({ new: { lines: [line(1, 1), 'p2'] } }),
        ],
      ];
      for (let [what, lowered, change] of plain) {
        assert.strictEqual(changedKeys(lowered, change), undefined, what);
      }
    });
  });

  module('with derived fields off', function (hooks) {
    let stack = setupStack(
      hooks,
      'http://127.0.0.1:4461/refresh-off/',
      false,
      world('http://127.0.0.1:4461/refresh-off/'),
    );

    test('no watch rows, no queries and no timers', async function (assert) {
      await save(
        stack,
        'Player/1',
        { attributes: { team: 'b' } },
        { type: 'Player', waitForIndex: true },
      );
      await atomic(stack, [
        {
          op: 'add',
          href: 'Player/100.json',
          data: playerDoc({
            name: 'New',
            team: 'a',
            points: 1,
            active: true,
          }),
        },
      ]);
      await open(stack);
      assert.strictEqual(await stack.realm.derivedFieldRules(), undefined);
      assert.deepEqual(await watches(stack), []);
      assert.strictEqual(stack.patchCalls.length, 0, 'no patch, no values');
      let refresher = stack.realm.derivedFields.refresher!;
      assert.strictEqual(refresher.counters.queries, 0);
      assert.strictEqual(refresher.counters.refreshes, 0);
      assert.strictEqual(refresher.timers, 0);
      let row = (await indexed(stack)).find((r) =>
        r.url.endsWith('Team/a.json'),
      )!;
      assert.strictEqual(row.doc.players, undefined, 'nothing was filled');
    });
    test('a save sends the one event its index pass sends, a read ignores the fresh header, and there is no status', async function (assert) {
      stack.events.length = 0;
      await saveAs(stack, 'instance:off', 'Player/2', { points: 77 });
      await open(stack);
      let sent = reloads(stack);
      assert.strictEqual(sent.length, 1, 'the pass, and nothing else');
      assert.deepEqual(sent[0].invalidations, [`${stack.realmURL}Player/2`]);
      assert.strictEqual(sent[0].clientRequestId, 'instance:off');
      assert.strictEqual(stack.patchCalls.length, 0);

      let { attributes } = await read(stack, 'League/east', {
        'x-boxel-fresh-read': 'true',
      });
      assert.strictEqual(attributes.lazy, undefined);
      assert.deepEqual(await watches(stack), []);
      assert.strictEqual(
        stack.realm.derivedFields.refresher!.counters.queries,
        0,
      );

      let document = await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}League/east`, {
            headers: { Accept: SupportedMimeType.CardJson },
          }),
        ),
        'the GET to answer',
      );
      assert.false(
        'annotations' in (await document!.json()).data.meta,
        'a read carries no field states',
      );

      assert.strictEqual((await statusOf(stack)).status, 404);
      assert.strictEqual(
        (await statusOf(stack, '?url=League/east')).status,
        404,
      );
    });

    test("a writer's read waits for the write's index pass", async function (assert) {
      let auth = signedIn(stack);
      shut(stack);
      await saveAs(
        stack,
        'instance:off-gate',
        'Player/3',
        { points: 55 },
        auth,
      );
      let reading = read(stack, 'Player/3', auth);
      assert.true(await stillRunningAfter(reading, 750), 'the read is held');
      await open(stack);
      assert.strictEqual((await reading).attributes.points, 55);
    });
  });

  // Fields that wait for a read, and the one only such a field reads, stay
  // due until something reads them.
  const waitsForRead = (w: Watch) => w.field === 'lazy' || w.field === 'quiet';

  // Waits for the period fields, then checks that every field is right and
  // that nothing which refreshes at once or by its period is left due.
  async function allCurrent(
    stack: Stack,
    runner: TransformRunner,
    assert: Assert,
    when: string,
  ) {
    await until(`the period fields to be current ${when}`, async () => {
      await settle(stack);
      return (await watches(stack)).every(
        (w) => w.field !== 'population' || !w.pending,
      );
    });
    let result = await compare(stack, runner);
    assert.deepEqual(result.wrong, [], `every field is right ${when}`);
    assert.deepEqual(
      result.pending.filter((w) => !waitsForRead(w)),
      [],
      `nothing that refreshes at once or by its period is left due ${when}`,
    );
    return result;
  }

  // Puts a card's file in the realm's directory without telling the realm.
  function cardOnDisk(
    stack: Stack,
    path: string,
    type: string,
    attributes: Record<string, unknown>,
  ) {
    mkdirSync(join(stack.realm.dir!, path, '..'), { recursive: true });
    writeFileSync(
      join(stack.realm.dir!, path),
      JSON.stringify({
        data: {
          type: 'card',
          attributes,
          meta: { adoptsFrom: { module: rri('../cards'), name: type } },
        },
      }),
    );
  }

  // An index pass of files nothing wrote through the realm, as the file
  // watcher starts one, waited for along with what the refresher does about it.
  async function passOf(
    stack: Stack,
    paths: string[],
    opts?: { delete: true },
  ): Promise<void> {
    for (let path of paths) {
      // The watcher drops what the realm cached of the file before it starts
      // the pass.
      stack.realm.invalidateCache(path);
    }
    await bounded(
      stack.realm.realmIndexUpdater.update(
        paths.map((path) => new URL(`${stack.realmURL}${path}`)),
        opts,
      ),
      'the pass to land',
    );
    await settle(stack);
  }

  // The world above with one derived field the rules refuse: its lag is not one.
  function worldWithRefusal(realmURL: string): World {
    let made = world(realmURL);
    let league = made.byName.League;
    return {
      ...made,
      byName: {
        ...made.byName,
        League: withDerived(
          {
            ...league,
            fields: { ...league.fields, missing: 'missing' },
            fieldDefs: { ...league.fieldDefs, missing: number() },
          },
          { missing: { query: { type: 'Player' }, lag: 'soon' } },
        ),
      },
    };
  }

  // The refused rules `_indexing-errors` answers with, as `<field> <code>`.
  async function refusals(stack: Stack): Promise<string[]> {
    let response = await bounded(
      stack.realm.handle(
        new Request(`${stack.realmURL}_indexing-errors`, {
          headers: { Accept: SupportedMimeType.JSONAPI },
        }),
      ),
      'the indexing errors to answer',
    );
    return ((await response!.json()).data as any[])
      .filter((finding) => finding.type === 'derived-field-refused')
      .map((f) => `${f.attributes.field} ${f.attributes.code}`);
  }

  async function moduleRows(stack: Stack): Promise<number> {
    let [found] = (await stack.dbAdapter.execute(
      `SELECT count(*)::int AS n FROM modules WHERE resolved_realm_url = $1`,
      { bind: [stack.realmURL] },
    )) as { n: number }[];
    return found.n;
  }

  // A realm that is indexed and never written to: nothing but the index pass
  // landing tells the refresher there is anything to fill. No definition is cached
  // anywhere: the lookup answers when it is asked, as the real one does, and
  // the rules are found from the types the index lists.
  module('with no write', function (hooks) {
    let runner = transforms({ explode: false });
    let stack = setupStack(hooks, 'http://127.0.0.1:4461/refresh-idle/', true, {
      ...worldWithRefusal('http://127.0.0.1:4461/refresh-idle/'),
      transforms: runner,
    });
    let queries = 0;
    let current = (assert: Assert, when: string) =>
      allCurrent(stack, runner, assert, when);
    let onDisk = (path: string, attributes: Record<string, unknown>) =>
      cardOnDisk(stack, path, 'Player', attributes);
    let reindexed = (paths: string[], opts?: { delete: true }) =>
      passOf(stack, paths, opts);

    hooks.before(function () {
      stack.realm.derivedFields.refresher!.onQuery = () => queries++;
    });

    test('a realm built from files has every field filled once its first index has landed', async function (assert) {
      await open(stack);
      let all = await watches(stack);
      assert.strictEqual(
        all.length,
        4 * 6 + 2 * 4,
        'every owner has its watches',
      );
      let result = await current(assert, 'with no write made');
      assert.true(result.compared >= 26, `${result.compared} fields compared`);
      assert.strictEqual((await value('Team/a', 'players')) as number, 6);
      assert.strictEqual((await stack.realm.derivedFields.status()).errored, 0);
      assert.strictEqual(await moduleRows(stack), 0, 'no module was cached');
      assert.deepEqual(
        await refusals(stack),
        ['missing bad-lag'],
        'the refused rule is reported',
      );
    });

    test('a landing that changes nothing runs no search', async function (assert) {
      await current(assert, 'before');
      let before = queries;
      await bounded(stack.realm.derivedFields.indexLanded(), 'the reconcile');
      await settle(stack);
      assert.strictEqual(queries, before, 'no owner was queried');
    });

    test('a full reindex keeps the values and leaves nothing due', async function (assert) {
      let kept = (await watches(stack)).map((w) => [
        w.owner_url,
        w.field,
        w.value,
      ]);
      let before = queries;
      await bounded(stack.realm.reindex(), 'the reindex');
      await open(stack);
      await current(assert, 'after a reindex');
      assert.deepEqual(
        (await watches(stack)).map((w) => [w.owner_url, w.field, w.value]),
        kept,
        'every value is what it was',
      );
      let line = `# DERIVED FIELDS reindex of a realm with values: ${queries - before} refresh queries for ${kept.length} watches`;
      console.log(line);
      assert.ok(true, line);

      // A reindex that finds a file changed moves the owners that read it.
      let players = (await value('Team/c', 'players')) as number;
      onDisk('Player/2.json', {
        name: 'Player 2',
        team: 'c',
        points: 20,
        active: true,
      });
      stack.realm.invalidateCache('Player/2.json');
      await bounded(stack.realm.reindex(), 'the second reindex');
      await open(stack);
      assert.strictEqual(
        (await row(stack, 'Player/2')).search_doc.team,
        'c',
        'the reindex read the changed file',
      );
      assert.strictEqual(await value('Team/c', 'players'), players + 1);
      await current(assert, 'after a reindex that found a changed file');
    });

    test('a card changed, added and removed on disk moves the owners that read it', async function (assert) {
      let players = {
        a: (await value('Team/a', 'players')) as number,
        b: (await value('Team/b', 'players')) as number,
      };
      // Player 1 moves from team a to team b.
      onDisk('Player/1.json', {
        name: 'Player 1',
        team: 'b',
        points: 10,
        active: true,
      });
      await reindexed(['Player/1.json']);
      assert.strictEqual(await value('Team/a', 'players'), players.a - 1);
      assert.strictEqual(await value('Team/b', 'players'), players.b + 1);
      await current(assert, 'after a file changed');

      onDisk('Player/200.json', {
        name: 'From disk',
        team: 'a',
        points: 77,
        active: true,
      });
      await reindexed(['Player/200.json']);
      assert.strictEqual(await value('Team/a', 'players'), players.a);
      await current(assert, 'after a file was added');

      rmSync(join(stack.realm.dir!, 'Player/200.json'));
      await reindexed(['Player/200.json'], { delete: true });
      assert.strictEqual(await value('Team/a', 'players'), players.a - 1);
      await current(assert, 'after a file was removed');
    });

    test('an owner whose key changed on disk is followed', async function (assert) {
      cardOnDisk(stack, 'Team/d.json', 'Team', {
        key: 'nobody',
        league: 'west',
      });
      await reindexed(['Team/d.json']);
      assert.strictEqual(await value('Team/d', 'players'), 0);
      await current(assert, 'after an owner changed on disk');
    });

    test('an owner removed on disk loses its watches, and the fields that read it are right', async function (assert) {
      let ofTeamC = async () =>
        (await watches(stack)).filter((w) =>
          w.owner_url.endsWith('Team/c.json'),
        );
      assert.strictEqual((await ofTeamC()).length, 6);
      let standings = (await value('League/west', 'standings')) as unknown[];
      rmSync(join(stack.realm.dir!, 'Team/c.json'));
      await reindexed(['Team/c.json'], { delete: true });
      assert.deepEqual(await ofTeamC(), [], 'its watches went with its row');
      assert.strictEqual(
        ((await value('League/west', 'standings')) as unknown[]).length,
        standings.length - 1,
        'the league that listed it no longer does',
      );
      let result = await current(assert, 'after an owner was removed on disk');
      assert.strictEqual(result.compared + result.pending.length, 26);

      // Put back, it gets its watches again and they are filled.
      cardOnDisk(stack, 'Team/c.json', 'Team', { key: 'c', league: 'west' });
      await reindexed(['Team/c.json']);
      assert.strictEqual((await ofTeamC()).length, 6);
      await current(assert, 'after it was put back');
      assert.strictEqual(
        ((await value('League/west', 'standings')) as unknown[]).length,
        standings.length,
      );
    });

    function value(id: string, name: string) {
      return watch(stack, id, name).then((w) => w.value);
    }
  });

  // The definitions cannot be had when the first index lands: the lookup fails
  // as it does while a module is still being rendered. The rules are looked for
  // again, and the fields are filled when they are found, with no write made.
  module('with definitions that come late', function (hooks) {
    let runner = transforms({ explode: false });
    let ready = { yet: false };
    let stack = setupStack(hooks, 'http://127.0.0.1:4461/refresh-late/', true, {
      ...worldWithRefusal('http://127.0.0.1:4461/refresh-late/'),
      transforms: runner,
      available: () => ready.yet,
    });

    test('fields are filled once the definitions can be had', async function (assert) {
      await open(stack);
      assert.deepEqual(await watches(stack), [], 'no rule is known yet');
      assert.deepEqual(await refusals(stack), []);
      let status = (await (await statusOf(stack)).json()).data.attributes;
      assert.deepEqual(status.rules, {});
      assert.true(
        (status.unresolved as { type: string }[]).some(
          (u) => u.type === `${stack.realmURL}cards/Team`,
        ),
        'the status names the types it could not look up',
      );

      ready.yet = true;
      await until('the rules to be found and the fields filled', async () => {
        await settle(stack);
        return (await watches(stack)).length === 4 * 6 + 2 * 4;
      });
      let result = await allCurrent(
        stack,
        runner,
        assert,
        'with no write made',
      );
      assert.true(result.compared >= 26, `${result.compared} fields compared`);
      assert.deepEqual(await refusals(stack), ['missing bad-lag']);
      assert.strictEqual(await moduleRows(stack), 0, 'no module was cached');
      let after = (await (await statusOf(stack)).json()).data.attributes;
      assert.deepEqual(
        (after.unresolved as { type: string }[]).filter((u) =>
          u.type.startsWith(stack.realmURL),
        ),
        [],
      );
    });
  });

  // Two realm server processes refreshing one realm: two refreshers, each with
  // its own refresher, over the same tables. Nothing orders a mark made by one
  // against a refresh running in the other, so only what the watch rows record
  // keeps a mark that arrives while a refresh is reading.
  module('two refreshers', function (hooks) {
    let runner = transforms({ explode: false });
    let stack = setupStack(hooks, 'http://127.0.0.1:4461/refresh-two/', true, {
      ...world('http://127.0.0.1:4461/refresh-two/'),
      transforms: runner,
    });

    test('a mark that arrives while another refresher is reading is not cleared by it', async function (assert) {
      await open(stack);
      let before = await watch(stack, 'Team/a', 'players');
      let players = before.value as number;
      // The search that counts team a's players, which each refresher below
      // holds once.
      let counts = (query: Query) =>
        query.page?.size === 0 &&
        JSON.stringify(query.filter).includes('"team":"a"');
      let gate = () => {
        let open!: () => void;
        let reached!: () => void;
        return {
          opened: new Promise<void>((resolve) => (open = resolve)),
          reached: new Promise<void>((resolve) => (reached = resolve)),
          open: () => open(),
          arrive: () => reached(),
          used: false,
        };
      };
      let one = gate();
      let two = gate();
      // The first reads the index and then holds what it read. The second
      // waits before it reads.
      let first = replica(stack, {
        search: async (query, real) => {
          let found = await real(query);
          if (counts(query) && !one.used) {
            one.used = true;
            one.arrive();
            await one.opened;
          }
          return found;
        },
      });
      let second = replica(stack, {
        search: async (query, real) => {
          if (counts(query) && !two.used) {
            two.used = true;
            two.arrive();
            await two.opened;
          }
          return await real(query);
        },
      });
      let target = first;
      let restore = route(stack, () => target);
      try {
        // The first refresher counts team a with player 1 gone, and holds it.
        await save(
          stack,
          'Player/1',
          { attributes: { team: 'nobody' } },
          { type: 'Player' },
        );
        await bounded(one.reached, 'the first refresher to read');
        let noted = await stamp(stack, 'Team/a', 'players');

        // Another save takes player 2 out of team a. The second refresher
        // marks team a and has not read yet.
        target = second;
        await save(
          stack,
          'Player/2',
          { attributes: { team: 'nobody' } },
          { type: 'Player' },
        );
        await bounded(two.reached, 'the second refresher to mark');
        assert.true(
          (await stamp(stack, 'Team/a', 'players')) > noted,
          'the second mark carries a later generation',
        );

        // The first refresher stores what it read, which is one too many now.
        one.open();
        await bounded(first.settled(), 'the first refresher to settle');
        let stale = await watch(stack, 'Team/a', 'players');
        assert.strictEqual(
          stale.value,
          players - 1,
          'the older read is stored',
        );
        assert.true(stale.pending, 'and the mark that arrived since is kept');

        // The second refresher reads and leaves it right.
        two.open();
        await bounded(second.settled(), 'the second refresher to settle');
        let fresh = await watch(stack, 'Team/a', 'players');
        assert.strictEqual(fresh.value, players - 2);
        assert.false(fresh.pending);
      } finally {
        one.open();
        two.open();
        restore();
        first.refresher?.stop();
        second.refresher?.stop();
      }
      await open(stack);
      await allCurrent(stack, runner, assert, 'after both');
    });

    // A refresher's value commit and the other's mark, for a change that
    // reaches the same two owners, take the same two watch rows at once. The
    // commit lists its values in the order their refreshes finished, here
    // Team/d before Team/a, and the mark, for a player who moved from team d
    // to team a, finds its rows in the order the table gives them, Team/a
    // first. Each statement takes the rows one after the other, and in
    // opposite orders the two deadlock. The commit's transaction is run again;
    // the mark is a statement of its own and is not, so the change it was for
    // is lost and both teams keep values computed without it. A third
    // transaction holds Team/d's row, so that the commit waits for it holding
    // nothing and the mark takes Team/a and waits for it too; when it lets go
    // the commit takes Team/d and asks for Team/a.
    test('a value commit and a mark that take the same two watch rows at once both land', async function (assert) {
      await open(stack);
      let { realmURL, dbAdapter } = stack;
      let field = 'total';
      let ownerOf = (team: string) => `${realmURL}Team/${team}.json`;
      let rows = (await dbAdapter.execute(
        `SELECT owner_url, rule_id, fingerprint, key_value, value,
              marked_generation::int AS marked_generation
         FROM invalidation_watches
        WHERE owner_url = ANY($1) AND field = $2 ORDER BY owner_url`,
        { bind: [[ownerOf('a'), ownerOf('d')], field] },
      )) as {
        owner_url: string;
        rule_id: string;
        fingerprint: string;
        key_value: string;
        value: unknown;
        marked_generation: number | null;
      }[];
      assert.strictEqual(rows.length, 2, 'teams a and d each watch the field');
      let [generation] = (await dbAdapter.execute(
        `SELECT current_generation::int AS g FROM realm_generations
        WHERE realm_url = $1`,
        { bind: [realmURL] },
      )) as { g: number }[];
      let values: FilledValue[] = rows.map((w) => ({
        ownerUrl: w.owner_url,
        field,
        ruleId: w.rule_id,
        fingerprint: w.fingerprint,
        keyValue: w.key_value,
        value: w.value,
        computedGeneration: generation.g + 1,
        noted: w.marked_generation,
      }));
      let waiting = async () =>
        Number(
          (
            (await dbAdapter.execute(
              `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`,
            )) as { n: number }[]
          )[0].n,
        );
      let let_go!: () => void;
      let letGo = new Promise<void>((resolve) => (let_go = resolve));
      let holding!: () => void;
      let held = new Promise<void>((resolve) => (holding = resolve));
      let holder = dbAdapter.withConnection(async (query) => {
        await query(['BEGIN']);
        await query([
          `SELECT 1 FROM invalidation_watches WHERE field = 'total' AND owner_url =`,
          param(ownerOf('d')),
          'FOR UPDATE',
        ]);
        holding();
        await letGo;
        await query(['COMMIT']);
      });
      await bounded(held, 'the third transaction to hold Team/d');
      // The value commit, as `storeFilled` runs it: in its own transaction.
      let storing = dbAdapter.withConnection(async (query) => {
        await query(['BEGIN']);
        let run = async (expression: Parameters<typeof query>[0]) =>
          (await query(expression)) as Record<string, unknown>[];
        let stored = await storeValues(run, realmURL, [...values].reverse());
        await query(['COMMIT']);
        return stored;
      });
      storing.catch(() => undefined);
      await until(
        'the value commit to wait',
        async () => (await waiting()) >= 1,
      );
      // The mark, as a refresher's match runs it: one statement.
      let marking = markKeys(runOn(dbAdapter), realmURL, rows[0].rule_id, [
        rows[1].key_value,
        rows[0].key_value,
      ]);
      marking.catch(() => undefined);
      await until('the mark to wait', async () => (await waiting()) >= 2);
      let_go();
      await bounded(holder, 'the third transaction to commit');
      let [stored, marked] = await Promise.allSettled([
        bounded(storing, 'the value commit'),
        bounded(marking, 'the mark'),
      ]);
      assert.strictEqual(
        stored.status,
        'fulfilled',
        `the value commit lands${stored.status === 'rejected' ? `: ${stored.reason}` : ''}`,
      );
      assert.strictEqual(
        marked.status,
        'fulfilled',
        `the mark lands${marked.status === 'rejected' ? `: ${marked.reason}` : ''}`,
      );
      if (marked.status === 'fulfilled') {
        assert.strictEqual(marked.value.marked, 2, 'both owners are marked');
      }
      for (let team of ['a', 'd']) {
        assert.true(
          (await watch(stack, `Team/${team}`, field)).pending,
          `Team/${team}.${field} is due after the mark`,
        );
      }
      await open(stack);
    });

    test('interleaved saves through two refreshers that queue nothing end equal to a from-scratch recompute', async function (assert) {
      assert.timeout(5 * 60 * 1000);
      await open(stack);
      let own = stack.realm.derivedFields;
      let other = replica(stack);
      // Neither queues its steps, so drains overlap inside each as well as
      // across the two.
      own.refresher!.serial = false;
      other.refresher!.serial = false;
      let turn = 0;
      let restore = route(stack, () => (turn++ % 2 === 0 ? own : other));
      let script = randomWrites(stack);
      console.log(`# DERIVED FIELDS two refreshers seed ${script.seed}`);
      let settleBoth = async () => {
        await bounded(other.settled(), 'the other refresher to settle');
        await settle(stack);
        await bounded(other.settled(), 'the other refresher to settle');
      };
      const BURSTS = 40;
      let written = 0;
      try {
        for (let burst = 0; burst < BURSTS; burst++) {
          // Three writes at once, to three different cards.
          let writes: ReturnType<typeof script.next>[] = [];
          while (writes.length < 3) {
            let write = script.next();
            if (!writes.some((w) => w.card === write.card)) {
              writes.push(write);
            }
          }
          written += writes.length;
          await Promise.all(writes.map((write) => write.run()));
          // Most bursts are not waited for, so the next lands on top of this
          // one's refreshes.
          if (burst % 4 === 3) {
            await settleBoth();
          }
          if (burst % 10 === 9) {
            await open(stack);
            await settleBoth();
            let result = await compare(stack, runner);
            assert.deepEqual(
              result.wrong,
              [],
              `after ${burst + 1} bursts (seed ${script.seed})`,
            );
          }
        }
        await open(stack);
        await settleBoth();
        // Each refresher's period timer is its own.
        await until('the period fields to be current', async () => {
          await settleBoth();
          return (await watches(stack)).every(
            (w) => w.field !== 'population' || !w.pending,
          );
        });
        let result = await compare(stack, runner);
        assert.deepEqual(result.wrong, [], 'every field is right at the end');
        assert.deepEqual(
          result.pending.filter((w) => !waitsForRead(w)),
          [],
          'nothing that refreshes at once or by its period is left due',
        );
        let a = own.refresher!.counters;
        let b = other.refresher!.counters;
        let line = `# DERIVED FIELDS two refreshers: seed ${script.seed}, ${written} writes in ${BURSTS} bursts ${JSON.stringify(script.counts)}; refresh queries ${a.queries} and ${b.queries}, values stored ${a.stored} and ${b.stored}; ${result.compared} fields compared at the end`;
        console.log(line);
        assert.ok(true, line);
      } finally {
        restore();
        own.refresher!.serial = true;
        other.refresher?.stop();
      }
    });
  });

  // The generation a watch's last mark was stamped with.
  async function stamp(
    stack: Stack,
    id: string,
    name: string,
  ): Promise<number> {
    let [found] = (await stack.dbAdapter.execute(
      `SELECT COALESCE(marked_generation, 0)::int AS stamp FROM invalidation_watches
      WHERE owner_url = $1 AND field = $2`,
      { bind: [`${stack.realmURL}${id}.json`, name] },
    )) as { stamp: number }[];
    return found.stamp;
  }

  // The realm's refresher stops in the middle of its work, as its process
  // stopping would, and another takes over. What the first one held in memory
  // (changes waiting for an index pass, a period's timer) is found again from
  // the watch rows and the index.
  // An index pass that peers keep making stale runs out of validation rounds
  // and commits the rows it has anyway, with a follow-up job to re-index what
  // was left. One of those rows can be older than the row a later write's
  // patch put in: committed, a refresh read the older row and stored a value
  // from it, and the follow-up that put the row right was told to nobody, so
  // the value stayed wrong. Now such a commit keeps the newer live row, and
  // the follow-up's landing makes due the fields that read what it indexed.
  module('a stale commit', function (hooks) {
    let runner = transforms({ explode: false });
    let realmURL = 'http://127.0.0.1:4461/refresh-stale/';
    let stack = setupStack(hooks, realmURL, true, {
      ...world(realmURL),
      transforms: runner,
    });

    test('a pass out of validation rounds keeps the row a later patch put in, and its follow-up makes due the fields that read what it indexed', async function (assert) {
      await open(stack);
      await allCurrent(stack, runner, assert, 'to begin with');
      let target = `${realmURL}Player/7.json`;
      let points = async () => (await row(stack, 'Player/7')).search_doc.points;
      let active = async () =>
        (await watch(stack, 'Team/b', 'activePoints')).value as number;
      let [{ last }] = (await stack.dbAdapter.execute(
        `SELECT COALESCE(max(id), 0)::int AS last FROM jobs`,
      )) as { last: number }[];

      // The first write's pass of Player/7 is held before each try of its
      // commit: its first, and the one after each of its validation rounds.
      let gates = [0, 1, 2, 3].map(() => {
        let open!: () => void;
        let arrive!: () => void;
        return {
          used: false,
          opened: new Promise<void>((resolve) => (open = resolve)),
          reached: new Promise<void>((resolve) => (arrive = resolve)),
          open: () => open(),
          arrive: () => arrive(),
        };
      });
      let restore = setPauseHook(async (point, info) => {
        if (point !== 'index.commit' || !info.urls?.includes(target)) {
          return;
        }
        let gate = gates[info.round ?? 0];
        if (!gate || gate.used) {
          return;
        }
        gate.used = true;
        gate.arrive();
        await gate.opened;
      });
      let write = (n: number) =>
        save(
          stack,
          'Player/7',
          { attributes: { points: n } },
          { type: 'Player' },
        );
      try {
        await write(100);
        await bounded(gates[0].reached, 'the pass to read Player/7 at 100');
        // Before each try another write to the card is patched in and its
        // owners refreshed, so the try finds the pass stale. The third round
        // reads the card at 400, and the write after it puts in 500.
        for (let round = 0; round < 4; round++) {
          await write(200 + 100 * round);
          await settle(stack);
          assert.strictEqual(await points(), 200 + 100 * round);
          if (round === 3) {
            // The passes queued behind this one, and its follow-up, are held,
            // so the stale row stays in the index until the test lets them go.
            shut(stack);
          }
          gates[round].open();
          if (round < 3) {
            await bounded(gates[round + 1].reached, `round ${round + 1}`);
          }
        }
        assert.strictEqual(await active(), 500 + 8 + 9 + 10 + 11);

        // Out of rounds, the pass commits with a follow-up job for Player/7,
        // and leaves the card at the row the last write's patch put in rather
        // than put back the 400 its last round read.
        let followUp: { id: number } | undefined;
        await until('the pass to commit', async () => {
          [followUp] = (await stack.dbAdapter.execute(
            `SELECT id::int AS id FROM jobs
            WHERE id > $1 AND job_type = 'incremental-index'
              AND args -> 'coalescedCallers' = '[]'::jsonb`,
            { bind: [last] },
          )) as { id: number }[];
          return followUp !== undefined;
        });
        assert.strictEqual(await points(), 500, 'the newer row is kept');

        // Another player of team b scores, so the team's fields are refreshed
        // against the index as it now stands.
        await save(
          stack,
          'Player/8',
          { attributes: { points: 80 } },
          { type: 'Player' },
        );
        // Not `settle`: that waits for the follow-up, which is held.
        await until(
          'the team to be refreshed',
          async () => (await active()) === 500 + 80 + 9 + 10 + 11,
        );

        // Player/7 changes on disk with no write through the realm, so only
        // the held passes read it: the follow-up, which no write announces,
        // and the writes' own pass, which the refresher is not told of because their
        // patches already were.
        cardOnDisk(stack, 'Player/7.json', 'Player', {
          name: 'Player 7',
          team: 'b',
          points: 700,
          active: true,
        });
        stack.realm.invalidateCache('Player/7.json');
        await open(stack);
        await until('the follow-up job to finish', async () => {
          let [job] = (await stack.dbAdapter.execute(
            `SELECT status FROM jobs WHERE id = $1`,
            { bind: [followUp!.id] },
          )) as { status: string }[];
          return job?.status !== 'unfulfilled';
        });
        await open(stack);
        assert.strictEqual(
          await points(),
          700,
          'the follow-up indexed the card',
        );
        assert.strictEqual(
          await active(),
          700 + 80 + 9 + 10 + 11,
          'the fields that read it follow the follow-up',
        );
        await allCurrent(stack, runner, assert, 'at the end');
      } finally {
        restore();
        for (let gate of gates) {
          gate.open();
        }
        await open(stack);
      }
    });

    // A mark is one statement. One that fails for a reason other than a
    // deadlock, which the statement retries itself, used to end the step that
    // took the change, and nothing marked the fields later.
    test('a change whose mark fails is matched again, and the fields that read it are right', async function (assert) {
      await open(stack);
      await allCurrent(stack, runner, assert, 'to begin with');
      let failures = 0;
      let restore = setPauseHook((point, info) => {
        if (
          point === 'db.statement' &&
          failures === 0 &&
          info.statement?.includes('UPDATE invalidation_watches w SET')
        ) {
          failures++;
          throw new Error('the connection was lost');
        }
      });
      try {
        await save(
          stack,
          'Player/9',
          { attributes: { points: 900 } },
          { type: 'Player' },
        );
        await until('the change to be matched again', async () => {
          await settle(stack);
          return (
            (await watch(stack, 'Team/b', 'activePoints')).value ===
            (await expected(stack, runner, 'Team/b', 'activePoints'))
          );
        });
      } finally {
        restore();
      }
      assert.strictEqual(failures, 1, 'a mark failed');
      assert.strictEqual(
        stack.realm.derivedFields.refresher!.owed,
        0,
        'none is owed',
      );
      await allCurrent(stack, runner, assert, 'at the end');
    });
  });

  module('a restart', function (hooks) {
    let runner = transforms({ explode: false });
    let stack = setupStack(
      hooks,
      'http://127.0.0.1:4461/refresh-restart/',
      true,
      {
        ...world('http://127.0.0.1:4461/refresh-restart/'),
        transforms: runner,
      },
    );
    let value = (id: string, name: string) =>
      watch(stack, id, name).then((w) => w.value);

    test('a refresher that stops while holding a change for its index pass does not lose it', async function (assert) {
      await open(stack);
      await allCurrent(stack, runner, assert, 'to begin with');
      let before = {
        activePoints: (await value('Team/a', 'activePoints')) as number,
        population: (await value('League/east', 'population')) as number,
      };

      // No pass can land. A number written as a string is a change the row
      // patch cannot write, so the fields that read it are held for the card's
      // pass. A second save marks the fields that wait for their period.
      shut(stack);
      await save(
        stack,
        'Player/3',
        { attributes: { points: 'none' } },
        { type: 'Player' },
      );
      await save(
        stack,
        'Player/8',
        { attributes: { active: false } },
        { type: 'Player' },
      );
      await until('the writes to reach the refresher', async () => {
        await settle(stack);
        return (await watch(stack, 'League/east', 'population')).pending;
      });
      assert.strictEqual(
        await value('Team/a', 'activePoints'),
        before.activePoints,
        'held: the index still shows the points',
      );

      // The refresher stops with that in hand, and another starts as a realm's
      // does when its process comes up.
      let stopped = stack.realm.derivedFields;
      stack.realm.stopDerivedFields();
      let started = stack.realm.derivedFields;
      assert.notStrictEqual(started, stopped, 'a new refresher');
      started.transforms = runner;
      void started.indexLanded();

      await open(stack);
      await until('the new refresher to pick up what was held', async () => {
        await settle(stack);
        return (
          (await value('Team/a', 'activePoints')) === before.activePoints - 30
        );
      });
      await allCurrent(stack, runner, assert, 'after the restart');
      assert.strictEqual(
        await value('League/east', 'population'),
        before.population - 1,
        'the period field that was due when the first one stopped ran',
      );
      assert.strictEqual(stopped.refresher!.timers, 0);
    });
  });

  // A scripted run of random saves, moves, creates, deletes and team changes,
  // and with `lists` of writes to the matches and their scorers.
  // The seed is printed by its callers, and `DERIVED_FIELD_ORACLE_SEED` sets it, so a
  // failing run can be run again. Each write is decided when it is asked for
  // and made when it is run, so a caller can run several at once.
  function randomWrites(stack: Stack, lists = false) {
    let seed = Number(process.env.DERIVED_FIELD_ORACLE_SEED ?? 20261123);
    let firstSeed = seed;
    let random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
    let teams = ['a', 'b', 'c', 'd', 'nobody'];
    let leagues = ['east', 'west'];
    let players = Array.from({ length: 24 }, (_, i) => i + 1);
    let next = 100;
    let counts = { save: 0, move: 0, create: 0, delete: 0, team: 0, match: 0 };
    // Each match's lines as last written, so a write can change one item.
    let matches = new Map<number, ReturnType<typeof line>[]>(
      Array.from({ length: 6 }, (_, i) => i + 1).map((n) => [
        n,
        [0, 1, 2].map((k) => line(((n + k) % 5) + 1, n * 10 + k)),
      ]),
    );
    let nextMatch = 100;
    let matchDoc = (attributes: Record<string, unknown>) => ({
      type: 'card',
      attributes,
      meta: { adoptsFrom: { module: rri('../cards'), name: 'Match' } },
    });
    // A write to a match or to a scorer: one item of the list changed, given
    // to another player, added or removed, the list emptied, a field outside
    // it changed with or without the list, a match made or removed, a scorer
    // given another key.
    let matchWrite = () => {
      counts.match++;
      let ids = [...matches.keys()];
      let id = pick(ids);
      let lines = matches.get(id)!.map((item) => ({ ...item }));
      let player = () => 1 + Math.floor(random() * 6);
      let roll = random();
      let patch = (attributes: Record<string, unknown>) => ({
        card: `Match/${id}`,
        kind: 'match' as const,
        timed: true,
        run: () =>
          save(stack, `Match/${id}`, { attributes }, { type: 'Match' }),
      });
      if (roll < 0.35 && lines.length > 0) {
        pick(lines).score = Math.floor(random() * 90);
      } else if (roll < 0.5 && lines.length > 0) {
        let item = pick(lines);
        Object.assign(item, line(player(), item.score));
      } else if (roll < 0.6) {
        lines.push(line(player(), Math.floor(random() * 90)));
      } else if (roll < 0.68 && lines.length > 0) {
        lines.splice(Math.floor(random() * lines.length), 1);
      } else if (roll < 0.72) {
        lines = [];
      } else if (roll < 0.8) {
        // A field outside the list, alone or with one item changed too.
        let attributes: Record<string, unknown> =
          random() < 0.5
            ? { season: pick(['2031', '2032']) }
            : { round: Math.floor(random() * 50) };
        if (random() < 0.5 && lines.length > 0) {
          pick(lines).score = Math.floor(random() * 90);
          matches.set(id, lines);
          attributes.lines = lines;
        }
        return patch(attributes);
      } else if (roll < 0.87) {
        let made = nextMatch++;
        let fresh = [line(player(), 5), line(player(), 6)];
        matches.set(made, fresh);
        let data = matchDoc({
          season: pick(['2031', '2032']),
          round: made,
          lines: fresh,
        });
        return {
          card: `Match/${made}`,
          kind: 'match' as const,
          timed: true,
          run: () =>
            atomic(stack, [{ op: 'add', href: `Match/${made}.json`, data }]),
        };
      } else if (roll < 0.92 && ids.length > 3) {
        matches.delete(id);
        return {
          card: `Match/${id}`,
          kind: 'match' as const,
          timed: true,
          run: () => remove(stack, `Match/${id}`),
        };
      } else {
        let scorer = `Scorer/${1 + Math.floor(random() * 6)}`;
        let attributes =
          random() < 0.6
            ? { key: `p${player()}` }
            : { season: pick(['2031', '2032']) };
        return {
          card: scorer,
          kind: 'match' as const,
          timed: true,
          run: () => save(stack, scorer, { attributes }, { type: 'Scorer' }),
        };
      }
      matches.set(id, lines);
      return patch({ lines });
    };
    return {
      seed: firstSeed,
      counts,
      // The card the write is to, what kind of write it is, whether its owners
      // refresh at once without an index pass, and the write itself.
      next(): {
        card: string;
        kind: keyof typeof counts;
        timed: boolean;
        run: () => Promise<void>;
      } {
        if (lists && random() < 0.35) {
          return matchWrite();
        }
        let roll = random();
        if (roll < 0.5 && players.length > 0) {
          counts.save++;
          let card = `Player/${pick(players)}`;
          let attributes =
            random() < 0.7
              ? { points: Math.floor(random() * 60) }
              : { active: random() < 0.5 };
          return {
            card,
            kind: 'save',
            timed: true,
            run: () => save(stack, card, { attributes }, { type: 'Player' }),
          };
        } else if (roll < 0.7 && players.length > 0) {
          counts.move++;
          let card = `Player/${pick(players)}`;
          let attributes = { team: pick(teams) };
          return {
            card,
            kind: 'move',
            timed: true,
            run: () => save(stack, card, { attributes }, { type: 'Player' }),
          };
        } else if (roll < 0.82) {
          counts.create++;
          let id = next++;
          players.push(id);
          let data = playerDoc({
            name: `Player ${id}`,
            team: pick(teams),
            points: Math.floor(random() * 60),
            active: random() < 0.8,
          });
          return {
            card: `Player/${id}`,
            kind: 'create',
            timed: true,
            run: () =>
              atomic(stack, [{ op: 'add', href: `Player/${id}.json`, data }]),
          };
        } else if (roll < 0.92 && players.length > 4) {
          counts.delete++;
          let id = pick(players);
          players.splice(players.indexOf(id), 1);
          return {
            card: `Player/${id}`,
            kind: 'delete',
            timed: true,
            run: () => remove(stack, `Player/${id}`),
          };
        }
        counts.team++;
        let card = `Team/${pick(['a', 'b', 'c', 'd'])}`;
        let attributes = { league: pick(leagues) };
        return {
          card,
          kind: 'team',
          timed: true,
          run: () => save(stack, card, { attributes }, { type: 'Team' }),
        };
      },
    };
  }

  // A burst: many writes sent a few at a time, while each refresh takes a
  // while. What is due when a drain starts is refreshed by that drain, so an
  // owner the burst touches many times is refreshed a few times, not once a
  // write.
  module('a burst of writes', function (hooks) {
    let state = { explode: false };
    let plain = transforms(state);
    // Each transform takes this long, as a refresh over many rows does.
    let slow = { ms: 0 };
    // Each transform as it starts: when, and how many were running with it.
    let starts: { at: number; running: number }[] = [];
    let running = 0;
    // Called as each transform starts and ends, when set.
    let onTransform: (() => void) | undefined;
    let runner: TransformRunner = async (...args) => {
      running++;
      onTransform?.();
      starts.push({ at: Date.now(), running });
      try {
        if (slow.ms > 0) {
          await new Promise((resolve) => setTimeout(resolve, slow.ms));
        }
        return plain(...args);
      } finally {
        running--;
        onTransform?.();
      }
    };
    const realmURL = 'http://127.0.0.1:4461/refresh-burst/';
    let stack = setupStack(hooks, realmURL, true, {
      ...world(realmURL, true),
      transforms: runner,
    });
    const WRITES = 80;
    const AT_ONCE = 20;

    test(`${WRITES} writes sent ${AT_ONCE} at a time are refreshed by a few drains, each owner once a drain, and every field ends right`, async function (assert) {
      assert.timeout(2 * 60 * 1000);
      let derivedFields = stack.realm.derivedFields;
      derivedFields.transforms = runner;
      await bounded(derivedFields.reconcile(), 'the first reconcile');
      await settle(stack);
      await open(stack);
      let refresher = derivedFields.refresher!;
      let ran = new Map<string, number>();
      refresher.onQuery = (ruleId, ownerUrl) =>
        ran.set(
          `${ruleId} ${ownerUrl}`,
          (ran.get(`${ruleId} ${ownerUrl}`) ?? 0) + 1,
        );
      let before = { ...refresher.counters };
      let commits = async () => {
        let [found] = (await stack.dbAdapter.execute(
          `SELECT count(*)::int AS n FROM realm_index_commits WHERE realm_url = $1`,
          { bind: [stack.realmURL] },
        )) as { n: number }[];
        return found.n;
      };
      let commitsBefore = await commits();
      let patchesBefore = stack.patchCalls.length;

      // Every write changes one line of one of five matches, or one player's
      // points, so the same few owners are due again and again.
      let lines = new Map(
        [1, 2, 3, 4, 5].map((n) => [
          n,
          [0, 1, 2].map((k) => line(((n + k) % 5) + 1, n * 10 + k)),
        ]),
      );
      let writes = Array.from({ length: WRITES }, (_, i) => async () => {
        if (i % 4 === 3) {
          await save(
            stack,
            `Player/${(i % 24) + 1}`,
            { attributes: { points: 100 + i } },
            { type: 'Player' },
          );
          return;
        }
        let id = (i % 5) + 1;
        let next = lines.get(id)!.map((item) => ({ ...item }));
        next[i % 3].score = 100 + i;
        lines.set(id, next);
        await save(
          stack,
          `Match/${id}`,
          { attributes: { lines: next } },
          { type: 'Match' },
        );
      });
      shut(stack);
      slow.ms = 150;
      let started = performance.now();
      let next = 0;
      await Promise.all(
        Array.from({ length: AT_ONCE }, async () => {
          while (next < writes.length) {
            await writes[next++]();
          }
        }),
      );
      let answered = performance.now() - started;
      await settle(stack);
      let current = performance.now() - started;
      slow.ms = 0;

      let now = refresher.counters;
      let drains = now.drains - before.drains;
      let queries = now.queries - before.queries;
      let valueCommits = now.valueCommits - before.valueCommits;
      let most = Math.max(0, ...ran.values());
      let summary = `# DERIVED FIELDS burst: ${WRITES} writes ${AT_ONCE} at a time answered in ${answered.toFixed(0)} ms; ${drains} drains, ${queries} refresh queries (the busiest field ${most}), ${valueCommits} values commits, ${(await commits()) - commitsBefore} index commits (${stack.patchCalls.length - patchesBefore} through the row patch), no pass run; every at-once field right ${current.toFixed(0)} ms after the first write was sent`;
      console.log(summary);
      assert.deepEqual(
        (await compare(stack, plain)).wrong,
        [],
        'every field that is not due is right, with no pass run',
      );
      assert.true(
        drains <= WRITES / 4,
        `${drains} drains for ${WRITES} writes`,
      );
      assert.true(
        most <= drains,
        `no field was refreshed more often than once a drain: ${most} times in ${drains} drains`,
      );
      assert.true(
        valueCommits <= drains * 3,
        `${valueCommits} values commits in ${drains} drains: one a level`,
      );
      await open(stack);
      assert.deepEqual((await compare(stack, plain)).wrong, []);
      assert.ok(true, summary);
    });

    test('a drain runs eight refreshes at once, and two from the moment a write is handed over until writes stop', async function (assert) {
      assert.timeout(2 * 60 * 1000);
      let derivedFields = stack.realm.derivedFields;
      derivedFields.transforms = runner;
      await settle(stack);
      await open(stack);
      shut(stack);
      // Every player's points at once: each team's sum, board and summary are
      // due together, more than eight transforms in one level.
      let everyPlayer = (points: number) =>
        atomic(
          stack,
          Array.from({ length: 24 }, (_, i) => ({
            op: 'update' as const,
            href: `Player/${i + 1}.json`,
            data: playerDoc({
              name: `Player ${i + 1}`,
              team: ['a', 'b', 'c', 'd'][Math.floor(i / 6)],
              points: points + i,
              active: true,
            }),
          })),
        );
      slow.ms = 120;
      try {
        starts.length = 0;
        await everyPlayer(200);
        await settle(stack);
        let quiet = Math.max(...starts.map((start) => start.running));
        assert.true(quiet > 2, `with no other write, ${quiet} ran at once`);
        assert.true(quiet <= 8, 'and never more than eight');

        starts.length = 0;
        // From before the next write until it is refreshed, a change is
        // handed over as each transform starts and ends, and every 40 ms
        // besides. It names no card, so it makes nothing due. Handing over at
        // each transform, not only on a timer, keeps a change just handed over
        // when the drain decides whether to start the next refresh, however
        // slow the machine is.
        let arrivals: number[] = [];
        let handOver = () => {
          arrivals.push(Date.now());
          void derivedFields.refresher!.changed([]);
        };
        let handing = setInterval(handOver, 40);
        onTransform = handOver;
        handOver();
        try {
          await everyPlayer(300);
          await settle(stack);
        } finally {
          onTransform = undefined;
          clearInterval(handing);
        }
        await settle(stack);
        // A change was handed over before the write, so every refresh that
        // starts until the last handover starts with at most one other
        // running.
        let first = arrivals[0];
        let during = starts.filter(
          (start) =>
            start.at > first && start.at < arrivals[arrivals.length - 1],
        );
        assert.true(
          during.length > 0,
          `${during.length} refreshes started while writes were landing`,
        );
        assert.deepEqual(
          during.filter((start) => start.running > 2),
          [],
          'none of them started with more than one other running',
        );
      } finally {
        slow.ms = 0;
      }
      assert.deepEqual((await compare(stack, plain)).wrong, []);
      await open(stack);
    });
  });

  // The oracle: after a long run of random saves, moves, creates and deletes,
  // every field that is not due equals a from-scratch recompute over the index.
  module('oracle', function (hooks) {
    let state = { explode: false };
    let runner = transforms(state);
    let stack = setupStack(
      hooks,
      'http://127.0.0.1:4461/refresh-oracle/',
      true,
      {
        ...world('http://127.0.0.1:4461/refresh-oracle/', true),
        transforms: runner,
      },
    );
    const STEPS = 240;

    test(`${STEPS} random saves, moves, creates and deletes leave every field that is not due equal to a from-scratch recompute`, async function (assert) {
      assert.timeout(10 * 60 * 1000);
      let derivedFields = stack.realm.derivedFields;
      await bounded(derivedFields.reconcile(), 'the first reconcile');
      let counters = derivedFields.refresher!.counters;
      let queriesBefore = counters.queries;
      // What the first refresher counted before it stopped.
      let earlier: typeof counters | undefined;

      let script = randomWrites(stack, true);
      let { counts } = script;
      let firstSeed = script.seed;
      console.log(`# DERIVED FIELDS refresh oracle seed ${firstSeed}`);
      let leagues = ['east', 'west'];
      let toCurrent: number[] = [];
      let createToCurrent: number[] = [];
      let checks = 0;

      let failedDuring = 0;
      // The recompute runs the transforms too, and it is not the one that is
      // made to fail.
      let recomputed = async () => {
        let exploding = state.explode;
        state.explode = false;
        try {
          return await compare(stack, runner);
        } finally {
          state.explode = exploding;
        }
      };
      for (let step = 0; step < STEPS; step++) {
        // For a stretch one transform throws, so some refreshes fail. A failed
        // field keeps its value and is not due, and nothing else is held up.
        state.explode = step >= 60 && step < 100;
        // Part way, the realm's refresher stops as its process would, with
        // whatever it holds for passes still to land, and another starts.
        if (step === 150) {
          earlier = { ...counters };
          stack.realm.stopDerivedFields();
          derivedFields = stack.realm.derivedFields;
          derivedFields.transforms = runner;
          void derivedFields.indexLanded();
          counters = derivedFields.refresher!.counters;
        }
        // An owner comes and goes on disk, by passes no write announced: a
        // fifth team, which owns the players of team "nobody".
        if (step === 110) {
          cardOnDisk(stack, 'Team/e.json', 'Team', {
            key: 'nobody',
            league: 'east',
          });
          await passOf(stack, ['Team/e.json']);
        } else if (step === 205) {
          rmSync(join(stack.realm.dir!, 'Team/e.json'));
          await passOf(stack, ['Team/e.json'], { delete: true });
        }
        let write = script.next();
        let timed = write.timed;
        await write.run();
        let answered = performance.now();
        await settle(stack);
        if (timed) {
          toCurrent.push(performance.now() - answered);
        }
        if (write.kind === 'create') {
          createToCurrent.push(performance.now() - answered);
        }
        // With no pass awaited, every field that is not due is right already:
        // a save's, a new card's and a deleted one's.
        let now = await recomputed();
        if (now.wrong.length > 0) {
          assert.deepEqual(
            now.wrong,
            [],
            `straight after step ${step + 1}, a ${write.kind} of ${write.card}, with no pass awaited (seed ${firstSeed})`,
          );
        }
        // Now and then, with every pass landed, the whole realm is checked.
        if (step % 40 === 39) {
          await open(stack);
          let result = await recomputed();
          checks++;
          failedDuring = Math.max(failedDuring, result.failed.length);
          assert.deepEqual(
            result.failed.filter((w) => w.pending),
            [],
            'a failed field is not left due',
          );
          assert.deepEqual(
            result.wrong,
            [],
            `after ${step + 1} steps (seed ${firstSeed})`,
          );
        }
      }

      await open(stack);
      let rules = await rulesOf(stack);
      let result = await compare(stack, runner);
      assert.deepEqual(
        result.wrong,
        [],
        'every field that is not due is right',
      );
      let atOnce = result.pending.filter((w) => {
        let rule = rules.get(w.rule_id)!;
        return (
          rule.lag.kind === 'zero' ||
          rule.field === 'total' /* pulled by the standings */
        );
      });
      assert.deepEqual(
        atOnce,
        [],
        'no field that refreshes at once is left due',
      );
      assert.true(result.compared >= 20, `${result.compared} fields compared`);

      // Then everything else: the period passes, and each league is read.
      await until('the period fields to be current', async () => {
        await settle(stack);
        return (await watches(stack)).every(
          (w) => w.field !== 'population' || !w.pending,
        );
      });
      for (let league of leagues) {
        await bounded(
          derivedFields.readFresh(`${stack.realmURL}League/${league}.json`),
          'the read',
        );
      }
      let all = await compare(stack, runner);
      assert.deepEqual(all.wrong, [], 'and every field, once all are current');
      assert.deepEqual(all.pending, [], 'nothing is left due');
      assert.deepEqual(
        all.failed,
        [],
        'and a read ran each failed field again',
      );
      assert.strictEqual((await derivedFields.status()).errored, 0);

      let sum = (name: keyof typeof counters) =>
        counters[name] + (earlier?.[name] ?? 0);
      let line = `# DERIVED FIELDS refresh oracle: seed ${firstSeed}, ${STEPS} steps ${JSON.stringify(counts)}, one restart; ${all.compared} fields compared at the end, ${checks + 2} comparisons; ${sum('queries') - queriesBefore} refresh queries, ${sum('stored')} values stored in ${sum('valueCommits')} commits; left asleep ${sum('byInterest')} by interest, ${sum('byThreshold')} by threshold, ${sum('byItems')} by their own items of a list being unchanged, woken ${sum('woken')}; ${sum('failed')} refreshes failed (${failedDuring} fields failed at a check); median ${median(toCurrent).toFixed(1)} ms from a write's answer to its at-once owners being current (${toCurrent.length} writes, max ${Math.max(...toCurrent).toFixed(1)} ms); median ${median(createToCurrent).toFixed(1)} ms from a create's answer to its at-once owners being current (${createToCurrent.length} creates, max ${Math.max(...createToCurrent).toFixed(1)} ms); every step compared with no pass awaited`;
      console.log(line);
      assert.ok(true, line);
    });
  });

  // The lists world with a second field on each scorer that asks the index the
  // same question as `scored`.
  function worldSharingSearches(realmURL: string): World {
    let made = world(realmURL, true);
    let scorer = made.byName.Scorer;
    let scored = {
      query: {
        type: 'Match',
        filter: {
          every: [
            { eq: { 'lines.player': '$this.key' } },
            { eq: { season: '$this.season' } },
          ],
        },
        select: ['lines'],
      },
      transform: bxl`mine:score`,
      lag: 0 as const,
    };
    return {
      ...made,
      byName: {
        ...made.byName,
        Scorer: withDerived(
          {
            ...scorer,
            fields: { ...scorer.fields, scoredAgain: 'scoredAgain' },
            fieldDefs: { ...scorer.fieldDefs, scoredAgain: number() },
          },
          { scoredAgain: scored },
        ),
      },
    };
  }

  // The one search many owners share, as a question for the index.
  module('the search many owners share', function () {
    let on = { module: 'http://shared/cards', name: 'Game' };
    let rule = (filter: unknown) =>
      ({
        queriedType: 'http://shared/cards/Game',
        filter,
        transform: 'x',
      }) as unknown as DerivedFieldRule;
    let owner = (playerId: string, season: string) =>
      ({ playerId, season }) as unknown as Doc;

    test('owners that differ in one test are asked for with an in on it', function (assert) {
      let filter = {
        every: [
          { eq: { 'lines.player': '$this.playerId' } },
          { eq: { season: '$this.season' } },
          { eq: { played: true } },
        ],
      };
      assert.deepEqual(
        unionQuery(
          rule(filter),
          [owner('p1', '2031'), owner('p2', '2031'), owner('p1', '2031')],
          0,
        ),
        {
          filter: {
            on,
            every: [
              { in: { 'lines.player': ['p1', 'p2'] } },
              { eq: { season: '2031' } },
              { eq: { played: true } },
            ],
          },
        } as unknown,
      );
    });

    test('owners that differ in two tests are asked for with an any of their filters', function (assert) {
      let filter = {
        every: [
          { eq: { 'lines.player': '$this.playerId' } },
          { eq: { season: '$this.season' } },
        ],
      };
      assert.deepEqual(
        unionQuery(rule(filter), [owner('p1', '2031'), owner('p2', '2032')], 0),
        {
          filter: {
            on,
            any: [
              {
                every: [
                  { eq: { 'lines.player': 'p1' } },
                  { eq: { season: '2031' } },
                ],
              },
              {
                every: [
                  { eq: { 'lines.player': 'p2' } },
                  { eq: { season: '2032' } },
                ],
              },
            ],
          },
        } as unknown,
      );
    });

    test('a filter that nests an any is asked for with an any of the owners', function (assert) {
      let filter = {
        any: [
          { eq: { home: '$this.playerId' } },
          { eq: { away: '$this.playerId' } },
        ],
      };
      let query = unionQuery(
        rule(filter),
        [owner('a', '1'), owner('b', '1')],
        0,
      );
      assert.strictEqual((query.filter as any).any.length, 2);
      assert.deepEqual((query.filter as any).any[0], {
        any: [{ eq: { home: 'a' } }, { eq: { away: 'a' } }],
      });
    });
  });

  // Fields of one level that ask the index the same question share one search.
  module('searches shared in a level', function (hooks) {
    let plain = transforms({ explode: false });
    // The players of the lines each `mine:` transform was handed, by owner.
    let handed: { owner: string; players: string[] }[] = [];
    let runner: TransformRunner = (source, rows, owner, ctx) => {
      if (source.startsWith('mine:')) {
        handed.push({
          owner: owner.key,
          players: rows.flatMap((row) =>
            ((row.lines ?? []) as Doc[]).map((item) => item.player),
          ),
        });
      }
      return plain(source, rows, owner, ctx);
    };
    const realmURL = 'http://127.0.0.1:4461/refresh-shared/';
    let stack = setupStack(hooks, realmURL, true, {
      ...worldSharingSearches(realmURL),
      transforms: runner,
    });

    hooks.before(async function () {
      stack.realm.derivedFields.transforms = runner;
      await bounded(
        stack.realm.derivedFields.reconcile(),
        'the first reconcile',
      );
      await settle(stack);
    });

    test('the fields of every owner due in a level with the same filter are answered by one search, and all are right', async function (assert) {
      let counters = stack.realm.derivedFields.refresher!.counters;
      let before = { ...counters };
      // Match 1 names players 2, 3 and 4: each one's `scored` and
      // `scoredAgain` are due, with the same query.
      await save(
        stack,
        'Match/1',
        { attributes: { lines: [line(2, 11), line(3, 12), line(4, 13)] } },
        { type: 'Match' },
      );
      await settle(stack);
      let shared = counters.sharedQueries - before.sharedQueries;
      // Six refreshes of `scored` and `scoredAgain`, for three owners: one
      // search. (`rounds` reads only the match's round, which is as it was.)
      assert.true(
        shared >= 5,
        `${shared} refreshes were answered by a search another one ran`,
      );
      for (let n of [2, 3, 4]) {
        let id = `Scorer/${n}`;
        let again = (await watch(stack, id, 'scoredAgain')).value;
        assert.deepEqual(
          again,
          await expected(stack, runner, id, 'scored'),
          `${id}.scoredAgain equals a from-scratch recompute`,
        );
        assert.deepEqual((await watch(stack, id, 'scored')).value, again);
      }
      assert.deepEqual((await compare(stack, runner)).wrong, []);
    });

    test("a transform keyed inside a list is handed the owner's own items of it", async function (assert) {
      handed.length = 0;
      await save(
        stack,
        'Match/2',
        { attributes: { lines: [line(3, 21), line(4, 22), line(5, 23)] } },
        { type: 'Match' },
      );
      await settle(stack);
      assert.true(handed.length >= 3, `${handed.length} transforms ran`);
      assert.deepEqual(
        handed.filter(({ owner, players }) =>
          players.some((player) => player !== owner),
        ),
        [],
        "none was handed another player's line",
      );
      assert.deepEqual((await compare(stack, plain)).wrong, []);
    });
  });
});

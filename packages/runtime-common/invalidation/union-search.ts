// One search for many owners of a rule. A level that refreshes a keyed rule
// for many owners would ask the index the same question once an owner, with
// only the owner's values changed: the games a player has a line in, for
// each player in the game just played. When the eq of a list path is not
// served by an index, each of those searches reads the same rows, so asking
// once, for any of the owners, and sorting the rows out to their owners here
// costs one search instead of one an owner. Where the owners differ in one
// test alone the search is that test as an `in`; otherwise it is an `any` of
// each owner's filter.
//
// The rows are sorted out by the kernel's own filter test, which is also how
// a change is matched to its owners. It is used only for filters whose test
// cannot disagree with the index: eq tests, all and any of them, of values
// that are a string, a number or true. A filter with `not`, `in`, a range, an
// empty value or false is searched once an owner, as before, and so is a rule
// with a sort or a limit, whose page is the owner's own, and a count.

import type { Filter as SearchFilter, Query } from '../query.ts';
import type { Doc, Filter } from './kernel.ts';
import { get, matchesFilter } from './kernel.ts';
import { refreshQuery } from './match.ts';
import type { DerivedFieldRule } from './rules.ts';

const THIS = '$this.';

function searchable(value: unknown): boolean {
  return (
    (typeof value === 'string' && value.length > 0) ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    value === true
  );
}

// The owner paths the filter binds, or undefined when the filter is not one
// whose rows can be sorted out here.
function boundPaths(filter: Filter): string[] | undefined {
  if ('every' in filter || 'any' in filter) {
    let paths: string[] = [];
    for (let part of 'every' in filter ? filter.every : filter.any) {
      let found = boundPaths(part);
      if (!found) {
        return undefined;
      }
      paths.push(...found);
    }
    return paths;
  }
  if (!('eq' in filter)) {
    return undefined;
  }
  let paths: string[] = [];
  for (let value of Object.values(filter.eq)) {
    if (typeof value === 'string' && value.startsWith(THIS)) {
      paths.push(value.slice(THIS.length));
    } else if (!searchable(value) || value === '$today') {
      return undefined;
    }
  }
  return paths;
}

// What the owners of one search have in common: the queried type and the
// filter before it is bound. Undefined for a rule searched once an owner.
export function unionKey(rule: DerivedFieldRule): string | undefined {
  if (
    !rule.filter ||
    // A count is answered by the index without its rows, which a search for
    // many owners would have to bring here to count.
    rule.transform === undefined ||
    rule.sort ||
    rule.limit !== undefined ||
    rule.queriedType === undefined ||
    !boundPaths(rule.filter)?.length
  ) {
    return undefined;
  }
  return `${rule.queriedType}\n${JSON.stringify(rule.filter)}`;
}

// Whether every value the owner binds into the filter is one the index and
// the filter test read alike.
export function unionOwner(rule: DerivedFieldRule, owner: Doc): boolean {
  return (boundPaths(rule.filter!) ?? []).every((path) =>
    searchable(get(owner, path)),
  );
}

// The eq tests of a filter that is one eq, or an `every` of them and nothing
// else. Undefined for any other shape.
function flatTests(filter: Filter): [string, unknown][] | undefined {
  if ('eq' in filter) {
    return Object.entries(filter.eq);
  }
  if (!('every' in filter)) {
    return undefined;
  }
  let tests: [string, unknown][] = [];
  for (let part of filter.every) {
    if (!('eq' in part)) {
      return undefined;
    }
    tests.push(...Object.entries(part.eq));
  }
  return tests;
}

// The owners' question as one `in`, when their filters differ in the value
// of one test alone: the games any of these players has a line in, in this
// season. The index answers an `in` with one test of the row, where an `any`
// of each owner's filter is a test an owner. Undefined when the owners differ
// in more than one test, or the one they differ in holds anything but
// strings and numbers; those are asked as an `any`.
function inFilter(
  rule: DerivedFieldRule,
  owners: Doc[],
  on: unknown,
): SearchFilter | undefined {
  let tests = flatTests(rule.filter!);
  if (!tests) {
    return undefined;
  }
  let varying: { path: string; values: unknown[] } | undefined;
  let fixed: Record<string, unknown>[] = [];
  for (let [path, value] of tests) {
    let bound =
      typeof value === 'string' && value.startsWith(THIS)
        ? owners.map((owner) => get(owner, value.slice(THIS.length)))
        : [value];
    let values = [...new Set(bound)];
    if (values.length === 1) {
      fixed.push({ eq: { [path]: values[0] } });
    } else if (
      varying ||
      !values.every((v) => typeof v === 'string' || typeof v === 'number')
    ) {
      return undefined;
    } else {
      varying = { path, values };
    }
  }
  if (!varying) {
    return undefined;
  }
  return {
    on,
    every: [{ in: { [varying.path]: varying.values } }, ...fixed],
  } as unknown as SearchFilter;
}

// The search for the rows of any of the owners.
export function unionQuery(
  rule: DerivedFieldRule,
  owners: Doc[],
  today: number,
): Query {
  let filters = owners.map((owner) => refreshQuery(rule, owner, today).filter!);
  let { on } = filters[0] as { on: unknown };
  let asIn = inFilter(rule, owners, on);
  if (asIn) {
    return { filter: asIn };
  }
  return {
    filter: {
      on,
      any: filters.map((filter) => {
        let { on: _on, ...rest } = filter as SearchFilter & { on: unknown };
        return rest as SearchFilter;
      }),
    } as SearchFilter,
  };
}

// The rows of one owner, in the order the search gave them.
export function ownRows<T>(
  rule: DerivedFieldRule,
  rows: { doc: Doc; row: T }[],
  owner: Doc,
  today: number,
): T[] {
  return rows
    .filter(({ doc }) => matchesFilter(rule.filter, doc, owner, today))
    .map(({ row }) => row);
}

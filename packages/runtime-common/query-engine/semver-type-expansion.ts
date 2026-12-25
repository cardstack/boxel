// Query 2.2 Semver Type-Reference Parser & Finite-Set Range Expander.
//
// Implements the two-phase semver search model:
//   - Unversioned prefix RRIs (`@acme/billing/invoice#Invoice`) default to `*`
//     (matching the unversioned key plus all non-prerelease semver versions of
//     that module/export, relying on Boxel's 3-valued missing-field semantics).
//   - Explicit version ranges (`@acme/billing@^2.0.0/invoice#Invoice`,
//     `@acme/billing@2.x/invoice#Invoice`, `@acme/billing@>=1.0.0,<3.0.0/invoice#Invoice`)
//     expand at query compile time against the finite set of indexed type keys
//     into a concrete `string[]` for `card_meta.types && ARRAY[...]::text[]`.

import type { CodeRef } from '../index.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import { canonicalTypeKey } from './object-navigation-sql.ts';

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
}

const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string): ParsedSemver | null {
  let m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  let prerelease: (string | number)[] = m[4]
    ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1; // release > prerelease
  if (b.prerelease.length === 0) return -1;
  let len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    let ai = a.prerelease[i];
    let bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    let aNum = typeof ai === 'number';
    let bNum = typeof bi === 'number';
    if (aNum && bNum) return (ai as number) - (bi as number);
    if (aNum) return -1; // numeric < alphanumeric per SemVer 2.0.0
    if (bNum) return 1;
    return String(ai) < String(bi) ? -1 : 1;
  }
  return 0;
}

interface Comparator {
  op: '=' | '>' | '>=' | '<' | '<=';
  version: ParsedSemver;
}

function parseSingleTokenToComparators(token: string): Comparator[] | null {
  let t = token.trim();
  if (!t || t === '*' || t === 'x' || t === 'X') {
    return [];
  }

  // Caret: ^M.m.p
  if (t.startsWith('^')) {
    let v = parseSemver(t.slice(1));
    if (!v) return null;
    let upper: ParsedSemver;
    if (v.major > 0) {
      upper = { major: v.major + 1, minor: 0, patch: 0, prerelease: [] };
    } else if (v.minor > 0) {
      upper = { major: 0, minor: v.minor + 1, patch: 0, prerelease: [] };
    } else {
      upper = { major: 0, minor: 0, patch: v.patch + 1, prerelease: [] };
    }
    return [
      { op: '>=', version: v },
      { op: '<', version: upper },
    ];
  }

  // Tilde: ~M.m.p
  if (t.startsWith('~')) {
    let v = parseSemver(t.slice(1));
    if (!v) return null;
    let upper: ParsedSemver = {
      major: v.major,
      minor: v.minor + 1,
      patch: 0,
      prerelease: [],
    };
    return [
      { op: '>=', version: v },
      { op: '<', version: upper },
    ];
  }

  // Wildcard forms: `2.x`, `2.x.x`, `2.*`, `2`, `2.1.x`, `2.1`
  let wildMajor = /^(\d+)(?:\.[xX*])(?:\.[xX*])?$/.exec(t);
  if (wildMajor) {
    let M = Number(wildMajor[1]);
    return [
      { op: '>=', version: { major: M, minor: 0, patch: 0, prerelease: [] } },
      {
        op: '<',
        version: { major: M + 1, minor: 0, patch: 0, prerelease: [] },
      },
    ];
  }
  let wildMinor = /^(\d+)\.(\d+)(?:\.[xX*])?$/.exec(t);
  if (wildMinor) {
    let M = Number(wildMinor[1]);
    let m = Number(wildMinor[2]);
    return [
      { op: '>=', version: { major: M, minor: m, patch: 0, prerelease: [] } },
      {
        op: '<',
        version: { major: M, minor: m + 1, patch: 0, prerelease: [] },
      },
    ];
  }
  if (/^\d+$/.test(t)) {
    let M = Number(t);
    return [
      { op: '>=', version: { major: M, minor: 0, patch: 0, prerelease: [] } },
      {
        op: '<',
        version: { major: M + 1, minor: 0, patch: 0, prerelease: [] },
      },
    ];
  }

  // Explicit comparator: >=, <=, >, <, =, or bare exact version
  let comp = /^(>=|<=|>|<|=)?(.+)$/.exec(t);
  if (!comp) return null;
  let op = (comp[1] ?? '=') as Comparator['op'];
  let v = parseSemver(comp[2]);
  if (!v) return null;
  return [{ op, version: v }];
}

function satisfiesComparator(v: ParsedSemver, c: Comparator): boolean {
  let cmp = compareSemver(v, c.version);
  switch (c.op) {
    case '=':
      return cmp === 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
  }
}

export function satisfiesSemver(
  versionStr: string,
  rangeStr: string,
  opts: { includePrerelease?: boolean } = {},
): boolean {
  let v = parseSemver(versionStr);
  if (!v) return false;
  let includePrerelease = opts.includePrerelease ?? false;

  // Split by `||` unions
  let branches = rangeStr.split('||').map((s) => s.trim());
  for (let branch of branches) {
    // Support both space-separated (`>=1.0.0 <2.0.0`) and comma-separated (`>=1.0.0,<2.0.0`)
    let tokens = branch.split(/[\s,]+/).filter(Boolean);
    let comparators: Comparator[] = [];
    let valid = true;
    for (let tok of tokens) {
      let parsed = parseSingleTokenToComparators(tok);
      if (!parsed) {
        valid = false;
        break;
      }
      comparators.push(...parsed);
    }
    if (!valid) continue;

    // SemVer prerelease gating: unless includePrerelease is true, a prerelease
    // version only matches if some comparator in this branch explicitly has a
    // prerelease tag on the exact same (major, minor, patch) tuple.
    if (v.prerelease.length > 0 && !includePrerelease) {
      let allowed = comparators.some(
        (c) =>
          c.version.prerelease.length > 0 &&
          c.version.major === v.major &&
          c.version.minor === v.minor &&
          c.version.patch === v.patch,
      );
      if (!allowed) continue;
    }

    if (comparators.every((c) => satisfiesComparator(v, c))) {
      return true;
    }
  }
  return false;
}

export interface ParsedPackageTypeKey {
  /** e.g. `@acme/billing` */
  packageId: string;
  /** `undefined` when unversioned (defaults to `*` at query time). */
  versionOrRange?: string;
  /** Module + export tail after package segment, e.g. `invoice/Invoice` */
  tail: string;
}

// Matches `@scope/pkg[@versionOrRange]/rest/ExportName`
const PACKAGE_TYPE_RE = /^(@[^/@]+\/[^/@]+)(?:@([^/]+))?\/(.+)$/;

export function parsePackageTypeKey(
  canonicalKey: string,
): ParsedPackageTypeKey | null {
  let m = PACKAGE_TYPE_RE.exec(canonicalKey);
  if (!m) return null;
  return {
    packageId: m[1],
    versionOrRange: m[2],
    tail: m[3],
  };
}

export interface SemverExpansionWarning {
  code: 'empty-version-range';
  alias: string;
  range: string;
  message: string;
}

export interface ExpandSemverTypesResult {
  expandedTypes: Record<string, string[]>;
  warnings: SemverExpansionWarning[];
}

export interface ExpandSemverTypesOptions {
  /** Known concrete canonical type keys present in the index (`card_meta.types`). */
  knownTypes?: Iterable<string>;
  includePrerelease?: boolean;
  virtualNetwork?: VirtualNetwork;
}

/**
 * Expands a query's `types` alias map against the finite set of indexed type
 * keys. Unversioned package RRIs default to `*` (unversioned key + all
 * non-prerelease semver versions). Explicit ranges (`^2.0.0`, `2.x`,
 * `>=1.0.0,<3.0.0`) expand strictly to matching indexed versions.
 */
export function expandSemverTypes(
  types: Record<string, CodeRef>,
  opts: ExpandSemverTypesOptions = {},
): ExpandSemverTypesResult {
  let known = opts.knownTypes ? Array.from(opts.knownTypes) : [];
  let includePrerelease = opts.includePrerelease ?? false;
  let expandedTypes: Record<string, string[]> = {};
  let warnings: SemverExpansionWarning[] = [];

  for (let [alias, ref] of Object.entries(types)) {
    let key = canonicalTypeKey(ref, opts.virtualNetwork);
    let parsed = parsePackageTypeKey(key);
    if (!parsed) {
      expandedTypes[alias] = [key];
      continue;
    }

    let isExplicitRange = parsed.versionOrRange !== undefined;
    let range = parsed.versionOrRange ?? '*';
    let exactSemver = isExplicitRange ? parseSemver(range) : null;

    let matches = new Set<string>();

    // Unversioned package RRIs always retain the unversioned canonical key
    // (preserving 100% compatibility with unversioned realms like @cardstack/base)
    if (!isExplicitRange) {
      matches.add(key);
    } else if (exactSemver && known.length === 0) {
      // Exact pinned version with no catalog snapshot provided -> keep singleton
      matches.add(key);
    }

    for (let candidate of known) {
      let cp = parsePackageTypeKey(candidate);
      if (!cp) continue;
      if (cp.packageId !== parsed.packageId || cp.tail !== parsed.tail) {
        continue;
      }
      if (!cp.versionOrRange) {
        if (!isExplicitRange || range === '*') {
          matches.add(candidate);
        }
        continue;
      }
      if (satisfiesSemver(cp.versionOrRange, range, { includePrerelease })) {
        matches.add(candidate);
      }
    }

    let sorted = Array.from(matches).sort();
    expandedTypes[alias] = sorted;

    if (sorted.length === 0 && isExplicitRange) {
      warnings.push({
        code: 'empty-version-range',
        alias,
        range,
        message: `Type alias "${alias}" (${key}) matched no indexed versions in range "${range}"`,
      });
    }
  }

  return { expandedTypes, warnings };
}

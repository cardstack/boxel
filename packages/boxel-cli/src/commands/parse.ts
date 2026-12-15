import type { Command } from 'commander';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { isSkippableDir } from '../lib/realm-local-paths.ts';

import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import { prefixRealmNetworkFor } from '@cardstack/runtime-common/prefix-realm-network';
import {
  baseRealmRRI,
  PREFIX_REALM_PREFIXES,
} from '@cardstack/runtime-common/realm-prefixes';
import {
  REALM_CACHE_DIR,
  collectGateDiagnostics,
  stageRealmSources,
} from '@cardstack/runtime-common/realm-source-staging';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import type { TscDiagnostic } from '@cardstack/runtime-common/tsc-diagnostics';

import {
  getProfileManager,
  NO_ACTIVE_PROFILE_ERROR,
  type ProfileManager,
} from '../lib/profile-manager.ts';
import {
  resolveRealmIdentifier,
  resolveRealmServerUrl,
} from '../lib/resolve-realm-identifier.ts';
import { FG_RED, DIM, RESET } from '../lib/colors.ts';
import { cliLog } from '../lib/cli-log.ts';
import { findBoxelCliRoot } from '../lib/find-package-root.ts';
import { validateRealmRelativePath } from '../lib/realm-relative-path.ts';
import { motionEntryPointPaths } from '../lib/motion-entry-points.ts';
import { search } from './search.ts';

/**
 * Inlined to avoid cascading the runtime-common index's URL-style
 * imports (`https://cardstack.com/base/*`) into boxel-cli's
 * tsconfig, which doesn't carry the monorepo path mappings the
 * factory's tsconfig does. Equivalent to `specRef` in
 * `@cardstack/runtime-common/constants`.
 */
const SPEC_TYPE = {
  module: '@cardstack/base/spec',
  name: 'Spec',
} as const;

/**
 * `boxel parse` runs glint (`ember-tsc`) over `.gts` / `.gjs` / `.ts`
 * files in a realm and validates the document structure of any
 * `.json` files linked as `Spec.linkedExamples`. Source is fetched
 * from the realm; type-checking happens locally.
 *
 * Type sources come from one of two places (CS-11165):
 *
 * - **Published install**: `bundled-types/` next to the CLI, populated
 *   by `scripts/build-types.ts` at release time from sibling monorepo
 *   packages. Lets `boxel parse` work outside the monorepo.
 * - **Monorepo dev** (`pnpm start`, before `pnpm build:types`): the
 *   sibling `packages/base`, `packages/host`, `packages/boxel-ui`.
 *
 * `@glint/ember-tsc`, `typescript`, and `content-tag` are runtime
 * dependencies (moved from devDependencies in CS-11165), so the
 * published `boxel-cli`'s own `node_modules` carries the binary.
 *
 * Lifted from `packages/software-factory/src/parse-execution.ts`
 * during CS-11149 so the same engine is reachable from a
 * subscription-billed Claude Code session via Bash.
 */

const PARSEABLE_GTS_EXTENSIONS = ['.gts', '.gjs', '.ts'] as const;
const PARSEABLE_JSON_EXTENSION = '.json';

const BOXEL_CLI_PATH = findBoxelCliRoot(import.meta.dirname);
const PACKAGES_PATH = resolve(BOXEL_CLI_PATH, '..');

// CS-11165: a published `@cardstack/boxel-cli` install vendors the type
// sources from sibling packages into `bundled-types/` (built by
// `scripts/build-types.ts`). Prefer those when present so parse works
// outside the monorepo. Fall back to the monorepo sibling layout for
// in-monorepo dev (`pnpm start`, before `pnpm build:types` has run).
const BUNDLED_TYPES_DIR = (() => {
  let candidate = join(BOXEL_CLI_PATH, 'bundled-types');
  if (existsSync(join(candidate, 'base'))) return candidate;
  return undefined;
})();

const BASE_PKG_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'base')
  : join(PACKAGES_PATH, 'base');
const HOST_APP_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'host-app')
  : join(PACKAGES_PATH, 'host', 'app');
const HOST_TESTS_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'host-tests')
  : join(PACKAGES_PATH, 'host', 'tests');
const HOST_TYPES_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'host-types')
  : join(PACKAGES_PATH, 'host', 'types');
const BOXEL_UI_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'boxel-ui')
  : join(PACKAGES_PATH, 'boxel-ui', 'src');
const LOCAL_TYPES_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'local-types')
  : join(PACKAGES_PATH, 'local-types');
// `@cardstack/runtime-common` is a devDependency, so `npm install` of a
// published CLI never installs it. Bundle its generated `.d.ts` and
// alias the bare + subpath specifiers to it; base's bundled `.d.ts`
// import its `primitive` symbol and field/query types, which card
// field-value typing depends on.
const RUNTIME_COMMON_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'runtime-common')
  : join(PACKAGES_PATH, 'runtime-common');
// `@cardstack/bxl` is card-facing — any card module may import it for a
// `computeVia` formula — and its package `exports` point at `.ts` source
// rather than emitted declarations, so the bundle is a source copy and
// the alias targets it the same way the monorepo layout does.
const BXL_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'bxl')
  : join(PACKAGES_PATH, 'bxl', 'src');
// glimmer-motion and `@cardstack/choreo` are card-facing too (the host
// shims both into realms) and are bundled as source on the same terms:
// with the `developing:choreo` export condition their `exports` resolve to
// `src`, so the aliases target it in both layouts.
const GLIMMER_MOTION_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'glimmer-motion')
  : join(PACKAGES_PATH, 'glimmer-motion', 'src');
const CHOREO_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'choreo')
  : join(PACKAGES_PATH, 'choreo', 'src');
// `@cardstack/choreo-player` is shimmed for cards that drive Choreo runs from
// an external clock, and is bundled as source on the same terms.
const CHOREO_PLAYER_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'choreo-player')
  : join(PACKAGES_PATH, 'choreo-player', 'src');
// Ambient module decls for paths boxel-cli doesn't ship full types
// for (e.g. `@cardstack/boxel-icons/*` — 130MB if shipped). Generated
// by `scripts/build-types.ts`. Only present in published / built
// installs; the monorepo-dev path resolves these naturally.
const SHIMS_PATH = BUNDLED_TYPES_DIR
  ? join(BUNDLED_TYPES_DIR, 'shims')
  : undefined;
// In a published install the shims above type `@cardstack/boxel-icons/*`
// as `any` — a deliberate trade against shipping 50MB of declarations.
// Monorepo dev has no shim: the import resolves through the package's
// exports map into the gitignored `declarations/` build output, and when
// that isn't built it falls through to the untyped rollup JS — every icon
// types as `object`, and each unannotated `static icon = X` in fetched
// catalog sources breaks its class's `typeof BaseDef` constraint. Alias
// the committed sources instead, the same mapping the factory twin uses.
const BOXEL_ICONS_PATHS = BUNDLED_TYPES_DIR
  ? undefined
  : [
      `${join(PACKAGES_PATH, 'boxel-icons', 'src', 'icons')}/*`,
      `${join(PACKAGES_PATH, 'boxel-icons', 'src')}/*`,
    ];

// The temp parse workspace needs the CLI's runtime deps resolvable so
// glint can type-check card code: `@glint/ember-tsc` (and its
// `-private/dsl`, which every compiled template imports), `content-tag`,
// and every package the host runtime makes importable from card code.
//
// That last set is the one that matters for correctness, and it is not a
// judgement call: it is the list the host shims onto the virtual network
// in `packages/host/app/lib/externals.ts`. A card may import any of them
// and run, so parse must be able to type-check any of them —
// `ember-modifier`, `ember-concurrency`, `date-fns`, `lodash-es`, … Most
// are declared boxel-cli dependencies; the rest resolve through a path
// alias below, through glint's Ember environment, or through a generated
// ambient declaration. `tests/card-runtime-packages.test.ts` fails when a
// shimmed package is covered by none of those.
//
// A shim the CLI can't resolve is worse than a missing feature: glint
// reports "Cannot find module …" against correct card code, inviting the
// author to rewrite code that was never broken.
//
// One gap this cannot close: a workspace patch under `patchedDependencies`
// applies in the monorepo only. `matrix-js-sdk`'s patch widens its event
// interfaces, so a card typing an `app.boxel.*` matrix event checks clean
// here and errors against a published install's unpatched declarations.
//
// In the monorepo (no bundled-types) host's node_modules carries most of
// the set in one place, so a single symlink covers it. Host doesn't
// declare quite everything it shims, so a package host reaches only
// transitively — or not at all — can resolve in a published install and
// not in monorepo dev.
const HOST_NODE_MODULES_PATH = join(PACKAGES_PATH, 'host', 'node_modules');

// In a published install those deps can be split across dirs. Usually
// they're all at the install root (npm hoisting) or all in the CLI's own
// nested node_modules (pnpm) — but a consumer that pins an incompatible
// `@glint/ember-tsc` makes npm nest the CLI's copy while other deps stay
// hoisted, so no single node_modules dir holds them all and symlinking
// one would hide the rest. Resolve each package from the CLI's location
// instead (Node's resolver walks the ancestor chain, finding nested and
// hoisted alike) and symlink each into the workspace individually.
//
// The set to link is exactly the CLI's own declared `dependencies`: each
// is there so card code (or a `.test.gts`) can resolve it —
// `@glint/ember-tsc`, `content-tag`, `@glimmer/*`, `qunit`, `qunit-dom`,
// `@types/qunit`, `@universal-ember/test-support`, the host's card-facing
// shim set, … Deriving the list from package.json rather than
// hand-maintaining one keeps it from silently drifting out of date.
//
// `@types/*` entries earn their place here: a package that ships no
// declarations of its own (`lodash-es`, `rsvp`) type-checks only when its
// `@types` counterpart is linked alongside it.
const CLI_DEPENDENCY_PACKAGES = (() => {
  try {
    let pkg = JSON.parse(
      readFileSync(join(BOXEL_CLI_PATH, 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    return Object.keys(pkg.dependencies ?? {});
  } catch {
    return [];
  }
})();

/**
 * The realm prefixes a card may import and this command can fetch: the
 * declared set, minus the base realm, which is aliased to real sources below
 * and needs no network call. Names only — where each is served comes from the
 * realm server's prefix map at parse time.
 */
const RESOLVABLE_PREFIXES = PREFIX_REALM_PREFIXES.filter(
  (prefix) => prefix !== baseRealmRRI,
);

export interface ParseError {
  file: string;
  line: number;
  column: number;
  message: string;
}

export interface ParseRealmResult {
  status: 'passed' | 'failed' | 'error';
  filesChecked: number;
  filesWithErrors: number;
  errorCount: number;
  durationMs: number;
  parseableFiles: string[];
  errors: ParseError[];
  /**
   * Degradations that did not fail the run but changed what it validated:
   * realm modules the staging walk could not fetch, prefixes that fell back
   * to the `any` shim, and diagnostics anchored in staged realm sources. A
   * green result with warnings is a pass over an incomplete module graph.
   */
  warnings: string[];
  errorMessage?: string;
}

export interface ParseRealmOptions {
  /**
   * Optional realm-relative path. When set, parses only this file.
   * `.gts` / `.gjs` / `.ts` paths run through glint;
   * `.json` paths are validated for card document structure.
   */
  path?: string;
  /**
   * Local workspace dir to read files from instead of fetching over
   * HTTP from the realm. The factory's main use case (CS-11165): the
   * agent writes `.gts` files to a `mktemp -d` workspace, runs
   * `boxel parse --workspace <that-dir>` to type-check pre-sync, fixes
   * errors, and only pushes when clean. When set, `realmUrl` is
   * optional — pass it only if you also want Spec linkedExamples
   * discovered via the realm's search index for cross-checking JSON
   * instances on the realm. With no realmUrl, parse skips remote
   * Spec discovery and only validates the workspace's `.gts`/`.ts`
   * and any local `.json` files passed by `path`.
   */
  workspace?: string;
  /** ember-tsc timeout in ms (default 120000). */
  timeoutMs?: number;
  profileManager?: ProfileManager;
}

interface SpecExampleInfo {
  specId: string;
  exampleUrls: string[];
}

/**
 * Bounded-poll an async attempt until `needsRetry` is false or the
 * deadline elapses. Used to absorb realm-side indexing latency when
 * we search for Specs immediately after a push.
 */
async function retryWithPoll<T>(
  attempt: () => Promise<T>,
  needsRetry: (result: T) => boolean,
  options: { totalWaitMs?: number; pollMs?: number } = {},
): Promise<T> {
  let totalWaitMs = options.totalWaitMs ?? 30_000;
  let pollMs = options.pollMs ?? 250;
  let deadline = Date.now() + totalWaitMs;
  let result = await attempt();
  while (needsRetry(result) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    result = await attempt();
  }
  return result;
}

/**
 * Where each prefix realm is served, read off the network built from the
 * prefix map of the realm server this CLI is configured against — the same
 * server `boxel search` queries. Undefined when no server is configured, and
 * rejects when its map cannot be read; the staging calls this only once a file
 * references a prefix realm, and reports either case as a fall back to the
 * shim.
 */
async function prefixRealmURLsForParse(
  pm: ProfileManager,
): Promise<Record<string, string> | undefined> {
  let server = resolveRealmServerUrl({ profileManager: pm });
  if (!server.ok) {
    return undefined;
  }
  return (await prefixRealmNetworkFor(server.url)).prefixRealmURLs();
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function parseRealm(
  realmUrl: string | undefined,
  options?: ParseRealmOptions,
): Promise<ParseRealmResult> {
  // Default to local-file type-checking: read from the working dir
  // (or an explicit --workspace dir). Pass --realm to fetch source
  // over HTTP from a realm instead. Two modes; --realm wins if both.
  let useWorkspace = !realmUrl;
  let workspace =
    options?.workspace ?? (useWorkspace ? process.cwd() : undefined);

  if (useWorkspace && workspace && !safeIsDirectory(workspace)) {
    return emptyErrorResult(`workspace directory not found: ${workspace}`);
  }

  let pm = options?.profileManager ?? getProfileManager();
  // Only require an active profile when we're going to hit the realm.
  if (!useWorkspace) {
    let active = pm.getActiveProfile();
    if (!active) {
      return emptyErrorResult(NO_ACTIVE_PROFILE_ERROR);
    }
  }

  if (realmUrl) {
    let resolvedRealm = await resolveRealmIdentifier(realmUrl, {
      profileManager: pm,
    });
    if (!resolvedRealm.ok) {
      return emptyErrorResult(resolvedRealm.error);
    }
    realmUrl = resolvedRealm.url;
  }

  let normalizedRealmUrl = realmUrl ? ensureTrailingSlash(realmUrl) : '';
  let startedAt = Date.now();

  let gtsFiles: string[] = [];
  let jsonFiles: string[] = [];

  if (options?.path) {
    let path = options.path;
    let pathError = validateRealmRelativePath(path);
    if (pathError) {
      return emptyErrorResult(pathError);
    }
    if (PARSEABLE_GTS_EXTENSIONS.some((ext) => path.endsWith(ext))) {
      gtsFiles = [path];
    } else if (path.endsWith(PARSEABLE_JSON_EXTENSION)) {
      jsonFiles = [path];
    } else {
      return emptyErrorResult(
        `Path "${path}" is not parseable — must end with one of ${PARSEABLE_GTS_EXTENSIONS.join(', ')}, or ${PARSEABLE_JSON_EXTENSION}`,
      );
    }
  } else if (useWorkspace) {
    try {
      gtsFiles = discoverWorkspaceGtsFiles(workspace!);
      jsonFiles = discoverWorkspaceJsonInstanceFiles(workspace!);
    } catch (err) {
      return emptyErrorResult(
        `Failed to walk workspace ${workspace}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    try {
      [gtsFiles, jsonFiles] = await Promise.all([
        discoverParseableGtsFiles(normalizedRealmUrl, pm),
        discoverJsonExampleFiles(normalizedRealmUrl, pm),
      ]);
    } catch (err) {
      return emptyErrorResult(
        `Failed to discover parseable files: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let parseableFiles = [...gtsFiles, ...jsonFiles];

  if (parseableFiles.length === 0) {
    return {
      status: 'passed',
      filesChecked: 0,
      filesWithErrors: 0,
      errorCount: 0,
      durationMs: Date.now() - startedAt,
      parseableFiles: [],
      errors: [],
      warnings: [],
    };
  }

  let readSource = (path: string) =>
    useWorkspace
      ? readWorkspaceSource(workspace!, path)
      : fetchSource(normalizedRealmUrl, path, pm);

  let errors: ParseError[] = [];
  let warnings: string[] = [];
  let filesWithErrors = new Set<string>();

  if (gtsFiles.length > 0) {
    let gtsContents: { path: string; content: string }[] = [];
    for (let file of gtsFiles) {
      let readResult = await readSource(file);
      if (!readResult.ok) {
        errors.push({
          file,
          line: 0,
          column: 0,
          message: `Could not read ${file}: ${readResult.error}`,
        });
        filesWithErrors.add(file);
        continue;
      }
      gtsContents.push({ path: file, content: readResult.content });
    }

    if (gtsContents.length > 0) {
      try {
        let glintResult = await runGlintCheck(gtsContents, {
          readPrefixRealmURLs: () => prefixRealmURLsForParse(pm),
          // The staging walk authenticates the same way fetchSource above
          // does, so a non-public prefix realm resolves to real sources
          // instead of degrading to the shim.
          fetchFn: (input, init) => pm.authedRealmFetch(input, init),
          cacheScope: pm.getActiveProfile()?.id,
          timeoutMs: options?.timeoutMs,
        });
        warnings.push(...glintResult.warnings);
        for (let e of glintResult.errors) {
          errors.push(e);
          filesWithErrors.add(e.file);
        }
      } catch (err) {
        // A timeout isn't about any one file, so don't blame the first.
        let firstFile =
          err instanceof GlintTimeoutError
            ? '(all files)'
            : gtsContents[0].path;
        errors.push({
          file: firstFile,
          line: 0,
          column: 0,
          message: `Glint check failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        filesWithErrors.add(firstFile);
      }
    }
  }

  for (let jsonUrl of jsonFiles) {
    let readResult = await readSource(jsonUrl);
    if (!readResult.ok) {
      errors.push({
        file: jsonUrl,
        line: 0,
        column: 0,
        message: `Could not read ${jsonUrl}: ${readResult.error}`,
      });
      filesWithErrors.add(jsonUrl);
      continue;
    }
    let jsonErrors = parseJsonFile(jsonUrl, readResult.content);
    for (let e of jsonErrors) {
      errors.push(e);
      filesWithErrors.add(e.file);
    }
  }

  return {
    status: errors.length === 0 ? 'passed' : 'failed',
    filesChecked: parseableFiles.length,
    filesWithErrors: filesWithErrors.size,
    errorCount: errors.length,
    durationMs: Date.now() - startedAt,
    parseableFiles,
    errors,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

async function discoverParseableGtsFiles(
  realmUrl: string,
  pm: ProfileManager,
): Promise<string[]> {
  let mtimesUrl = `${realmUrl}_mtimes`;
  let response = await pm.authedRealmFetch(mtimesUrl, {
    method: 'GET',
    headers: { Accept: SupportedMimeType.Mtimes },
  });
  if (!response.ok) {
    let body = await response.text().catch(() => '(no body)');
    throw new Error(
      `_mtimes returned HTTP ${response.status}: ${body.slice(0, 300)}`,
    );
  }
  let json = (await response.json()) as {
    data?: { attributes?: { mtimes?: Record<string, number> } };
  };
  let mtimes =
    json?.data?.attributes?.mtimes ??
    (json as unknown as Record<string, number>);

  let filenames: string[] = [];
  for (let fullUrl of Object.keys(mtimes)) {
    if (!fullUrl.startsWith(realmUrl)) continue;
    let relativePath = fullUrl.slice(realmUrl.length);
    if (!relativePath || relativePath.endsWith('/')) continue;
    if (PARSEABLE_GTS_EXTENSIONS.some((ext) => relativePath.endsWith(ext))) {
      filenames.push(relativePath);
    }
  }
  return filenames.sort();
}

async function discoverJsonExampleFiles(
  realmUrl: string,
  pm: ProfileManager,
): Promise<string[]> {
  // The realm's source POST returns once writes are durable, but the
  // search index settles asynchronously. Right after a `boxel realm
  // push`, a search for Spec cards may still see the pre-push state
  // and return zero results, which would make us silently skip the
  // freshly-pushed linkedExamples. Bounded-poll for up to ~30s while
  // the result is OK but empty so the index has a chance to catch up.
  let searchResult = await retryWithPoll(
    () =>
      search(realmUrl, { filter: { type: SPEC_TYPE } }, { profileManager: pm }),
    (r) => r.ok && (r.data?.length ?? 0) === 0,
  );
  if (!searchResult.ok) {
    return [];
  }

  let specs: SpecExampleInfo[] = [];
  for (let card of searchResult.data ?? []) {
    let specId = (card as Record<string, unknown>).id as string | undefined;
    if (!specId) continue;

    let attributes = (card as Record<string, unknown>).attributes as
      | Record<string, unknown>
      | undefined;
    if (!attributes) continue;
    let specType = attributes.specType as string | undefined;
    if (specType === 'field') continue;

    let relationships = (card as Record<string, unknown>).relationships as
      | Record<string, unknown>
      | undefined;
    let rawExampleUrls = extractLinkedExamples(relationships);
    let specCardUrl = new URL(specId, realmUrl).href;
    let exampleUrls: string[] = [];
    for (let rawUrl of rawExampleUrls) {
      let absoluteUrl = new URL(rawUrl, specCardUrl).href;
      if (absoluteUrl.startsWith(realmUrl)) {
        exampleUrls.push(absoluteUrl.slice(realmUrl.length));
      }
    }
    specs.push({ specId, exampleUrls });
  }

  let urls: string[] = [];
  for (let spec of specs) {
    for (let url of spec.exampleUrls) {
      let normalized = url.endsWith(PARSEABLE_JSON_EXTENSION)
        ? url
        : `${url}${PARSEABLE_JSON_EXTENSION}`;
      if (!urls.includes(normalized)) urls.push(normalized);
    }
  }
  return urls.sort();
}

function extractLinkedExamples(
  relationships: Record<string, unknown> | undefined,
): string[] {
  if (!relationships) return [];
  let urls: string[] = [];
  for (let i = 0; ; i++) {
    let entry = relationships[`linkedExamples.${i}`] as
      | { links?: { self?: string } }
      | undefined;
    if (!entry?.links?.self) break;
    urls.push(entry.links.self);
  }
  if (urls.length === 0) {
    let examples = relationships['linkedExamples'] as
      | { links?: { self?: string } }
      | undefined;
    if (examples?.links?.self) urls.push(examples.links.self);
  }
  return urls;
}

// ---------------------------------------------------------------------------
// Source reading
// ---------------------------------------------------------------------------

async function fetchSource(
  realmUrl: string,
  path: string,
  pm: ProfileManager,
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  try {
    let readUrl = new URL(path, realmUrl).href;
    let response = await pm.authedRealmFetch(readUrl, {
      method: 'GET',
      headers: { Accept: SupportedMimeType.CardSource },
    });
    if (!response.ok) {
      let body = await response.text().catch(() => '(no body)');
      return {
        ok: false,
        error: `HTTP ${response.status}: ${body.slice(0, 300)}`,
      };
    }
    return { ok: true, content: await response.text() };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Glint (ember-tsc) type checking
// ---------------------------------------------------------------------------

/**
 * Locate an installed package's root by walking `node_modules` up the
 * ancestor chain from the CLI, exactly as Node's own resolver does — so
 * it finds the package whether it's nested in the CLI's node_modules or
 * hoisted to the install root, and (unlike `require.resolve`) it also
 * finds type-only `@types/*` packages, which have no runtime entry.
 * Returns undefined when the package isn't installed (a card importing it
 * then gets a normal "Cannot find module" diagnostic).
 */
function resolvePackageRoot(pkg: string): string | undefined {
  let dir = BOXEL_CLI_PATH;
  for (;;) {
    let candidate = join(dir, 'node_modules', pkg);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    let parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Assemble the temp workspace's `node_modules` by symlinking each
 * resolvable runtime dep individually. Unlike a single node_modules
 * symlink, this gathers deps that a published install may have split
 * across the nested and hoisted node_modules (see CLI_DEPENDENCY_PACKAGES).
 */
function linkResolvedDeps(nodeModulesDir: string): void {
  mkdirSync(nodeModulesDir, { recursive: true });
  for (let pkg of CLI_DEPENDENCY_PACKAGES) {
    let root = resolvePackageRoot(pkg);
    if (!root) continue;
    let dest = join(nodeModulesDir, pkg);
    mkdirSync(dirname(dest), { recursive: true }); // scoped pkgs → @scope dir
    symlinkSync(root, dest);
  }
}

/**
 * Run `ember-tsc --noEmit` against a set of `.gts` / `.gjs` / `.ts`
 * files in a temp dir. Makes the CLI's runtime deps resolvable in the
 * workspace and writes a tsconfig with the same monorepo path mappings
 * the realm uses at runtime, then parses TS diagnostics from stdout.
 */
interface RunGlintCheckOptions {
  /**
   * Reads where each prefix realm is served, as the realm server's prefix map
   * has it; the staging calls it only when a file references a prefix realm
   * (see `StageRealmSourcesOptions.readPrefixRealmURLs`). Without it,
   * realm-prefixed imports fall back to the ambient shim.
   */
  readPrefixRealmURLs?: () => Promise<Record<string, string> | undefined>;
  fetchFn?: typeof globalThis.fetch;
  /** Identity behind `fetchFn`, partitioning the realm-source memo. */
  cacheScope?: string;
  /** Kill ember-tsc after this long; a busy host may need more than the default. */
  timeoutMs?: number;
}

export const DEFAULT_GLINT_TIMEOUT_MS = 120_000;

class GlintTimeoutError extends Error {}

// Exported for tests: the realm-prefixed staging behavior can only be pinned
// with an injected fetch, and the CLI surface (a subprocess) has nowhere to
// inject one.
export async function runGlintCheck(
  files: { path: string; content: string }[],
  glintOptions: RunGlintCheckOptions = {},
): Promise<{ errors: ParseError[]; warnings: string[] }> {
  let timeoutMs = glintOptions.timeoutMs ?? DEFAULT_GLINT_TIMEOUT_MS;
  let tempDir = mkdtempSync(join(tmpdir(), 'boxel-parse-'));

  try {
    for (let file of files) {
      let pathError = validateRealmRelativePath(file.path);
      if (pathError) {
        throw new Error(pathError);
      }
      let normalized = join(tempDir, file.path);
      let resolved = resolve(normalized);
      if (!resolved.startsWith(tempDir + '/')) {
        throw new Error(
          `Path "${file.path}" resolves outside the parse workspace and was rejected.`,
        );
      }
      mkdirSync(dirname(resolved), { recursive: true });
      writeFileSync(resolved, file.content, 'utf8');
    }

    let { realmPaths, warnings: stagingWarnings } = await stageRealmSources({
      tempDir,
      files,
      prefixes: RESOLVABLE_PREFIXES,
      readPrefixRealmURLs:
        glintOptions.readPrefixRealmURLs ?? (async () => undefined),
      fetchFn: glintOptions.fetchFn,
      cacheScope: glintOptions.cacheScope,
      onWarn: (message) => cliLog.warn(message),
    });

    let warnings: string[] = [...stagingWarnings];

    let tsconfig = {
      compilerOptions: {
        target: 'es2022',
        allowJs: true,
        moduleResolution: 'bundler',
        allowSyntheticDefaultImports: true,
        noEmit: true,
        baseUrl: '.',
        module: 'es2022',
        strict: true,
        experimentalDecorators: true,
        skipLibCheck: true,
        noUnusedLocals: false,
        noUnusedParameters: false,
        // Bundled `@cardstack/bxl` source imports its siblings by
        // explicit `.ts` specifier. Without this each of those is a
        // TS5097 — none reaches the caller (they're outside the temp
        // dir, so the loop below drops them), but they still count
        // toward `inputDiagnosticLines`, which is what tells a real
        // "glint resolved nothing" breakage from a clean run. Safe
        // under `noEmit`, and it keeps that signal meaningful.
        allowImportingTsExtensions: true,
        // `qunit-dom` augments QUnit's `Assert` with `.dom(...)`.
        // Workspaces routinely include `.test.gts` files that call
        // `assert.dom(...)` without importing qunit-dom directly (they
        // rely on the ambient augmentation), and parse type-checks every
        // discovered `.gts` — so the type lib has to be loaded here or
        // those tests fail with "Property 'dom' does not exist on type
        // 'Assert'". It resolves because qunit-dom is a runtime
        // dependency of boxel-cli, reachable via the node_modules
        // resolution above. `@cardstack/local-types` is workspace-only
        // and fed via `include` below instead of here.
        types: ['qunit-dom'],
        paths: {
          ...realmPaths,
          '@cardstack/base/*': [`${BASE_PKG_PATH}/*`],
          'https://cardstack.com/base/*': [`${BASE_PKG_PATH}/*`],
          '@cardstack/runtime-common': [`${RUNTIME_COMMON_PATH}/index`],
          '@cardstack/runtime-common/*': [`${RUNTIME_COMMON_PATH}/*`],
          '@cardstack/bxl': [`${BXL_PATH}/index`],
          '@cardstack/bxl/*': [`${BXL_PATH}/*`],
          // Only the shimmed entry points, not a `/*` pattern: another
          // subpath must fail to resolve, since no shim would serve it.
          ...motionEntryPointPaths({
            glimmerMotion: GLIMMER_MOTION_PATH,
            choreo: CHOREO_PATH,
            choreoPlayer: CHOREO_PLAYER_PATH,
          }),
          '@cardstack/host/tests/*': [`${HOST_TESTS_PATH}/*`],
          '@cardstack/host/*': [`${HOST_APP_PATH}/*`],
          // The host registers each tool module under both its
          // `tools/` specifier and the pre-rename `commands/` one, so
          // card content that still carries the old spelling loads.
          // Both aliases therefore target `tools/`, which is where the
          // modules live.
          '@cardstack/boxel-host/commands/*': [`${HOST_APP_PATH}/tools/*`],
          // Card code imports host tools as
          // `@cardstack/boxel-host/tools/<name>`.
          '@cardstack/boxel-host/tools/*': [`${HOST_APP_PATH}/tools/*`],
          // Host library modules card code may import (e.g.
          // `lib/pdfjs-loader`); `lib` is among the bundled host-app
          // subdirs.
          '@cardstack/boxel-host/lib/*': [`${HOST_APP_PATH}/lib/*`],
          '@cardstack/boxel-ui/*': [`${BOXEL_UI_PATH}/*`],
          ...(BOXEL_ICONS_PATHS
            ? { '@cardstack/boxel-icons/*': BOXEL_ICONS_PATHS }
            : {}),
          '*': [`${HOST_TYPES_PATH}/*`],
        },
      },
      include: [
        '**/*.ts',
        '**/*.gts',
        '**/*.gjs',
        `${LOCAL_TYPES_PATH}/**/*.d.ts`,
        ...(SHIMS_PATH ? [`${SHIMS_PATH}/**/*.d.ts`] : []),
      ],
      exclude: ['node_modules', REALM_CACHE_DIR],
    };
    writeFileSync(
      join(tempDir, 'tsconfig.json'),
      JSON.stringify(tsconfig, null, 2),
      'utf8',
    );

    if (BUNDLED_TYPES_DIR) {
      // Published install: deps may be split across nested + hoisted
      // node_modules, so resolve and link each individually.
      linkResolvedDeps(join(tempDir, 'node_modules'));
    } else {
      // Monorepo dev: host's node_modules has the full set in one place.
      symlinkSync(HOST_NODE_MODULES_PATH, join(tempDir, 'node_modules'));
    }

    // Resolve the package's JS bin entry directly and run it with
    // `node`. Avoids the `.bin/ember-tsc` shim, which is a shell script
    // on POSIX and `ember-tsc.cmd` on Windows — invoking it cross-
    // platform via execFile is fiddly. The package's `bin/ember-tsc.js`
    // is the same JS the shim ultimately exec()s into, and using it
    // directly works everywhere Node runs.
    //
    // `@glint/ember-tsc`'s package.json has a catch-all `exports`
    // entry (`./*` → `./lib/*.js`) that swallows both `package.json`
    // and `bin/ember-tsc.js` lookups (turning the latter into the
    // nonexistent `bin/ember-tsc.js.js`). Resolve the package's main
    // entry — which IS in the exports map — and walk back to the
    // package root to find the bin file deterministically.
    let mainEntry = require.resolve('@glint/ember-tsc', {
      paths: [BOXEL_CLI_PATH],
    });
    // mainEntry is `<pkg>/lib/index.js`; pkg root is two levels up.
    let pkgRoot = resolve(dirname(mainEntry), '..');
    let emberTscEntry = join(pkgRoot, 'bin', 'ember-tsc.js');

    let { output, exitedWithError } = await new Promise<{
      output: string;
      exitedWithError: boolean;
    }>((resolvePromise, reject) => {
      let child = execFile(
        process.execPath,
        [
          emberTscEntry,
          '--noEmit',
          '--project',
          join(tempDir, 'tsconfig.json'),
        ],
        {
          cwd: tempDir,
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (child.killed || error?.killed) {
            reject(
              new GlintTimeoutError(
                `type-check timed out after ${timeoutMs / 1000}s (raise it with --timeout <seconds>)`,
              ),
            );
            return;
          }
          if (error && !stdout && !stderr) {
            reject(new Error(`ember-tsc execution failed: ${error.message}`));
            return;
          }
          resolvePromise({
            output: stdout + stderr,
            exitedWithError: !!error,
          });
        },
      );
    });

    let { diagnostics, stagedWarning, silentSetupFailure } =
      collectGateDiagnostics({ output, exitedWithError, tempDir, files });
    let errors: ParseError[] = diagnostics.map((diagnostic) => ({
      file: diagnostic.file,
      line: diagnostic.line,
      column: diagnostic.column,
      message: explainDiagnostic(diagnostic),
    }));
    if (stagedWarning) {
      warnings.push(stagedWarning);
    }

    if (silentSetupFailure) {
      let truncatedOutput = output.slice(0, 500).trim();
      errors.push({
        file: files[0]?.path ?? 'unknown',
        line: 0,
        column: 0,
        message: `ember-tsc exited with errors but produced no TS diagnostics. Check the tsconfig paths and node_modules symlink. Output: ${truncatedOutput}`,
      });
    }

    return { errors, warnings };
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}

/**
 * Turn a few cryptic TS diagnostics into actionable guidance for card
 * authors. The raw text is accurate but doesn't say what to change. The
 * guidance follows the headline, ahead of tsc's elaboration lines.
 */
export function explainDiagnostic(diagnostic: TscDiagnostic): string {
  let headline = diagnostic.message;
  // TS1206 "Decorators are not valid here." Card code hits this when a
  // decorator (`@tracked`, `@field`) sits on a member of a format-class
  // *expression* (`static isolated = class { … }`). TypeScript's legacy
  // decorators are only allowed on class *declarations*, so this pattern
  // can't type-check even though it runs. The fix is to move the reactive
  // state into a top-level component the format class renders.
  if (diagnostic.code === 'TS1206') {
    headline +=
      ` Decorators like @tracked aren't allowed inside a ` +
      `format-class expression (e.g. \`static isolated = class { … }\`). ` +
      `Move reactive state into a top-level component that the format ` +
      `class renders.`;
  }
  return [headline, ...diagnostic.elaboration].join('\n');
}

// ---------------------------------------------------------------------------
// JSON document validation
// ---------------------------------------------------------------------------

function parseJsonFile(filename: string, source: string): ParseError[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    let message = err instanceof Error ? err.message : String(err);
    return [
      {
        file: filename,
        line: 0,
        column: 0,
        message: `Invalid JSON: ${message}`,
      },
    ];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return [
      {
        file: filename,
        line: 0,
        column: 0,
        message: 'Card document must be a JSON object',
      },
    ];
  }
  return validateCardDocumentStructure(
    filename,
    parsed as { data: Record<string, unknown> },
  );
}

function validateCardDocumentStructure(
  filename: string,
  doc: { data: Record<string, unknown> },
): ParseError[] {
  let errors: ParseError[] = [];
  let data = doc.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    errors.push({
      file: filename,
      line: 0,
      column: 0,
      message: 'Card document must have a "data" object',
    });
    return errors;
  }
  let dataObj = data as Record<string, unknown>;
  if (typeof dataObj.type !== 'string') {
    errors.push({
      file: filename,
      line: 0,
      column: 0,
      message: 'Card document "data.type" must be a string',
    });
  }
  let meta = dataObj.meta as Record<string, unknown> | undefined;
  if (typeof meta !== 'object' || meta === null) {
    errors.push({
      file: filename,
      line: 0,
      column: 0,
      message: 'Card document must have a "data.meta" object',
    });
  } else {
    let adoptsFrom = meta.adoptsFrom as Record<string, unknown> | undefined;
    if (typeof adoptsFrom !== 'object' || adoptsFrom === null) {
      errors.push({
        file: filename,
        line: 0,
        column: 0,
        message:
          'Card document must have a "data.meta.adoptsFrom" object with "module" and "name"',
      });
    } else {
      if (typeof adoptsFrom.module !== 'string') {
        errors.push({
          file: filename,
          line: 0,
          column: 0,
          message: '"data.meta.adoptsFrom.module" must be a string',
        });
      }
      if (typeof adoptsFrom.name !== 'string') {
        errors.push({
          file: filename,
          line: 0,
          column: 0,
          message: '"data.meta.adoptsFrom.name" must be a string',
        });
      }
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Workspace-mode helpers (read from local disk instead of the realm)
// ---------------------------------------------------------------------------

export function discoverWorkspaceGtsFiles(workspaceDir: string): string[] {
  let results: string[] = [];
  walkWorkspaceFiles(workspaceDir, (rel) => {
    if (PARSEABLE_GTS_EXTENSIONS.some((ext) => rel.endsWith(ext))) {
      results.push(rel);
    }
  });
  return results.sort();
}

function discoverWorkspaceJsonInstanceFiles(workspaceDir: string): string[] {
  // In workspace mode we don't have realm search to find Spec
  // linkedExamples. We approximate by validating every `.json` file
  // that lives next to a card definition (i.e. in any subdir other
  // than `Validations/`, which holds artifact cards that aren't card
  // instances). The agent's normal layout puts instances under
  // `<CardType>/<slug>.json` and Specs under `Spec/<slug>.json`, both
  // of which we want to JSON-validate. Anything wrong here surfaces
  // as a card-document structural error, never a type error.
  let results: string[] = [];
  walkWorkspaceFiles(workspaceDir, (rel) => {
    if (!rel.endsWith(PARSEABLE_JSON_EXTENSION)) return;
    // Skip non-card JSON: tooling/metadata files, the realm-sync
    // sidecar `.boxel-sync.json` written by `boxel realm pull/push`,
    // and `Validations/*` artifact cards (we wrote those ourselves
    // and don't want to re-validate them against the current spec —
    // they reference now-obsolete schemas).
    let basename = rel.split('/').pop()!;
    if (
      basename === 'tsconfig.json' ||
      basename === 'package.json' ||
      basename === 'realm.json' ||
      basename === 'index.json' ||
      basename === '.boxel-sync.json'
    ) {
      return;
    }
    if (rel.startsWith('Validations/')) return;
    results.push(rel);
  });
  return results.sort();
}

function walkWorkspaceFiles(root: string, visit: (rel: string) => void): void {
  // Resolve to an absolute root so `relative()` produces correct
  // workspace-relative paths regardless of whether the caller passed
  // `.`, a relative path, or an absolute one. Manual string slicing
  // is hostile to `.` (because `join('.', 'X')` returns `'X'`, not
  // `'./X'`, so `slice('.'.length + 1)` eats the first 2 chars of
  // 'X' — observed bug in development).
  let absRoot = resolve(root);
  let walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (let entry of entries) {
      let full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Local-only dirs (.boxel-history, .git, node_modules, …) aren't realm source.
        if (isSkippableDir(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        // Normalize to POSIX `/` separators. Realm-relative paths
        // throughout the codebase use `/`, and `validateRealmRelativePath`
        // (called downstream by `runGlintCheck`) rejects backslashes.
        // On Windows, `relative()` returns native `\`-separated paths
        // — convert before forwarding.
        let rel = relative(absRoot, full).split(sep).join('/');
        visit(rel);
      }
    }
  };
  walk(absRoot);
}

function readWorkspaceSource(
  workspaceDir: string,
  path: string,
): { ok: true; content: string } | { ok: false; error: string } {
  let abs = join(workspaceDir, path);
  let normalized = resolve(abs);
  if (!normalized.startsWith(resolve(workspaceDir) + '/')) {
    return { ok: false, error: 'path resolves outside workspace' };
  }
  try {
    return { ok: true, content: readFileSync(normalized, 'utf8') };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function safeIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function emptyErrorResult(message: string): ParseRealmResult {
  return {
    status: 'error',
    filesChecked: 0,
    filesWithErrors: 0,
    errorCount: 0,
    durationMs: 0,
    parseableFiles: [],
    errors: [],
    warnings: [],
    errorMessage: message,
  };
}

// ---------------------------------------------------------------------------
// CLI surface
// ---------------------------------------------------------------------------

interface ParseCliOptions {
  realm?: string;
  workspace?: string;
  timeout?: string;
  json?: boolean;
}

// Continuation lines (tsc's elaboration, or a multi-line warning) hang under
// the first line's text rather than under the label. `--json` carries the
// message as is.
function hangingIndent(label: string, text: string): string {
  let pad = ' '.repeat(label.length);
  return text
    .split('\n')
    .map((line, i) => (i === 0 || line.trim() === '' ? line : pad + line))
    .join('\n');
}

export function formatParseError(e: ParseError): string {
  let label = `  error ${e.line}:${e.column} `;
  return `  ${FG_RED}error${RESET} ${e.line}:${e.column} ${hangingIndent(label, e.message)}`;
}

export function formatParseWarning(warning: string): string {
  return `${DIM}warning${RESET} ${hangingIndent('warning ', warning)}`;
}

/** `--timeout <seconds>` → ms; throws on anything but a positive number. */
export function parseTimeoutOption(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  let seconds = Number(raw);
  if (!(Number.isFinite(seconds) && seconds > 0)) {
    throw new Error('--timeout must be a positive number of seconds');
  }
  return seconds * 1000;
}

export function registerParseCommand(program: Command): void {
  program
    .command('parse')
    .description(
      "Type-check .gts / .gjs / .ts files with glint, plus validate the document structure of any .json card instances. Defaults to reading from the current working directory — the factory's pre-push validator (write files locally, parse, fix, then push). Pass --realm <url> to fetch source from a realm over HTTP instead, or --workspace <dir> to point at a non-cwd directory.",
    )
    .argument(
      '[path]',
      'Optional workspace-relative (default) or realm-relative (with --realm) file path. When omitted, parses every parseable file in the workspace / realm.',
    )
    .option(
      '--realm <realm-url>',
      'Fetch source from this realm over HTTP instead of reading from the workspace.',
    )
    .option(
      '--workspace <dir>',
      'Read source from this directory (default: cwd). Ignored when --realm is set.',
    )
    .option(
      '--timeout <seconds>',
      'Kill the type-check after this many seconds (default: 120).',
    )
    .option('--json', 'Output structured JSON result')
    .action(async (path: string | undefined, opts: ParseCliOptions) => {
      let result: ParseRealmResult;
      let timeoutMs: number | undefined;
      try {
        timeoutMs = parseTimeoutOption(opts.timeout);
      } catch (err) {
        console.error(
          `${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }
      try {
        result = await parseRealm(opts.realm, {
          ...(path ? { path } : {}),
          ...(opts.workspace ? { workspace: opts.workspace } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
        });
      } catch (err) {
        console.error(
          `${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }

      if (opts.json) {
        cliLog.output(JSON.stringify(result, null, 2));
        if (result.status !== 'passed') {
          process.exit(1);
        }
        return;
      }

      if (result.errorMessage) {
        console.error(`${FG_RED}Error:${RESET} ${result.errorMessage}`);
        process.exit(1);
      }

      // Warnings are part of the verdict, not stderr noise: a green run with
      // warnings passed against an incomplete realm module graph, and the
      // author deciding whether that matters needs them next to the verdict
      // line rather than scrolled past above it.
      for (let warning of result.warnings) {
        console.log(formatParseWarning(warning));
      }

      if (result.errors.length === 0) {
        console.log(
          `${DIM}No parse errors (${result.filesChecked} file(s) checked${
            result.warnings.length > 0
              ? `; ${result.warnings.length} warning(s) above`
              : ''
          }).${RESET}`,
        );
        return;
      }

      let currentFile: string | undefined;
      for (let e of result.errors) {
        if (e.file !== currentFile) {
          currentFile = e.file;
          console.log(`\n${DIM}${e.file}${RESET}`);
        }
        console.log(formatParseError(e));
      }

      console.log(
        `\n${DIM}${result.errorCount} error(s) across ${result.filesWithErrors} of ${result.filesChecked} file(s)${RESET}`,
      );

      if (result.errorCount > 0) {
        process.exit(1);
      }
    });
}

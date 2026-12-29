// The lint engines themselves: ESLint, Prettier and ember-template-lint,
// configured from host's lint config. This module runs inside the lint thread
// (see `lint-thread.ts`), so everything the engines allocate counts against
// that thread's heap limit rather than the worker process's.

import type { Linter } from 'eslint';
import { AsyncLocalStorage } from 'node:async_hooks';
import Module from 'node:module';
import { delimiter, extname, resolve } from 'node:path';

import type { ImportedTargets } from '../definition-resolver/imported-targets.ts';
import type { LintMessage, LintResult } from './lint.ts';

import { resolvePrettierConfig } from '../prettier-config.ts';

// ---------------------------------------------------------------------------
// Host config — single source of truth shared with `pnpm run lint`
// ---------------------------------------------------------------------------

// runtime-common lives at <repo>/packages/runtime-common; host is its sibling.
const HOST_PKG = resolve(import.meta.dirname, '..', '..', 'host');
const HOST_ESLINT_CONFIG = resolve(HOST_PKG, 'eslint.config.mjs');
const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
export const LINT_ANCHOR = resolve(HOST_PKG, '__realm__');

const DEFINITION_SYNTAX_RULE_ID = '@cardstack/boxel/definition-syntax';
const MISSING_IMPORT_RULE_ID = '@cardstack/boxel/missing-card-api-import';
const CHECK_RULE_IDS = new Set([
  DEFINITION_SYNTAX_RULE_ID,
  MISSING_IMPORT_RULE_ID,
]);

// What a lint imports for a module and no definition is read from: a template's
// component extends the first, and the second shapes editing and display.
const NAMES_NOT_READ = new Set(['Component', 'enumConfig']);

// Whether the lint running is a check of a module's definitions, which runs
// only the rules above and fixes nothing. A check and a lint share one ESLint
// instance, because an instance keeps the last module it parsed, and the lint
// thread's heap has no room for two large ones. The instance runs several
// lints at once, so the mode belongs to the call.
const checkingDefinitions = new AsyncLocalStorage<boolean>();

// The line breaks ESLint counts lines by.
const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/;

// pnpm doesn't hoist transitive deps, so plugins host's template-lint config
// names by string won't resolve from here. Mirror pnpm's own bin shim: add
// .pnpm/node_modules to NODE_PATH. (ESLint's flat config imports its plugins,
// so it needs none of this.)
let nodePathReady = false;
function ensurePnpmNodePath() {
  if (nodePathReady) return;
  const pnpmNodeModules = resolve(
    REPO_ROOT,
    'node_modules',
    '.pnpm',
    'node_modules',
  );
  process.env.NODE_PATH = process.env.NODE_PATH
    ? `${pnpmNodeModules}${delimiter}${process.env.NODE_PATH}`
    : pnpmNodeModules;
  // _initPaths is a private but stable Node API used by the official
  // pnpm shim. It re-reads NODE_PATH into Module.globalPaths.
  (Module as unknown as { _initPaths(): void })._initPaths();
  nodePathReady = true;
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

// The steps of loading the engines, which a thread does once, when it starts.
export type EngineStage =
  | 'eslint-module'
  | 'call-api-plugin'
  | 'eslint-config'
  | 'prettier-module'
  | 'template-lint-engine';

// The passes of one lint, each reported as it completes.
export type LintPass =
  | 'eslint-fix'
  | 'prettier'
  | 'eslint-settle'
  | 'template-lint';

let reportEngineStage: (stage: EngineStage) => void = () => {};

// Loads every engine, reporting each step as it completes. A thread calls this
// once, when it starts, so that loading is a phase of its own rather than part
// of whichever lint happens to need an engine first.
export async function loadEngines(
  onStage: (stage: EngineStage) => void,
): Promise<void> {
  reportEngineStage = onStage;
  try {
    await getESLint();
    await import(/* webpackIgnore: true */ 'prettier');
    onStage('prettier-module');
    await getTemplateLinter();
  } finally {
    reportEngineStage = () => {};
  }
}

// ---------------------------------------------------------------------------
// Engine caches — config resolution + plugin loading is heavy and never
// changes at runtime, so we instantiate once per lint thread.
// ---------------------------------------------------------------------------

interface LoadedESLint {
  eslint: any;
  // The plugin's, for the rule that checks what a module imports.
  withImportedTargets<T>(names: ImportedTargets | undefined, lint: () => T): T;
  // The plugin's, for `no-unused-imports` in a final source (`LintArgs.final`).
  withFinalSource<T>(lint: () => T): T;
  definitionReferenceURL(code: string): string;
}

let eslintPromise: Promise<LoadedESLint> | undefined;
async function getESLint(): Promise<LoadedESLint> {
  if (eslintPromise) return eslintPromise;
  eslintPromise = initESLint();
  return eslintPromise;
}

async function initESLint(): Promise<LoadedESLint> {
  // Load the ESLint that host lints with.
  const hostRequire = Module.createRequire(resolve(HOST_PKG, 'package.json'));
  const { ESLint } = hostRequire('eslint');
  // The instance host's config registers: flat config refuses a second
  // object under the same plugin name.
  const boxelPlugin = hostRequire('@cardstack/eslint-plugin-boxel');
  reportEngineStage('eslint-module');

  const importMappingConfig = await import(
    // @ts-ignore no types for the import-mapping config
    /* webpackIgnore: true */ '../etc/eslint/missing-card-api-import-config.js'
  );
  const importMappings = (importMappingConfig.default ?? importMappingConfig)
    .importMappings;
  const invokablesConfig = await import(
    // @ts-ignore no types for the invokables config
    /* webpackIgnore: true */ '../etc/eslint/missing-invokables-config.js'
  );
  const { invokables } = invokablesConfig.default ?? invokablesConfig;
  // The `callApi` rules run lowering's own code, which reaches all of
  // runtime-common and BXL. The specifier is computed so that a package
  // type-checking this engine from outside (postgres, with an older `lib`)
  // doesn't type-check that whole graph too; runtime-common checks
  // `lint-call-api.ts` itself.
  const { callApiLintPlugin } = (await import(
    /* webpackIgnore: true */ new URL('./lint-call-api.ts', import.meta.url)
      .href
  )) as { callApiLintPlugin: { rules: Record<string, unknown> } };
  reportEngineStage('call-api-plugin');

  const eslint = new ESLint({
    cwd: HOST_PKG,
    overrideConfigFile: HOST_ESLINT_CONFIG,
    fix: () => !checkingDefinitions.getStore(),
    ruleFilter: ({ ruleId }: { ruleId: string }) =>
      !checkingDefinitions.getStore() || CHECK_RULE_IDS.has(ruleId),
    // Submission/realm files are in-memory; don't apply host's ignores to
    // them.
    ignore: false,
    overrideConfig: {
      // Card source often has eslint-disable comments for rules host turns
      // off. With fix: true, reporting them as unused would delete them from
      // the returned source.
      linterOptions: { reportUnusedDisableDirectives: 'off' },
      plugins: {
        '@cardstack/boxel': boxelPlugin,
        // Rules that run lowering's own code, so they live beside it rather
        // than in the published ESLint plugin.
        '@cardstack/boxel-operations': callApiLintPlugin,
      },
      rules: {
        // Prettier runs as a separate pass after ESLint (see lintOne); folding
        // it in lets the prettier plugin see a mid-fix file (e.g. a not-yet-
        // deduped duplicate import) and throw.
        'prettier/prettier': 'off',
        // Realm files are flat, not laid out like host's tree, so this rule
        // misreads a realm test file (foo.test.gts, no tests/ dir) as
        // production code and rejects its legitimate test-support imports.
        'ember/no-test-support-import': 'off',
        // Rules host gets from eslint:recommended that existing card code
        // trips. An error fails a submission, so they stay off for realm
        // content until card code is fixed.
        'no-constant-binary-expression': 'off',
        'no-empty-static-block': 'off',
        'no-new-native-nonconstructor': 'off',
        'no-unused-private-class-members': 'off',
        // eslint:recommended rules host's own source is held to and realm
        // content isn't. Neither marks a defect in a card, and neither has an
        // autofix, so an error would fail a submission of a card that works.
        // `no-unassigned-vars` stays on: reading a variable nothing assigns
        // is always a bug.
        //
        // A value assigned and then overwritten unread is dead code, not a
        // wrong result.
        'no-useless-assignment': 'off',
        // Card code reports a failure by its message; a rethrow without the
        // caught error as `cause` loses only the original stack.
        'preserve-caught-error': 'off',
        // Realm-submission autofixes host's ESLint config omits (host source
        // authors its own imports; realm content gets them injected).
        '@cardstack/boxel/missing-card-api-import': [
          'error',
          { importMappings },
        ],
        '@cardstack/boxel/no-duplicate-imports': 'error',
        // Generated card code routinely carries unused imports (the import
        // block streams before the template, so plans drift), and each one
        // reported is a fix round. Each save is linted on its own, so an
        // import may be unused only until a later edit uses it. The rule
        // removes only the imports the inject rules put back when a usage
        // appears (`restorableImports`); an invokable comes back only from a
        // use inside `<template>`. Any other unused import, such as a
        // sibling module or a Pret UI component, is kept and not reported.
        // The card compiler drops an import none of whose bindings is used,
        // so a kept import doesn't evaluate its module until something uses
        // it; a module imported for its effects alone is imported bare. A
        // final source (`LintArgs.final`, as a submission is linted) has no
        // edit to come, so there every unused import is removed. Unused
        // *variables* stay reported via @typescript-eslint/no-unused-vars —
        // deleting those would change behavior. A removed declaration is
        // deleted whole only for platform module namespaces that are known
        // side-effect-free; any other module keeps a bare side-effect import
        // so its top-level code still runs.
        '@cardstack/boxel/no-unused-imports': [
          'error',
          {
            restorableImports: { ...importMappings, ...invokables },
            sideEffectFreeModules: [
              '@cardstack/base/*',
              // eslint-disable-next-line @cardstack/boxel/no-url-form-base-imports -- recognizes legacy alias imports in submitted code
              'https://cardstack.com/base/*',
              '@cardstack/boxel-ui/*',
              '@cardstack/boxel-icons/*',
              '@cardstack/pretui/helpers',
            ],
          },
        ],
        // Off, a warning or an error, by the indexing rollout stage
        // (ADR 066 §1.10).
        ...boxelPlugin.configs.definitions.rules,
        '@cardstack/boxel/no-css-position-fixed': 'warn',
        '@cardstack/boxel/no-forbidden-head-tags': 'warn',
        '@cardstack/boxel/no-literal-realm-urls': 'error',
        '@cardstack/boxel-operations/call-api': 'error',
        '@cardstack/boxel-operations/call-api-advice': 'warn',
      },
    },
  });
  // ESLint loads the plugins and parser a config names on first use. Resolve
  // the config for a realm file here, so that load is a stage of its own
  // rather than part of the first lint pass.
  await eslint.calculateConfigForFile(resolve(LINT_ANCHOR, 'input.gts'));
  reportEngineStage('eslint-config');
  return { eslint, ...boxelPlugin.utils };
}

let templateLinterPromise: Promise<any> | undefined;
async function getTemplateLinter(): Promise<any> {
  if (templateLinterPromise) return templateLinterPromise;
  templateLinterPromise = initTemplateLinter();
  return templateLinterPromise;
}

async function initTemplateLinter(): Promise<any> {
  ensurePnpmNodePath();
  const hostRequire = Module.createRequire(resolve(HOST_PKG, 'package.json'));
  const tlModule = hostRequire('ember-template-lint');
  const TemplateLinter = (tlModule as any).default ?? tlModule;
  // Host's config, minus no-whitespace-for-layout. That rule trims each
  // line of a text node before matching, so what it flags is adjacent
  // "space or &nbsp;" pairs in the authored text — never the newline plus
  // indentation that prettier's wrapping (the pass right before this one)
  // introduces. In realm content those &nbsp; runs are deliberate visual
  // spacing, the rule has no autofix, and its message ("Excess whitespace
  // detected") doesn't say which characters offend — so a model trying to
  // clear it tends to pick a whitespace-only rewrite, which prettier then
  // restores byte-for-byte, looping forever. The disable is uniform across
  // .gts/.gjs/.hbs on purpose: the rule keys on authored text, not on
  // whether the file went through the formatter, so gating it by extension
  // would lint identical text differently.
  const hostTemplateLintConfig = hostRequire('./.template-lintrc.js');
  reportEngineStage('template-lint-engine');
  return new TemplateLinter({
    workingDir: HOST_PKG,
    config: {
      ...hostTemplateLintConfig,
      rules: {
        ...hostTemplateLintConfig.rules,
        'no-whitespace-for-layout': false,
      },
    },
  });
}

// ---------------------------------------------------------------------------
// File-extension routing
// ---------------------------------------------------------------------------

const ESLINT_EXTENSIONS = new Set(['.js', '.ts', '.gjs', '.gts']);
const TEMPLATE_LINT_EXTENSIONS = new Set(['.hbs', '.gts', '.gjs']);

// Callers that gate work on whether a file reaches an engine at all (e.g. the
// submission lint fan-out) ask here, so coverage tracks routing.
export function isLintableFilename(filename: string): boolean {
  const ext = extname(filename).toLowerCase();
  return ESLINT_EXTENSIONS.has(ext) || TEMPLATE_LINT_EXTENSIONS.has(ext);
}

export async function lintOne(
  source: string,
  filename: string,
  onPass: (pass: LintPass) => void = () => {},
  importedTargets?: ImportedTargets,
  final?: boolean,
): Promise<LintResult> {
  const ext = extname(filename).toLowerCase();
  const messages: LintMessage[] = [];
  let working = source;
  let modified = false;
  let eslintMessages: Linter.LintMessage[] = [];

  if (ESLINT_EXTENSIONS.has(ext)) {
    // 1. ESLint autofix — dedup imports, inject missing card-api imports,
    //    resolve template invokables, etc.
    const fixed = await runESLint(working, filename, importedTargets, final);
    onPass('eslint-fix');
    if (typeof fixed.output === 'string' && fixed.output !== working) {
      working = fixed.output;
      modified = true;
    }
    // 2. Prettier as a separate pass over the now-fixed source.
    const formatted = await runPrettier(working, filename);
    onPass('prettier');
    if (formatted !== working) {
      working = formatted;
      modified = true;
    }
    // 3. Settle any fixes Prettier's reflow re-triggered, and collect the
    //    residual messages against the final formatted output.
    const settled = await runESLint(working, filename, importedTargets, final);
    onPass('eslint-settle');
    if (typeof settled.output === 'string' && settled.output !== working) {
      working = settled.output;
      modified = true;
    }
    eslintMessages = settled.messages;
  }

  if (TEMPLATE_LINT_EXTENSIONS.has(ext)) {
    const { output, messages: tlMessages } = await runTemplateLint(
      working,
      filename,
    );
    onPass('template-lint');
    if (typeof output === 'string' && output !== working) {
      working = output;
      modified = true;
      // The fixes can move the code ESLint reported on, so its messages are
      // collected again from the source this lint returns.
      if (eslintMessages.length > 0) {
        const moved = await runESLint(
          working,
          filename,
          importedTargets,
          final,
        );
        onPass('eslint-settle');
        working = moved.output ?? working;
        eslintMessages = moved.messages;
      }
    }
    for (const m of tlMessages) {
      messages.push({
        ruleId: m.rule ?? null,
        severity: (m.severity === 2 ? 2 : 1) as 1 | 2,
        message: m.message,
        line: m.line ?? 1,
        column: m.column ?? 1,
        endLine: m.endLine,
        endColumn: m.endColumn,
        source: 'template-lint',
      });
    }
  }

  messages.unshift(...eslintMessages.map(toLintMessage));

  const passed = !messages.some((m) => m.severity === 2);
  return {
    passed,
    output: working,
    fixed: modified,
    messages,
  };
}

// Checks a module's definitions in the source exactly as given: nothing is
// fixed or formatted, and lines and columns are the source's own. A source
// whose definitions can't be read gets the reason instead, so that it isn't
// mistaken for one with nothing to report: its parse error, or the platform
// names it uses and doesn't import.
export async function checkDefinitions(
  source: string,
  filename: string,
  importedTargets?: ImportedTargets,
): Promise<LintResult> {
  const messages: LintMessage[] = [];
  if (ESLINT_EXTENSIONS.has(extname(filename).toLowerCase())) {
    const { definitionReferenceURL } = await getESLint();
    const found = await checkingDefinitions.run(true, () =>
      runESLint(source, filename, importedTargets),
    );
    // Definitions are recognized by what the module imports, so without an
    // import that a lint would add, problems are missed or misreported.
    const missing = missingImports(source, found.messages);
    if (missing) {
      return {
        passed: false,
        output: source,
        fixed: false,
        messages: [missing],
      };
    }
    for (const m of found.messages) {
      // `ruleFilter` leaves in ESLint's complaints about the source's own
      // directive comments, such as one that names a rule the config lacks.
      if (m.ruleId !== DEFINITION_SYNTAX_RULE_ID && !m.fatal) {
        continue;
      }
      messages.push({
        ...toLintMessage(m),
        ...(m.messageId
          ? {
              code: m.messageId,
              url: definitionReferenceURL(m.messageId),
              fixable: m.fix !== undefined,
            }
          : {}),
      });
    }
    if (messages.length === 0) {
      messages.push(...(await definitionParseErrors(source, filename)));
    }
  }
  return {
    passed: !messages.some((m) => m.severity === 2),
    output: source,
    fixed: false,
    messages,
  };
}

// One message, at the first use, for every platform name that definitions are
// read from and the source doesn't import, if there is one. Each message of the
// rule spans just the name.
function missingImports(
  source: string,
  messages: Linter.LintMessage[],
): LintMessage | undefined {
  const lines = source.replace(/^\uFEFF/, '').split(LINE_BREAK);
  const names = new Set<string>();
  let first: Linter.LintMessage | undefined;
  for (const m of messages) {
    if (m.ruleId !== MISSING_IMPORT_RULE_ID) {
      continue;
    }
    const name = lines[m.line - 1].slice(m.column - 1, m.endColumn! - 1);
    if (!NAMES_NOT_READ.has(name)) {
      names.add(`\`${name}\``);
      first ??= m;
    }
  }
  return (
    first && {
      ...toLintMessage(first),
      message: `Definitions can't be checked until the module imports the platform names it uses. Not imported: ${[...names].join(', ')}.`,
    }
  );
}

// Why the parser that reads definitions can't read this source, if it can't.
// That parser rejects some sources ESLint's accepts, such as one that imports
// a name twice, and the rule reports nothing for them: a lint's other rules, or
// the compiler, say what is wrong.
async function definitionParseErrors(
  source: string,
  filename: string,
): Promise<LintMessage[]> {
  const { parseModuleIR } = await import('../module-ir/parse.ts');
  let message: string;
  let start = 0;
  try {
    const { parseError } = await parseModuleIR(filename, source);
    if (!parseError) {
      return [];
    }
    message = parseError.message;
    start = parseError.span.start;
  } catch (e) {
    if (!(e instanceof RangeError)) {
      throw e;
    }
    message = 'the module is nested too deeply to read its definitions';
  }
  const before = source.slice(0, start).split(LINE_BREAK);
  return [
    {
      ruleId: null,
      severity: 2,
      message: `Parsing error: ${message}`,
      line: before.length,
      column: before[before.length - 1].length + 1,
      source: 'eslint',
    },
  ];
}

function toLintMessage(m: Linter.LintMessage): LintMessage {
  return {
    ruleId: m.ruleId ?? null,
    severity: (m.severity === 2 ? 2 : 1) as 1 | 2,
    message: m.message,
    line: m.line ?? 1,
    column: m.column ?? 1,
    endLine: m.endLine,
    endColumn: m.endColumn,
    source: 'eslint',
  };
}

async function runESLint(
  source: string,
  filename: string,
  importedTargets: ImportedTargets | undefined,
  final?: boolean,
): Promise<{ output?: string; messages: Linter.LintMessage[] }> {
  const { eslint, withImportedTargets, withFinalSource } = await getESLint();
  let filePath = resolve(LINT_ANCHOR, filename);
  // Host config has no .gjs parser override; lint as .gts (same parser).
  if (filePath.endsWith('.gjs')) {
    filePath = `${filePath.slice(0, -4)}.gts`;
  }
  try {
    const lint = () => eslint.lintText(source, { filePath });
    const results = await withImportedTargets(importedTargets, () =>
      final ? withFinalSource(lint) : lint(),
    );
    const r = results[0] ?? {};
    return { output: r.output, messages: r.messages ?? [] };
  } catch (e) {
    // A parser/plugin can throw on malformed input. Surface a clean diagnostic
    // rather than letting a (potentially circular) error object propagate into
    // the job result, where JSON serialization would crash the worker.
    return {
      output: undefined,
      messages: [
        {
          ruleId: null,
          fatal: true,
          severity: 2,
          message: `ESLint failed to process source: ${
            e && typeof e === 'object' && 'message' in e
              ? (e as Error).message
              : String(e)
          }`,
          line: 1,
          column: 1,
        } as Linter.LintMessage,
      ],
    };
  }
}

async function runPrettier(source: string, filename: string): Promise<string> {
  try {
    const prettier = await import(/* webpackIgnore: true */ 'prettier');
    const config = await resolvePrettierConfig(filename);
    return await prettier.format(source, config);
  } catch {
    // Prettier can't parse malformed source — keep the ESLint-fixed output.
    return source;
  }
}

async function runTemplateLint(
  source: string,
  filename: string,
): Promise<{ output?: string; messages: any[] }> {
  const linter = await getTemplateLinter();
  const result = await linter.verifyAndFix({
    source,
    moduleId: filename,
    filePath: resolve(LINT_ANCHOR, filename),
  });
  return { output: result.output, messages: result.messages ?? [] };
}

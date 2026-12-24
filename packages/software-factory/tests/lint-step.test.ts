import QUnit from 'qunit';
const { module, test } = QUnit;

import type { ValidationStepResult } from '../src/factory-agent/index.ts';

import {
  LintValidationStep,
  MAX_DEFINITION_WARNINGS,
  type LintValidationStepConfig,
  type LintValidationDetails,
} from '../src/validators/lint-step.ts';
import type { LintResult } from '@cardstack/boxel-cli/api';
import { createMockClient } from './helpers/mock-client.ts';
import { createTestWorkspace } from './helpers/workspace-fixture.ts';

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function makeConfig(
  overrides: Partial<LintValidationStepConfig> = {},
): LintValidationStepConfig {
  return {
    client: createMockClient(),
    realmServerUrl: 'https://example.test/',
    lintResultsModuleUrl: 'https://example.test/lint-result',
    workspaceDir: createTestWorkspace().dir,
    // Default to a no-op sequence resolver for unit tests
    getNextSequenceNumber: async () => 1,
    ...overrides,
  };
}

function makeFetchFilenames(
  filenames: string[],
): (realmUrl: string) => Promise<{ filenames: string[]; error?: string }> {
  return async () => ({ filenames });
}

function makeFetchFilenamesError(
  error: string,
): (realmUrl: string) => Promise<{ filenames: string[]; error?: string }> {
  return async () => ({ filenames: [], error });
}

function makeLintFile(
  responses: Record<string, LintResult>,
): (realmUrl: string, source: string, filename: string) => Promise<LintResult> {
  return async (_realmUrl, _source, filename) =>
    responses[filename] ?? { fixed: false, output: '', messages: [] };
}

function makeLintFileThrows(
  errorMessage: string,
): (realmUrl: string, source: string, filename: string) => Promise<LintResult> {
  return async () => {
    throw new Error(errorMessage);
  };
}

function makeReadFile(
  contents: Record<string, string>,
): (
  realmUrl: string,
  path: string,
) => Promise<{ ok: boolean; content?: string; error?: string }> {
  return async (_realmUrl, path) => {
    let content = contents[path];
    if (content != null) {
      return { ok: true, content };
    }
    return { ok: false, error: `File not found: ${path}` };
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

module('LintValidationStep', function () {
  test('no lintable files returns passed', async function (assert) {
    let step = new LintValidationStep(
      makeConfig({
        fetchFilenames: makeFetchFilenames([
          'Cards/my-card.json',
          'index.json',
          'realm.json',
        ]),
        readFileFn: makeReadFile({}),
        lintFileFn: makeLintFile({}),
      }),
    );

    let result = await step.run('https://example.test/realm/');

    assert.true(result.passed);
    assert.strictEqual(result.step, 'lint');
    assert.strictEqual(result.errors.length, 0);
    assert.deepEqual(result.files, []);
  });

  test('files exist and all pass lint', async function (assert) {
    let step = new LintValidationStep(
      makeConfig({
        fetchFilenames: makeFetchFilenames([
          'hello.gts',
          'hello.test.gts',
          'index.json',
        ]),
        readFileFn: makeReadFile({
          'hello.gts': 'export class Hello {}',
          'hello.test.gts': 'import { test } from "qunit";',
        }),
        lintFileFn: makeLintFile({
          'hello.gts': { ok: true, fixed: false, output: '', messages: [] },
          'hello.test.gts': {
            ok: true,
            fixed: false,
            output: '',
            messages: [],
          },
        }),
      }),
    );

    let result = await step.run('https://example.test/realm/');

    assert.true(result.passed);
    assert.strictEqual(result.step, 'lint');
    assert.deepEqual(result.files, ['hello.gts', 'hello.test.gts']);
    assert.ok(result.details, 'has details');

    let details = result.details as unknown as LintValidationDetails;
    assert.strictEqual(details.filesChecked, 2);
    assert.strictEqual(details.filesWithErrors, 0);
    assert.strictEqual(details.totalViolations, 0);
  });

  test('files with lint errors returns failed with violations', async function (assert) {
    let step = new LintValidationStep(
      makeConfig({
        fetchFilenames: makeFetchFilenames(['hello.gts']),
        readFileFn: makeReadFile({
          'hello.gts': 'let x = 1;',
        }),
        lintFileFn: makeLintFile({
          'hello.gts': {
            ok: true,
            fixed: false,
            output: 'let x = 1;',
            messages: [
              {
                ruleId: 'no-unused-vars',
                severity: 2,
                message: "'x' is assigned a value but never used",
                line: 1,
                column: 5,
              },
            ],
          },
        }),
      }),
    );

    let result = await step.run('https://example.test/realm/');

    assert.false(result.passed);
    assert.strictEqual(result.step, 'lint');
    assert.ok(result.errors.length > 0, 'has errors');
    assert.ok(result.details, 'has details');

    let details = result.details as unknown as LintValidationDetails;
    assert.strictEqual(details.filesChecked, 1);
    assert.strictEqual(details.filesWithErrors, 1);
    assert.strictEqual(details.totalViolations, 1);
    assert.strictEqual(details.violations[0].rule, 'no-unused-vars');
    assert.strictEqual(details.violations[0].file, 'hello.gts');
    assert.strictEqual(details.violations[0].line, 1);
  });

  test('warnings do not cause failure', async function (assert) {
    let step = new LintValidationStep(
      makeConfig({
        fetchFilenames: makeFetchFilenames(['hello.gts']),
        readFileFn: makeReadFile({
          'hello.gts': 'export const x = 1;',
        }),
        lintFileFn: makeLintFile({
          'hello.gts': {
            ok: true,
            fixed: false,
            output: 'export const x = 1;',
            messages: [
              {
                ruleId: 'no-css-position-fixed',
                severity: 1,
                message: 'Avoid position: fixed',
                line: 5,
                column: 1,
              },
            ],
          },
        }),
      }),
    );

    let result = await step.run('https://example.test/realm/');

    assert.true(result.passed, 'warnings only should pass');
    assert.strictEqual(result.errors.length, 0, 'no errors for warnings');
  });

  test('file read failure treated as lint error (not silently skipped)', async function (assert) {
    let step = new LintValidationStep(
      makeConfig({
        fetchFilenames: makeFetchFilenames(['hello.gts', 'broken.gts']),
        readFileFn: makeReadFile({
          'hello.gts': 'export class Hello {}',
          // broken.gts not in map → readFile returns { ok: false }
        }),
        lintFileFn: makeLintFile({
          'hello.gts': { ok: true, fixed: false, output: '', messages: [] },
        }),
      }),
    );

    let result = await step.run('https://example.test/realm/');

    assert.false(result.passed, 'read failure should cause lint failure');
    assert.ok(result.errors.length > 0, 'has errors for unreadable file');
    assert.ok(
      result.errors[0].message.includes('broken.gts'),
      'error mentions the unreadable file',
    );

    let details = result.details as unknown as LintValidationDetails;
    assert.strictEqual(details.filesChecked, 2, 'both files counted');
    assert.strictEqual(
      details.filesWithErrors,
      1,
      'unreadable file counted as error',
    );
  });

  test('lintFile throws returns failed with error message', async function (assert) {
    let step = new LintValidationStep(
      makeConfig({
        fetchFilenames: makeFetchFilenames(['hello.gts']),
        readFileFn: makeReadFile({
          'hello.gts': 'export class Hello {}',
        }),
        lintFileFn: makeLintFileThrows('Lint service unavailable'),
      }),
    );

    let result = await step.run('https://example.test/realm/');

    assert.false(result.passed);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors[0].message.includes('Lint service unavailable'));
  });

  test('fetchFilenames fails returns failed with error', async function (assert) {
    let step = new LintValidationStep(
      makeConfig({
        fetchFilenames: makeFetchFilenamesError('Network timeout'),
      }),
    );

    let result = await step.run('https://example.test/realm/');

    assert.false(result.passed);
    assert.ok(result.errors[0].message.includes('Network timeout'));
  });

  test('.test.gts files are linted (all lintable extensions eligible)', async function (assert) {
    let step = new LintValidationStep(
      makeConfig({
        fetchFilenames: makeFetchFilenames([
          'hello.gts',
          'hello.test.gts',
          'utils.ts',
          'helper.js',
          'template.gjs',
          'data.json',
        ]),
        readFileFn: makeReadFile({
          'hello.gts': 'export class Hello {}',
          'hello.test.gts': 'import { test } from "qunit";',
          'utils.ts': 'export const x = 1;',
          'helper.js': 'export const y = 2;',
          'template.gjs': '<template>hi</template>',
        }),
        lintFileFn: makeLintFile({}),
      }),
    );

    let result = await step.run('https://example.test/realm/');

    assert.true(result.passed);
    assert.deepEqual(result.files, [
      'hello.gts',
      'hello.test.gts',
      'helper.js',
      'template.gjs',
      'utils.ts',
    ]);
  });

  test('issueId is used for slug derivation in artifact naming', async function (assert) {
    let step = new LintValidationStep(
      makeConfig({
        issueId: 'Issues/sticky-note-define-core',
        fetchFilenames: makeFetchFilenames(['hello.gts']),
        readFileFn: makeReadFile({
          'hello.gts': 'export class Hello {}',
        }),
        lintFileFn: makeLintFile({}),
      }),
    );

    let result = await step.run('https://example.test/realm/');

    assert.true(result.passed);
    let details = result.details as unknown as LintValidationDetails;
    assert.ok(
      details.lintResultId.includes('lint_sticky-note-define-core'),
      `lintResultId "${details.lintResultId}" includes issue slug`,
    );
  });

  test('formatForContext with passing result and details', function (assert) {
    let step = new LintValidationStep(makeConfig());

    let result: ValidationStepResult = {
      step: 'lint',
      passed: true,
      errors: [],
      details: {
        lintResultId: 'Validations/lint_validation-1',
        filesChecked: 3,
        filesWithErrors: 0,
        totalViolations: 0,
        violations: [],
      },
    };

    let formatted = step.formatForContext(result);
    assert.ok(formatted.includes('PASSED'));
    assert.ok(formatted.includes('3'));
    assert.ok(formatted.includes('no lint errors'));
  });

  test('formatForContext with empty pass returns empty string', function (assert) {
    let step = new LintValidationStep(makeConfig());

    let result: ValidationStepResult = {
      step: 'lint',
      passed: true,
      errors: [],
    };

    let formatted = step.formatForContext(result);
    assert.strictEqual(formatted, '');
  });

  test('formatForContext with failing result and detailed violations', function (assert) {
    let step = new LintValidationStep(makeConfig());

    let result: ValidationStepResult = {
      step: 'lint',
      passed: false,
      errors: [{ message: 'hello.gts:1 [no-unused-vars] x is unused' }],
      details: {
        lintResultId: 'Validations/lint_validation-1',
        filesChecked: 2,
        filesWithErrors: 1,
        totalViolations: 1,
        violations: [
          {
            rule: 'no-unused-vars',
            file: 'hello.gts',
            line: 1,
            message: "'x' is assigned a value but never used",
          },
        ],
      },
    };

    let formatted = step.formatForContext(result);
    assert.ok(formatted.includes('FAILED'));
    assert.ok(formatted.includes('2 file(s) checked'));
    assert.ok(formatted.includes('1 violation(s)'));
    assert.ok(formatted.includes('no-unused-vars'));
    assert.ok(formatted.includes('hello.gts'));
  });

  test('formatForContext without details falls back to errors', function (assert) {
    let step = new LintValidationStep(makeConfig());

    let result: ValidationStepResult = {
      step: 'lint',
      passed: false,
      errors: [{ message: 'Lint service failed' }],
    };

    let formatted = step.formatForContext(result);
    assert.ok(formatted.includes('FAILED'));
    assert.ok(formatted.includes('Lint service failed'));
  });
});

module('LintValidationStep > definition warnings', function () {
  type LintMessage = NonNullable<LintResult['messages']>[number];

  function definitionWarning(line: number): LintMessage {
    return {
      ruleId: '@cardstack/boxel/definition-syntax',
      severity: 1,
      line,
      column: 3,
      message: `\`computeVia\` must be a BXL formula. (js-compute: https://example.test/reference#js-compute)`,
    };
  }

  const OTHER_WARNING: LintMessage = {
    ruleId: 'no-console',
    severity: 1,
    line: 7,
    column: 1,
    message: 'Unexpected console statement.',
  };

  const LINT_ERROR: LintMessage = {
    ruleId: 'no-undef',
    severity: 2,
    line: 9,
    column: 1,
    message: "'x' is not defined.",
  };

  async function lint(messagesByFile: Record<string, LintMessage[]>) {
    let files = Object.keys(messagesByFile);
    let step = new LintValidationStep(
      makeConfig({
        fetchFilenames: makeFetchFilenames(files),
        readFileFn: makeReadFile(
          Object.fromEntries(files.map((file) => [file, 'source'])),
        ),
        lintFileFn: makeLintFile(
          Object.fromEntries(
            files.map((file) => [
              file,
              {
                ok: true,
                fixed: false,
                output: '',
                messages: messagesByFile[file],
              },
            ]),
          ),
        ),
      }),
    );
    let result = await step.run('https://example.test/realm/');
    return { result, text: step.formatForContext(result) };
  }

  const CLEAN_TEXT =
    '## Lint Validation: PASSED\n1 file(s) checked, no lint errors. (LintResult: Validations/lint_validation-1)';

  test('a pass lists each one with its file, line, message and link', async function (assert) {
    let { result, text } = await lint({
      'invoice.gts': [definitionWarning(12), OTHER_WARNING],
      'order.gts': [definitionWarning(34)],
    });

    assert.true(result.passed, 'warnings do not fail the step');
    assert.deepEqual(result.errors, []);
    assert.true(text.startsWith('## Lint Validation: PASSED'));
    assert.true(text.includes('2 card definition warning(s)'), 'the total');
    for (let place of ['invoice.gts:12', 'order.gts:34']) {
      assert.true(
        text.includes(
          `${place} \`computeVia\` must be a BXL formula. (js-compute: https://example.test/reference#js-compute)`,
        ),
        `${place} with its message and link`,
      );
    }
    assert.false(text.includes('no-console'), "other rules' stay out");
    assert.false(text.includes('more.'), 'nothing is left out');
  });

  test("a pass with only other rules' warnings, or none, says nothing of them", async function (assert) {
    for (let messages of [[OTHER_WARNING], []]) {
      let { result, text } = await lint({ 'invoice.gts': messages });

      assert.true(result.passed);
      assert.strictEqual(result.warnings, undefined);
      assert.strictEqual(text, CLEAN_TEXT);
    }
  });

  test('lists no more than the cap and gives the total', async function (assert) {
    let warnings = (count: number) =>
      Array.from({ length: count }, (_, i) => definitionWarning(i + 1));

    let atCap = await lint({
      'invoice.gts': warnings(MAX_DEFINITION_WARNINGS),
    });
    assert.true(atCap.text.includes(`invoice.gts:${MAX_DEFINITION_WARNINGS} `));
    assert.false(atCap.text.includes('more.'), 'the cap itself fits');

    let total = MAX_DEFINITION_WARNINGS + 3;
    let overCap = await lint({ 'invoice.gts': warnings(total) });
    assert.true(overCap.text.includes(`${total} card definition warning(s)`));
    assert.strictEqual(
      overCap.text.split('invoice.gts:').length - 1,
      MAX_DEFINITION_WARNINGS,
      'as many are listed as the cap allows',
    );
    assert.true(overCap.text.includes('and 3 more: invoice.gts (3).'));

    let manyFiles = await lint({
      'account.gts': warnings(MAX_DEFINITION_WARNINGS + 1),
      ...Object.fromEntries(
        Array.from({ length: MAX_DEFINITION_WARNINGS + 1 }, (_, i) => [
          `card-${String(i).padStart(2, '0')}.gts`,
          warnings(2),
        ]),
      ),
    });
    assert.true(
      manyFiles.text.includes(': account.gts (1), card-00.gts (2), '),
      'the files of the warnings left out are named, with a count for each',
    );
    assert.true(
      manyFiles.text.includes(', and 2 more file(s).'),
      'up to the cap',
    );
  });

  test('a failure lists them apart from its errors', async function (assert) {
    let { result, text } = await lint({
      'invoice.gts': [definitionWarning(12), LINT_ERROR],
    });

    assert.false(result.passed);
    assert.deepEqual(
      result.errors.map((e) => e.message),
      ["invoice.gts:9 [no-undef] 'x' is not defined."],
      'the warning is not an error',
    );
    assert.true(text.startsWith('## Lint Validation: FAILED'));
    assert.true(text.includes('1 violation(s) in 1 file(s)'));
    assert.true(
      text.indexOf('invoice.gts:9 [no-undef]') <
        text.indexOf('1 card definition warning(s)'),
      'the errors come first',
    );
    assert.true(text.includes('invoice.gts:12 `computeVia`'));
  });

  test('in stage 3 the rule reports an error, which fails the step', async function (assert) {
    let { result, text } = await lint({
      'invoice.gts': [{ ...definitionWarning(12), severity: 2 }],
    });

    assert.false(result.passed);
    assert.strictEqual(result.warnings, undefined);
    assert.false(text.includes('card definition warning'));
  });
});

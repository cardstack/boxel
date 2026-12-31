import { createRequire } from 'node:module';
import QUnit from 'qunit';
const { module, test } = QUnit;
import {
  LINT_NOT_RUN_RULE_IDS,
  type LintMessage,
  type LintResult,
  type QueuePublisher,
} from '@cardstack/runtime-common';
import {
  makeLintSubmissionFiles,
  MAX_LINT_WARNINGS,
  type SubmissionFile,
} from '../lib/pr-listing/lint-submission-files.ts';

const OPTS = {
  roomId: '!room:localhost',
  listingId: 'http://localhost:4201/test/Listing/1',
};

function cleanResult(overrides: Partial<LintResult> = {}): LintResult {
  return { output: '', fixed: false, messages: [], passed: true, ...overrides };
}

const JS_COMPUTE_URL =
  'https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md#js-compute';

function definitionWarning(line: number): LintMessage {
  return {
    ruleId: '@cardstack/boxel/definition-syntax',
    severity: 1,
    message: `\`computeVia\` must be a BXL formula (not a function). (js-compute: ${JS_COMPUTE_URL})`,
    line,
    column: 3,
    source: 'eslint',
  };
}

const OTHER_WARNING: LintMessage = {
  ruleId: 'no-console',
  severity: 1,
  message: 'Unexpected console statement.',
  line: 2,
  column: 1,
  source: 'eslint',
};

function makeQueuePublisher(
  resultsByFilename: Record<string, LintResult | Error>,
): { queuePublisher: QueuePublisher; publishedJobs: any[] } {
  let publishedJobs: any[] = [];
  let queuePublisher: QueuePublisher = {
    publish: async (job: any) => {
      publishedJobs.push(job);
      let result = resultsByFilename[job.args.filename];
      if (!result) {
        throw new Error(`unexpected lint job for ${job.args.filename}`);
      }
      return {
        id: publishedJobs.length,
        done:
          result instanceof Error
            ? Promise.reject(result)
            : Promise.resolve(result),
      } as any;
    },
    destroy: async () => {},
  };
  return { queuePublisher, publishedJobs };
}

module('lint-submission-files', () => {
  test('publishes one lint-source job per lintable file', async (assert) => {
    let files: SubmissionFile[] = [
      { filename: 'catalog/MyListing/component.gts', contents: 'let a = 1' },
      { filename: 'catalog/MyListing/util.ts', contents: 'let b = 2' },
      { filename: 'catalog/MyListing/listing.json', contents: '{}' },
      { filename: 'catalog/MyListing/photo.png', contents: 'binary' },
    ];
    let { queuePublisher, publishedJobs } = makeQueuePublisher({
      'catalog/MyListing/component.gts': cleanResult({ output: 'let a = 1' }),
      'catalog/MyListing/util.ts': cleanResult({ output: 'let b = 2' }),
    });

    let outcome = await makeLintSubmissionFiles(queuePublisher)(files, OPTS);

    assert.strictEqual(
      publishedJobs.length,
      2,
      'only .gts and .ts files get lint jobs',
    );
    assert.deepEqual(
      publishedJobs[0],
      {
        jobType: 'lint-source',
        concurrencyGroup: 'lint:submission:0',
        timeout: 30,
        priority: 10,
        args: {
          source: 'let a = 1',
          filename: 'catalog/MyListing/component.gts',
          final: true,
        },
      },
      'publishes the lint-source payload the worker task consumes, as a final source',
    );
    assert.strictEqual(
      publishedJobs[1].concurrencyGroup,
      'lint:submission:1',
      'jobs spread across concurrency-group buckets by index',
    );
    assert.true(outcome.passed, 'clean results pass');
    assert.strictEqual(outcome.fixedFileCount, 0, 'nothing fixed');
    assert.deepEqual(
      outcome.fixedFiles,
      files,
      'all files (including non-lintable) come back in order',
    );
  });

  test('applies fixed output from the lint job', async (assert) => {
    let files: SubmissionFile[] = [
      { filename: 'a.gts', contents: 'let a=1' },
      { filename: 'b.gts', contents: 'let b = 2;\n' },
      { filename: 'notes.md', contents: '# hi' },
    ];
    let { queuePublisher } = makeQueuePublisher({
      'a.gts': cleanResult({ output: 'let a = 1;\n', fixed: true }),
      'b.gts': cleanResult({ output: 'let b = 2;\n', fixed: false }),
    });

    let outcome = await makeLintSubmissionFiles(queuePublisher)(files, OPTS);

    assert.true(outcome.passed);
    assert.strictEqual(outcome.fixedFileCount, 1, 'only a.gts was fixed');
    assert.deepEqual(outcome.fixedFiles, [
      { filename: 'a.gts', contents: 'let a = 1;\n' },
      { filename: 'b.gts', contents: 'let b = 2;\n' },
      { filename: 'notes.md', contents: '# hi' },
    ]);
  });

  test('collects error-severity messages as formatted lintErrors', async (assert) => {
    let files: SubmissionFile[] = [
      { filename: 'bad.gts', contents: 'nope' },
      { filename: 'warned.gts', contents: 'meh' },
      { filename: 'unparseable.gts', contents: '<<<' },
    ];
    let { queuePublisher } = makeQueuePublisher({
      'unparseable.gts': cleanResult({
        output: '<<<',
        passed: false,
        messages: [
          {
            ruleId: null,
            severity: 2,
            message: 'ESLint failed to process source: Unexpected token',
            line: 1,
            column: 1,
            source: 'eslint',
          },
        ],
      }),
      'bad.gts': cleanResult({
        output: 'nope',
        passed: false,
        messages: [
          {
            ruleId: '@cardstack/boxel/no-literal-realm-urls',
            severity: 2,
            message: 'Do not hardcode realm URLs',
            line: 3,
            column: 7,
            source: 'eslint',
          },
        ],
      }),
      'warned.gts': cleanResult({
        output: 'meh',
        messages: [
          {
            ruleId: null,
            severity: 1,
            message: 'just a warning',
            line: 1,
            column: 1,
            source: 'template-lint',
          },
        ],
      }),
    });

    let outcome = await makeLintSubmissionFiles(queuePublisher)(files, OPTS);

    assert.false(outcome.passed, 'severity-2 message fails the lint gate');
    assert.deepEqual(outcome.lintErrors, [
      'bad.gts:3:7 [@cardstack/boxel/no-literal-realm-urls] Do not hardcode realm URLs',
      // A rule-less finding reads `[lint]`; the engine name belongs to the
      // message, not the rule slot.
      'unparseable.gts:1:1 [lint] ESLint failed to process source: Unexpected token',
    ]);
  });

  test('collects definition warnings without failing the submission', async (assert) => {
    let files: SubmissionFile[] = [
      { filename: 'a.gts', contents: 'a' },
      { filename: 'b.gts', contents: 'b' },
    ];
    let { queuePublisher } = makeQueuePublisher({
      'a.gts': cleanResult({
        output: 'a',
        messages: [definitionWarning(4), OTHER_WARNING],
      }),
      'b.gts': cleanResult({ output: 'b', messages: [definitionWarning(9)] }),
    });

    let outcome = await makeLintSubmissionFiles(queuePublisher)(files, OPTS);

    assert.true(outcome.passed);
    assert.deepEqual(outcome.lintErrors, []);
    let message = '`computeVia` must be a BXL formula (not a function).';
    assert.deepEqual(outcome.lintWarnings, [
      { file: 'a.gts', line: 4, message, referenceUrl: JS_COMPUTE_URL },
      { file: 'b.gts', line: 9, message, referenceUrl: JS_COMPUTE_URL },
    ]);
    assert.strictEqual(outcome.lintWarningCount, 2);
  });

  test('collects definition warnings beside the errors that fail a submission', async (assert) => {
    let files: SubmissionFile[] = [{ filename: 'a.gts', contents: 'a' }];
    let { queuePublisher } = makeQueuePublisher({
      'a.gts': cleanResult({
        output: 'a',
        passed: false,
        messages: [
          definitionWarning(4),
          { ...OTHER_WARNING, severity: 2, line: 7 },
        ],
      }),
    });

    let outcome = await makeLintSubmissionFiles(queuePublisher)(files, OPTS);

    assert.false(outcome.passed);
    assert.deepEqual(outcome.lintErrors, [
      'a.gts:7:1 [no-console] Unexpected console statement.',
    ]);
    assert.deepEqual(
      outcome.lintWarnings.map(({ line }) => line),
      [4],
    );
    assert.strictEqual(outcome.lintWarningCount, 1);
  });

  test('takes the reference link out of every message the rule has', async (assert) => {
    let { rules } = createRequire(import.meta.url)(
      '@cardstack/eslint-plugin-boxel',
    );
    let messages: [code: string, message: string][] = Object.entries(
      rules['definition-syntax'].meta.messages,
    );
    let { queuePublisher } = makeQueuePublisher({
      'a.gts': cleanResult({
        messages: messages.map(([, message]) => ({
          ...definitionWarning(1),
          message,
        })),
      }),
    });

    let outcome = await makeLintSubmissionFiles(queuePublisher)(
      [{ filename: 'a.gts', contents: '' }],
      OPTS,
    );

    assert.strictEqual(outcome.lintWarningCount, messages.length);
    for (let [i, warning] of outcome.lintWarnings.entries()) {
      let [code] = messages[i];
      assert.true(warning.referenceUrl?.endsWith(`#${code}`), code);
      assert.false(warning.message.includes('http'), warning.message);
    }
  });

  test('leaves out the warnings of other rules', async (assert) => {
    let files: SubmissionFile[] = [{ filename: 'a.gts', contents: 'a' }];
    let { queuePublisher } = makeQueuePublisher({
      'a.gts': cleanResult({ output: 'a', messages: [OTHER_WARNING] }),
    });

    let outcome = await makeLintSubmissionFiles(queuePublisher)(files, OPTS);

    assert.true(outcome.passed);
    assert.deepEqual(outcome.lintWarnings, []);
    assert.strictEqual(outcome.lintWarningCount, 0);
  });

  test('keeps the first definition warnings and counts them all', async (assert) => {
    let files: SubmissionFile[] = [
      { filename: 'a.gts', contents: 'a' },
      { filename: 'b.gts', contents: 'b' },
    ];
    let warnings = (count: number) =>
      Array.from({ length: count }, (_, i) => definitionWarning(i + 1));
    let { queuePublisher } = makeQueuePublisher({
      'a.gts': cleanResult({
        output: 'a',
        messages: warnings(MAX_LINT_WARNINGS - 1),
      }),
      'b.gts': cleanResult({ output: 'b', messages: warnings(3) }),
    });

    let outcome = await makeLintSubmissionFiles(queuePublisher)(files, OPTS);

    assert.true(outcome.passed);
    assert.strictEqual(outcome.lintWarnings.length, MAX_LINT_WARNINGS);
    assert.deepEqual(
      outcome.lintWarnings.slice(-2).map(({ file, line }) => [file, line]),
      [
        ['a.gts', MAX_LINT_WARNINGS - 1],
        ['b.gts', 1],
      ],
    );
    assert.strictEqual(outcome.lintWarningCount, MAX_LINT_WARNINGS + 2);
  });

  test('a file the engines did not run on fails the submission', async (assert) => {
    let files: SubmissionFile[] = [
      { filename: 'catalog/MyListing/huge.gts', contents: 'let a = 1' },
    ];
    let { queuePublisher } = makeQueuePublisher({
      'catalog/MyListing/huge.gts': cleanResult({
        output: 'let a = 1',
        messages: [
          {
            ruleId: LINT_NOT_RUN_RULE_IDS.tooLarge,
            severity: 1,
            message: 'lint-source: source is over the lint limit',
            line: 1,
            column: 1,
          },
        ],
      }),
    });

    let outcome = await makeLintSubmissionFiles(queuePublisher)(files, OPTS);

    assert.false(outcome.passed, 'the submission does not pass');
    assert.deepEqual(outcome.lintErrors, [
      `catalog/MyListing/huge.gts:1:1 [${LINT_NOT_RUN_RULE_IDS.tooLarge}] lint-source: source is over the lint limit`,
    ]);
  });

  test('rejects with the filename when a lint job fails', async (assert) => {
    let files: SubmissionFile[] = [{ filename: 'crash.gts', contents: 'boom' }];
    let { queuePublisher } = makeQueuePublisher({
      'crash.gts': new Error('job timeout'),
    });

    await assert.rejects(
      makeLintSubmissionFiles(queuePublisher)(files, OPTS),
      /lint-source job failed for crash\.gts: job timeout/,
    );
  });
});

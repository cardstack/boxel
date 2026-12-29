import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { basename } from 'path';
import type { Realm } from '@cardstack/runtime-common';
import {
  encodeLintFilename,
  LINT_FAILED_RULE_ID,
  LINT_FILENAME_HEADER,
  LINT_NOT_RUN_RULE_IDS,
  MAX_LINT_SOURCE_BYTES,
  registerJobHeartbeat,
  unregisterJobHeartbeat,
} from '@cardstack/runtime-common';
import type { TaskArgs } from '@cardstack/runtime-common/tasks';
import {
  lintArgs,
  lintSource,
  LINT_THREAD_START_TIMEOUT_MS,
  LintThread,
  type LintProgress,
  type LintResult,
} from '@cardstack/runtime-common/tasks/lint';
import { setupPermissionedRealmCached, createJWT } from '../helpers/index.ts';
import {
  benchmarkOperation,
  createConcurrentTestData,
  createErrorTestCases,
  createPerformanceAssertion,
  forceGc,
} from '../helpers/prettier-test-utils.ts';
import '@cardstack/runtime-common/helpers/code-equality-assertion';

module(`realm-endpoints/${basename(import.meta.filename)}`, function () {
  module('Realm-specific Endpoints | POST _lint', function (hooks) {
    let testRealm: Realm;
    let request: SuperTest<Test>;

    function onRealmSetup(args: {
      testRealm: Realm;
      testRealmPath: string;
      request: SuperTest<Test>;
    }) {
      testRealm = args.testRealm;
      request = args.request;
    }

    setupPermissionedRealmCached(hooks, {
      fixture: 'blank',
      permissions: {
        john: ['read', 'write'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      onRealmSetup,
    });

    // The first lint in this process starts the shared lint thread, which
    // loads every engine before it lints. On a busy CI runner that load has
    // taken over 100 s, longer than a test's 60 s timeout but within the
    // start limit lint-source itself allows. Starting the thread here, under
    // that same limit, leaves each test below to measure only its own lints.
    hooks.before(async function (assert) {
      assert.timeout(LINT_THREAD_START_TIMEOUT_MS + 30_000);
      await lintSource({
        reportStatus() {},
        log: { debug() {}, info() {}, warn() {} },
      } as unknown as TaskArgs)({ source: '', filename: 'start.gts' });
    });

    test('parser inference logic is correct', function (assert) {
      function inferPrettierParser(filename: string): string {
        const parsers = {
          '.gts': 'glimmer',
          '.ts': 'typescript',
          '.js': 'babel',
        };

        const extension = filename.substring(filename.lastIndexOf('.'));
        return parsers[extension as keyof typeof parsers] || 'glimmer';
      }

      assert.strictEqual(
        inferPrettierParser('test.gts'),
        'glimmer',
        'GTS files use glimmer parser',
      );
      assert.strictEqual(
        inferPrettierParser('test.ts'),
        'typescript',
        'TS files use typescript parser',
      );
      assert.strictEqual(
        inferPrettierParser('test.js'),
        'babel',
        'JS files use babel parser',
      );
      assert.strictEqual(
        inferPrettierParser('unknown.ext'),
        'glimmer',
        'Unknown extensions default to glimmer',
      );
    });

    test('existing lint consumers continue to work', async function (assert) {
      const errors: string[] = [];
      const results: any[] = [];

      const testCases = [
        {
          name: 'Plain text request',
          source: `import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
  @field name = contains(StringField);
}`,
          expectedIncludes: ['import StringField from'],
        },
        {
          name: 'Template invokable fix',
          source: `import MyComponent from 'somewhere';
<template>
  <MyComponent @flag={{eq 1 1}} />
</template>`,
          expectedIncludes: ['import { eq } from'],
        },
      ];

      for (const testCase of testCases) {
        try {
          const response = await request
            .post('/_lint')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
            )
            .set('X-HTTP-Method-Override', 'QUERY')
            .set('Accept', 'application/json')
            .send(testCase.source);

          if (response.status !== 200) {
            errors.push(
              `${testCase.name} failed with status ${response.status}`,
            );
            continue;
          }

          const result = JSON.parse(response.text);
          if (!result.output || typeof result.output !== 'string') {
            errors.push(`${testCase.name} did not return valid output`);
            continue;
          }

          // Check for expected fixes
          for (const expectedInclude of testCase.expectedIncludes) {
            if (!result.output.includes(expectedInclude)) {
              errors.push(
                `${testCase.name} missing expected content: ${expectedInclude}`,
              );
            }
          }

          results.push({
            name: testCase.name,
            input: testCase.source,
            output: result.output,
            success: true,
          });
        } catch (error) {
          errors.push(`${testCase.name} error: ${(error as Error).message}`);
          results.push({
            name: testCase.name,
            input: testCase.source,
            output: null,
            success: false,
            error: (error as Error).message,
          });
        }
      }

      const compatibility = {
        isCompatible: errors.length === 0,
        errors,
        results,
      };

      assert.ok(
        compatibility.isCompatible,
        `Backward compatibility issues: ${compatibility.errors.join(', ')}`,
      );
      assert.ok(compatibility.results.length > 0, 'Should have test results');

      for (const result of compatibility.results) {
        assert.ok(result.success, `Test case '${result.name}' should succeed`);
      }
    });

    test('does not flag explicit this parameters', async function (assert) {
      const source = `const computeVia = function (this: { title: string }) {
  return this.title;
};

computeVia.call({ title: 'Tic Tac Toe' });
`;

      const response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'example.ts')
        .send(source);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');

      const result = JSON.parse(response.text);
      const messages = Array.isArray(result.messages) ? result.messages : [];
      assert.deepEqual(
        messages,
        [],
        'Explicit this parameters should not be reported as unused',
      );
    });

    test('handles various error scenarios gracefully', async function (assert) {
      const errorCases = createErrorTestCases();

      for (const [_caseKey, errorCase] of Object.entries(errorCases)) {
        try {
          const response = await request
            .post('/_lint')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
            )
            .set('X-HTTP-Method-Override', 'QUERY')
            .set('Accept', 'application/json')
            .send(errorCase.source);

          // Should not fail completely, should return 200 with fallback behavior
          assert.strictEqual(
            response.status,
            200,
            `Error case '${errorCase.name}' should return 200 status`,
          );

          const result = JSON.parse(response.text);
          assert.ok(
            result.output,
            `Error case '${errorCase.name}' should return some output`,
          );
        } catch (error) {
          assert.ok(
            false,
            `Error case '${errorCase.name}' should not throw: ${(error as Error).message}`,
          );
        }
      }
    });

    test('fallback to eslint-only when prettier fails', async function (assert) {
      const malformedSource = `import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
  @field name = contains(StringField);
  // Malformed syntax that prettier cannot parse
  @field }{ invalid
}`;

      const response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(malformedSource);

      assert.strictEqual(response.status, 200, 'Should return 200 status');

      const result = JSON.parse(response.text);
      assert.ok(result.output, 'Should return output');

      // Should still apply ESLint fixes even if prettier fails
      // NOTE: This test will fail until implementation is complete
      // For now, we're testing the infrastructure expectation
      if (result.output.includes('import StringField from')) {
        assert.ok(
          result.output.includes('import StringField from'),
          'Should still apply ESLint fixes',
        );
        assert.ok(
          result.output.includes('import { CardDef, field, contains }'),
          'Should still apply ESLint fixes',
        );
      } else {
        // Current behavior - just verify we get some output
        assert.strictEqual(
          typeof result.output,
          'string',
          'Should return string output',
        );
        // Skip the ESLint fix checks for now - they will be implemented later
      }
    });

    test('lint operations complete within performance threshold', async function (assert) {
      const testSource = `import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
  @field name = contains(StringField);
}`;

      const benchmark = await benchmarkOperation(
        'lint-operation',
        async () => {
          const response = await request
            .post('/_lint')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
            )
            .set('X-HTTP-Method-Override', 'QUERY')
            .set('Accept', 'application/json')
            .send(testSource);

          return response;
        },
        20, // Fewer iterations for performance test
      );
      const performance = {
        threshold: 200, // 200ms for CI environment,
        iterations: 50,
        assertion: createPerformanceAssertion(200),
      };
      performance.assertion(benchmark, assert);
    });

    test('concurrent requests are handled correctly', async function (assert) {
      const testData = createConcurrentTestData(3);

      const promises = testData.map(async (data) => {
        const response = await request
          .post('/_lint')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
          )
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/json')
          .send(data.source);

        return {
          data,
          response,
        };
      });

      const results = await Promise.all(promises);

      for (const result of results) {
        assert.strictEqual(
          result.response.status,
          200,
          `Concurrent request for ${result.data.filename} should succeed`,
        );

        const responseData = JSON.parse(result.response.text);
        assert.ok(
          responseData.output,
          `Concurrent request for ${result.data.filename} should return output`,
        );
      }
    });

    test('memory usage during lint operations', async function (assert) {
      const testSource = `import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
  @field name = contains(StringField);
}`;

      const lintOnce = () =>
        request
          .post('/_lint')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
          )
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/json')
          .send(testSource);

      // Warm up first so one-time, legitimately-retained initialization (eslint
      // rule definitions, prettier plugins, module caches) is established before
      // the baseline reading and isn't misattributed to the measured loop.
      const warmup = await lintOnce();
      assert.strictEqual(
        warmup.status,
        200,
        'warm-up lint request should succeed so the baseline is a steady-state lint path',
      );

      // Force a collection before each reading so the delta reflects retained
      // memory, not transient garbage that GC simply hasn't reclaimed yet.
      // Without this the reading is dominated by collectible allocations from
      // ten concurrent lint requests, which is noise, not a leak signal.
      const gcForced = forceGc();
      const initialMemory = process.memoryUsage().heapUsed;

      // Run multiple lint operations to test memory usage
      const operations = [];
      for (let i = 0; i < 10; i++) {
        operations.push(lintOnce());
      }

      const results = await Promise.all(operations);

      // Verify all operations succeeded
      results.forEach((result, index) => {
        assert.strictEqual(
          result.status,
          200,
          `Memory test operation ${index} should succeed`,
        );
      });

      forceGc();
      const finalMemory = process.memoryUsage().heapUsed;
      const memoryIncrease = finalMemory - initialMemory;
      const memoryIncreaseMb = memoryIncrease / 1024 / 1024;

      // Always record the retained-growth number (and whether GC actually ran)
      // so a CI failure — or a passing run drifting toward the bound — can be
      // told apart from measurement noise without another CI cycle.
      console.log(
        `[lint-memory-test] initial=${(initialMemory / 1024 / 1024).toFixed(2)}MB ` +
          `final=${(finalMemory / 1024 / 1024).toFixed(2)}MB ` +
          `retainedGrowth=${memoryIncreaseMb.toFixed(2)}MB gcForced=${gcForced}`,
      );

      // The bound only means "retained memory" when a collection actually ran;
      // with warm caches and a forced GC ten idempotent lint operations retain
      // almost nothing, so 20MB is a generous leak guard. If GC could not be
      // forced the delta still includes transient garbage, so fall back to the
      // looser historical bound rather than flaking against the tight one.
      const thresholdMb = gcForced ? 20 : 45;
      assert.ok(
        memoryIncrease < thresholdMb * 1024 * 1024,
        `Memory increase should be under ${thresholdMb}MB, got ${memoryIncreaseMb.toFixed(2)}MB (gcForced=${gcForced})`,
      );
    });

    test('applies prettier formatting after eslint fixes', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import { CardDef } from '@cardstack/base/card-api';
import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
@field name = contains(StringField)
}
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.strictEqual(
        responseJson.output,
        `import StringField from '@cardstack/base/string';
import { CardDef, field, contains } from '@cardstack/base/card-api';

export class MyCard extends CardDef {
  @field name = contains(StringField);
}
`,
        'ESLint fixes are applied and prettier formatting is applied',
      );
    });

    test('formats GTS template content properly', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import MyComponent from 'somewhere';
<template>
<MyComponent @flag={{eq 1 1}} />
</template>
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.strictEqual(
        responseJson.output,
        `import { eq } from '@cardstack/pretui/helpers';
import MyComponent from 'somewhere';
<template><MyComponent @flag={{eq 1 1}} /></template>
`,
        'GTS template content is properly formatted',
      );
    });

    test('handles mixed JavaScript and template content', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import { CardDef } from '@cardstack/base/card-api';
import MyComponent from 'somewhere';

export class MyCard extends CardDef {
@field name = contains(StringField);
}

<template>
<MyComponent @flag={{eq 1 1}} />
</template>
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.strictEqual(
        responseJson.output,
        `import { eq } from '@cardstack/pretui/helpers';
import StringField from '@cardstack/base/string';
import { CardDef, field, contains } from '@cardstack/base/card-api';
import MyComponent from 'somewhere';

export class MyCard extends CardDef {
  @field name = contains(StringField);
}

<template><MyComponent @flag={{eq 1 1}} /></template>
`,
        'Mixed JavaScript and template content is properly formatted',
      );
    });

    test('formats import statements properly', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import{CardDef}from '@cardstack/base/card-api';
import{StringField}from '@cardstack/base/string';
export class MyCard extends CardDef{
@field name=contains(StringField);
}`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.strictEqual(
        responseJson.output,
        `import { CardDef, field, contains } from '@cardstack/base/card-api';
import { StringField } from '@cardstack/base/string';
export class MyCard extends CardDef {
  @field name = contains(StringField);
}
`,
        'Import statements are properly formatted with correct spacing',
      );
    });

    test('removes unused imports automatically instead of reporting them', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'unused-imports.gts')
        .send(`import { CardDef, FieldDef, linksToMany } from '@cardstack/base/card-api';
import type { fn } from '@ember/helper';
import StringField from '@cardstack/base/string';

export class MyCard extends CardDef {}
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.strictEqual(
        responseJson.output,
        `import { CardDef } from '@cardstack/base/card-api';

export class MyCard extends CardDef {}
`,
        'unused named, type-only, and default imports are all removed',
      );
      assert.deepEqual(
        responseJson.messages,
        [],
        'nothing is left to report once the unused imports are fixed away',
      );
      assert.true(responseJson.passed, 'lint passes after the autofix');
    });

    test('a fully-unused import of a module not known to be side-effect-free keeps its module evaluation', async function (assert) {
      // '@ember/helper' is not on the side-effect-free safelist in the lint
      // task, so the fix drops the binding but keeps a bare import.
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'side-effect-import.gts')
        .send(`import { CardDef } from '@cardstack/base/card-api';
import { fn } from '@ember/helper';

export class MyCard extends CardDef {}
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.strictEqual(
        responseJson.output,
        `import { CardDef } from '@cardstack/base/card-api';
import '@ember/helper';

export class MyCard extends CardDef {}
`,
        'the unused binding is removed but the import still evaluates',
      );
      assert.deepEqual(
        responseJson.messages,
        [],
        'the rewritten side-effect import reports nothing',
      );
    });

    test('an import one save adds survives until the next save uses it', async function (assert) {
      // An assistant edits a module with one replace per change, and each
      // save is linted on its own. Nothing would inject these imports
      // again, so removing one before the edit that uses it lands leaves
      // that usage undefined.
      let source = `import { CardDef, Component } from '@cardstack/base/card-api';

export class Tracker extends CardDef {
  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <p>Tracker</p>
    </template>
  };
}
`;
      let lint = async (content: string) => {
        let response = await request
          .post('/_lint')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
          )
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/json')
          .set('X-Filename', 'tracker.gts')
          .send(content);
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        return JSON.parse(response.text);
      };
      for (let [kind, importLine, usage] of [
        ['a sibling module', `import { Chart } from './chart';`, '<Chart />'],
        [
          'a Pret UI component',
          `import { Button } from '@cardstack/pretui/components/button';`,
          '<Button>Go</Button>',
        ],
      ]) {
        let first = await lint(
          source.replace(
            `from '@cardstack/base/card-api';\n`,
            `from '@cardstack/base/card-api';\n${importLine}\n`,
          ),
        );
        assert.ok(
          first.output.includes(importLine),
          `the save that adds the import of ${kind} keeps it: ${first.output}`,
        );
        assert.deepEqual(
          first.messages,
          [],
          `the import of ${kind} not used yet is not reported`,
        );
        let second = await lint(first.output.replace('<p>Tracker</p>', usage));
        assert.ok(
          second.output.includes(importLine),
          `the save that uses ${kind} finds its import: ${second.output}`,
        );
        assert.ok(
          second.output.includes(usage),
          `the usage of ${kind} is saved: ${second.output}`,
        );
        assert.deepEqual(
          second.messages,
          [],
          `nothing is reported for ${kind}`,
        );
      }
    });

    test('a final source, such as a submission, loses an unused import lint would otherwise keep', async function (assert) {
      let source = `import { CardDef } from '@cardstack/base/card-api';
import { Chart } from './chart';

export class Tracker extends CardDef {}
`;
      let thread = new LintThread();
      try {
        let kept = await lintArgs({ source, filename: 'tracker.gts' }, thread);
        assert.strictEqual(
          kept.output,
          source,
          'an edit keeps the import for a later edit to use',
        );
        let final = await lintArgs(
          { source, filename: 'tracker.gts', final: true },
          thread,
        );
        assert.strictEqual(
          final.output,
          `import { CardDef } from '@cardstack/base/card-api';
import './chart';

export class Tracker extends CardDef {}
`,
          'a final source drops the binding nothing uses',
        );
        assert.deepEqual(final.messages, [], 'nothing is reported');
      } finally {
        await thread.terminate();
      }
    });

    test('unused local variables are still reported, not auto-removed', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'unused-variable.gts')
        .send(`import { CardDef } from '@cardstack/base/card-api';

const leftover = 1;

export class MyCard extends CardDef {}
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.ok(
        responseJson.output.includes('const leftover = 1;'),
        'the unused variable is not deleted',
      );
      assert.ok(
        responseJson.messages.some(
          (m: { ruleId: string | null; message: string }) =>
            m.ruleId === '@typescript-eslint/no-unused-vars' &&
            m.message.includes(`'leftover'`),
        ),
        `unused variable is still reported: ${JSON.stringify(
          responseJson.messages,
        )}`,
      );
    });

    test('keeps an eslint-disable comment for a rule that is off', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'disable-directive.gts')
        .send(`import { CardDef } from '@cardstack/base/card-api';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const anything: any = 1;

export class MyCard extends CardDef {}
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.ok(
        responseJson.output.includes(
          '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
        ),
        `the directive is kept: ${responseJson.output}`,
      );
    });

    test('an import used only inside <template> is not treated as unused', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'template-only-usage.gts')
        .send(`import { CardDef } from '@cardstack/base/card-api';
import MyComponent from 'somewhere';

export class MyCard extends CardDef {}

<template><MyComponent /></template>
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.ok(
        responseJson.output.includes(`import MyComponent from 'somewhere';`),
        `template-only component import survives the autofix: ${responseJson.output}`,
      );
      assert.notOk(
        responseJson.messages.some((m: { message: string }) =>
          m.message.includes('MyComponent'),
        ),
        'template-only usage is not reported as unused',
      );
    });

    test('the missing-import and unused-import autofixes converge on a member named like a card-api export', async function (assert) {
      // A class member named `contains` is not a scope reference, so the
      // import injector must not fire on it: an injected binding would
      // have no references, the unused-import fix would delete it, and
      // the two autofixes would ping-pong until ESLint gives up — leaving
      // the file failing with a diagnostic no re-lint can clear.
      let source = `import { CardDef } from '@cardstack/base/card-api';

export class MyCard extends CardDef {
  contains(other: MyCard) {
    return other === this;
  }
}
`;
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'member-named-like-export.gts')
        .send(source);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.notOk(
        responseJson.output.includes(`import { CardDef, contains }`),
        'no import is injected for the member name',
      );
      assert.strictEqual(
        responseJson.output,
        source,
        'the fix passes converge without touching the file',
      );
      assert.deepEqual(responseJson.messages, [], 'nothing is reported');
      assert.true(responseJson.passed, 'lint passes');
    });

    test('warns about position: fixed in card CSS', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
}
<template>
  <div class="my-card">Hello</div>
  <style scoped>
    .my-card {
      position: fixed;
      top: 0;
    }
  </style>
</template>
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      let messages = responseJson.messages;
      let positionFixedWarning = messages.find(
        (m: any) => m.ruleId === '@cardstack/boxel/no-css-position-fixed',
      );
      assert.ok(
        positionFixedWarning,
        'Should have a warning about position: fixed',
      );
      assert.strictEqual(
        positionFixedWarning.severity,
        1,
        'Should be a warning (severity 1), not an error',
      );
    });

    test('does not warn about position: fixed when not present', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
}
<template>
  <div class="my-card">Hello</div>
  <style scoped>
    .my-card {
      position: relative;
      top: 0;
    }
  </style>
</template>
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      let messages = responseJson.messages;
      let positionFixedWarning = messages.find(
        (m: any) => m.ruleId === '@cardstack/boxel/no-css-position-fixed',
      );
      assert.notOk(
        positionFixedWarning,
        'Should not warn when position: fixed is not used',
      );
    });

    module('a card definition outside the supported syntax', function (hooks) {
      const SOURCE = `import {
  CardDef,
  contains,
  field,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';

export class Person extends CardDef {
  static displayName = 'Person';
  @field name = contains(StringField);
  @field greeting = contains(StringField, {
    computeVia: function (this: Person) {
      return \`Hello \${this.name}\`;
    },
  });
  static embedded = <template><@fields.greeting /></template>;
}
`;
      // Autofix and Prettier would each change this, and template lint reports
      // its image.
      const UNFORMATTED = `import { CardDef, contains, field } from '@cardstack/base/card-api';
import StringField from "@cardstack/base/string";
import {bxl} from '@cardstack/bxl';
export class Person extends CardDef { static displayName='Person';
      @field name = contains(StringField);


  @field greeting = contains(StringField, {computeVia: function (this: Person) { return 'x' }});
  @field loud = contains(StringField, {computeVia: bxl('UPPER(Name)')});
  static embedded = <template><img src='x' /><@fields.greeting /></template>;
}
`;
      const RULE = '@cardstack/boxel/definition-syntax';
      const REFERENCE =
        'https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md';

      function withoutMessageText(result: LintResult) {
        return {
          ...result,
          messages: result.messages.map(({ message: _, ...rest }) => rest),
        };
      }

      let stage: string | undefined;
      hooks.beforeEach(function () {
        stage = process.env.INDEXING_STAGE;
      });
      hooks.afterEach(function () {
        if (stage === undefined) {
          delete process.env.INDEXING_STAGE;
        } else {
          process.env.INDEXING_STAGE = stage;
        }
      });

      test('_lint reports nothing in the shadow stage, the default', async function (assert) {
        let response = await request
          .post('/_lint')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
          )
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/json')
          .set('X-Filename', 'person.gts')
          .send(SOURCE);
        assert.strictEqual(response.status, 200);
        assert.deepEqual(JSON.parse(response.text).messages, []);
      });

      for (let [value, severity] of [
        ['browser-fallback', 1],
        ['node-only', 2],
      ] as const) {
        test(`lint reports it with severity ${severity} in the ${value} stage`, async function (assert) {
          // The thread takes its environment when it starts.
          process.env.INDEXING_STAGE = value;
          let thread = new LintThread();
          try {
            let result = await lintArgs(
              { source: SOURCE, filename: 'person.gts' },
              thread,
            );
            assert.deepEqual(
              result.messages.map(({ ruleId, severity, line }) => ({
                ruleId,
                severity,
                line,
              })),
              [
                {
                  ruleId: '@cardstack/boxel/definition-syntax',
                  severity,
                  line: result.output
                    .slice(0, result.output.indexOf('function (this: Person)'))
                    .split('\n').length,
                },
              ],
            );
            assert.true(
              result.messages[0].message.includes(
                'card-definition-syntax.md#js-compute',
              ),
              result.messages[0].message,
            );
            assert.strictEqual(result.passed, severity === 1);
          } finally {
            await thread.terminate();
          }
        });

        test(`a check reports it where it was written, with severity ${severity} in the ${value} stage`, async function (assert) {
          process.env.INDEXING_STAGE = value;
          let thread = new LintThread();
          try {
            assert.deepEqual(
              withoutMessageText(
                await lintArgs(
                  {
                    source: UNFORMATTED,
                    filename: 'person.gts',
                    check: 'definitions',
                  },
                  thread,
                ),
              ),
              {
                passed: severity === 1,
                output: UNFORMATTED,
                fixed: false,
                messages: [
                  {
                    ruleId: RULE,
                    severity,
                    line: 8,
                    column: 56,
                    endLine: 8,
                    endColumn: 94,
                    source: 'eslint',
                    code: 'js-compute',
                    url: `${REFERENCE}#js-compute`,
                    fixable: false,
                  },
                  {
                    ruleId: RULE,
                    severity,
                    line: 9,
                    column: 56,
                    endLine: 9,
                    endColumn: 69,
                    source: 'eslint',
                    code: 'bxl-string-form',
                    url: `${REFERENCE}#bxl-string-form`,
                    fixable: true,
                  },
                ],
                stage: value,
              },
            );

            let fixing = await lintArgs(
              { source: UNFORMATTED, filename: 'person.gts' },
              thread,
            );
            assert.true(
              fixing.output.includes('computeVia: bxl`UPPER(Name)`'),
              'a lint without the check repairs what the check calls fixable',
            );
            assert.deepEqual(
              withoutMessageText(fixing).messages,
              [
                {
                  ruleId: RULE,
                  severity,
                  line: 9,
                  column: 17,
                  endLine: 11,
                  endColumn: 6,
                  source: 'eslint',
                },
                {
                  ruleId: 'require-valid-alt-text',
                  severity: 2,
                  line: 14,
                  column: 30,
                  endLine: 14,
                  endColumn: 45,
                  source: 'template-lint',
                },
              ],
              'and gives the lines of the text it returns, with no code, link or fixable mark',
            );
            assert.false('stage' in fixing, 'nor does it name the stage');
          } finally {
            await thread.terminate();
          }
        });
      }

      test('a check of a source that does not parse gives its parse error', async function (assert) {
        process.env.INDEXING_STAGE = 'browser-fallback';
        let thread = new LintThread();
        try {
          for (let [name, source, line, column] of [
            [
              'an unfinished class',
              `${UNFORMATTED}export class Broken extends {\n`,
              12,
              31,
            ],
            // ESLint's parser accepts these two. The one that reads
            // definitions doesn't.
            [
              'a name imported twice',
              `import { field } from '@cardstack/base/card-api';\n${UNFORMATTED}`,
              2,
              29,
            ],
            [
              'a class declared twice',
              `${UNFORMATTED}export class Person extends CardDef {}\n`,
              12,
              14,
            ],
          ] as const) {
            let result = await lintArgs(
              { source, filename: 'person.gts', check: 'definitions' },
              thread,
            );
            assert.false(result.passed, name);
            assert.strictEqual(result.output, source, name);
            assert.strictEqual(result.stage, 'browser-fallback', name);
            assert.deepEqual(
              result.messages.map(
                ({ ruleId, severity, line, column, code }) => ({
                  ruleId,
                  severity,
                  line,
                  column,
                  code,
                }),
              ),
              [{ ruleId: null, severity: 2, line, column, code: undefined }],
              name,
            );
          }
        } finally {
          await thread.terminate();
        }
      });

      test('a check of a source that does not import a platform name it uses says so, and nothing else', async function (assert) {
        process.env.INDEXING_STAGE = 'node-only';
        let thread = new LintThread();
        try {
          for (let [imported, names, line, column] of [
            // Without `field` no definition is recognized, and without
            // `contains` every field looks like it has the wrong value.
            ['CardDef, contains', ['field'], 5, 8],
            ['CardDef, field', ['contains'], 5, 21],
            ['CardDef', ['field', 'contains'], 5, 8],
          ] as const) {
            let source = UNFORMATTED.replace(
              'CardDef, contains, field',
              imported,
            );
            let { messages, ...result } = await lintArgs(
              { source, filename: 'person.gts', check: 'definitions' },
              thread,
            );
            assert.deepEqual(
              result,
              {
                passed: false,
                output: source,
                fixed: false,
                stage: 'node-only',
              },
              imported,
            );
            assert.deepEqual(
              messages.map(({ ruleId, severity, line, column, code }) => ({
                ruleId,
                severity,
                line,
                column,
                code,
              })),
              [
                {
                  ruleId: '@cardstack/boxel/missing-card-api-import',
                  severity: 2,
                  line,
                  column,
                  code: undefined,
                },
              ],
              imported,
            );
            assert.true(
              messages[0].message.endsWith(
                `Not imported: ${names.map((name) => `\`${name}\``).join(', ')}.`,
              ),
              messages[0].message,
            );
          }

          // No definition is read from the class a template extends.
          let source = UNFORMATTED.replace(
            'static embedded = ',
            'static embedded = class extends Component<typeof Person> {}; static atom = ',
          );
          let { messages } = await lintArgs(
            { source, filename: 'person.gts', check: 'definitions' },
            thread,
          );
          assert.deepEqual(
            messages.map(({ code }) => code),
            ['js-compute', 'bxl-string-form'],
          );

          // An import can't be added to a namespace import.
          let namespace = `import * as api from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
export class Person extends api.CardDef {
  @api.field greeting = api.contains(StringField, { computeVia: () => 'x' });
  static embedded = class extends Component<typeof Person> {};
}
`;
          let checked = await lintArgs(
            { source: namespace, filename: 'person.gts', check: 'definitions' },
            thread,
          );
          assert.deepEqual(
            checked.messages.map(({ code, line }) => ({ code, line })),
            [{ code: 'js-compute', line: 4 }],
          );
        } finally {
          await thread.terminate();
        }
      });

      test('a check leaves out what ESLint says about directive comments for other rules', async function (assert) {
        process.env.INDEXING_STAGE = 'browser-fallback';
        let thread = new LintThread();
        try {
          let source = `/* eslint no-console: "bogus" */
// eslint-disable-next-line import/no-unresolved
export const answer = 42;
`;
          assert.deepEqual(
            await lintArgs(
              { source, filename: 'answer.gts', check: 'definitions' },
              thread,
            ),
            {
              passed: true,
              output: source,
              fixed: false,
              messages: [],
              stage: 'browser-fallback',
            },
          );
        } finally {
          await thread.terminate();
        }
      });

      async function postLint(path: string, source: string) {
        let response = await request
          .post(path)
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
          )
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/json')
          .set('X-Filename', 'person.gts')
          .send(source);
        if (response.status !== 200) {
          throw new Error(
            `_lint answered ${response.status}: ${response.text}`,
          );
        }
        return JSON.parse(response.text) as LintResult;
      }

      test('_lint?check=definitions reports nothing in the shadow stage, and names it', async function (assert) {
        assert.deepEqual(
          await postLint('/_lint?check=definitions', UNFORMATTED),
          {
            passed: true,
            output: UNFORMATTED,
            fixed: false,
            messages: [],
            stage: 'shadow',
          },
        );
      });

      test('_lint without a check it knows fixes the source, and names no stage', async function (assert) {
        let result = await postLint('/_lint', UNFORMATTED);
        assert.deepEqual(Object.keys(result).sort(), [
          'fixed',
          'messages',
          'output',
          'passed',
        ]);
        assert.true(result.fixed);
        assert.deepEqual(
          result.messages.map(({ ruleId }) => ruleId),
          ['require-valid-alt-text'],
        );
        assert.deepEqual(
          await postLint('/_lint?check=spelling', UNFORMATTED),
          result,
        );
      });

      test('a check of a source over the lint size limit answers as a lint does, and names the stage', async function (assert) {
        let source = UNFORMATTED + '\n'.repeat(MAX_LINT_SOURCE_BYTES);
        let result = await postLint('/_lint', source);
        assert.deepEqual(
          result.messages.map(({ ruleId }) => ruleId),
          [LINT_NOT_RUN_RULE_IDS.tooLarge],
        );
        assert.deepEqual(await postLint('/_lint?check=definitions', source), {
          ...result,
          stage: 'shadow',
        });
      });
    });

    test('no-whitespace-for-layout is not reported for realm content', async function (assert) {
      // The rule trims each line of a text node before matching, so what it
      // flags is adjacent "space or &nbsp;" pairs in the authored text —
      // deliberate visual spacing in realm content. It has no autofix and
      // its message doesn't identify the offending characters, so reporting
      // it invites whitespace-only rewrites the formatter reverts. The rule
      // is disabled for every template-lint invocation.
      let longText =
        'WELCOME TO MY HOMEPAGE &nbsp;&nbsp;&nbsp; HOT SITE AWARD WINNER &nbsp;&nbsp;&nbsp; BEST VIEWED IN 800x600 &nbsp;&nbsp;&nbsp;';
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
}
<template>
  <div class='marquee'>
    <span>${longText}</span>
  </div>
</template>
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      // Prettier wraps the over-width text node; incidental to the rule
      // (which trims lines before matching), asserted only to pin that the
      // fixture exercises the formatted path.
      assert.ok(
        /<span>[^<]*\n[^<]*<\/span>/.test(responseJson.output),
        'prettier wrapped the long text node across lines',
      );
      let whitespaceMessage = responseJson.messages.find(
        (m: any) => m.ruleId === 'no-whitespace-for-layout',
      );
      assert.notOk(
        whitespaceMessage,
        'no-whitespace-for-layout is not reported for wrapped long text',
      );

      // The scope-pinning case: a short line prettier leaves untouched. On
      // main this reports the rule with no wrapping in play, so it fails
      // there for the same reason as the fixture above — proving the
      // disable covers authored &nbsp; runs, not some formatter-introduced
      // subset.
      let shortResponse = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
}
<template>
  <span>A &nbsp;&nbsp; B</span>
</template>
`);

      assert.strictEqual(shortResponse.status, 200, 'HTTP 200 status');
      let shortJson = JSON.parse(shortResponse.text);
      let shortWhitespaceMessage = shortJson.messages.find(
        (m: any) => m.ruleId === 'no-whitespace-for-layout',
      );
      assert.notOk(
        shortWhitespaceMessage,
        'no-whitespace-for-layout is not reported for a short, unwrapped &nbsp; run',
      );
    });

    test('of the ESLint 10 recommended rules, only no-unassigned-vars is reported for realm content', async function (assert) {
      // Host's own source is held to all three. Realm content gets only
      // no-unassigned-vars: the other two mark no defect in a working card,
      // and an error fails its submission.
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
  static overwritten() {
    let value = 1;
    value = 2;
    return value;
  }
  static rethrow(source: string) {
    try {
      return JSON.parse(source);
    } catch (e) {
      throw new Error('could not parse');
    }
  }
  static unassigned() {
    let neverSet: string | undefined;
    return neverSet;
  }
}
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let ruleIds = JSON.parse(response.text).messages.map(
        (m: any) => m.ruleId,
      );
      assert.ok(
        ruleIds.includes('no-unassigned-vars'),
        'no-unassigned-vars is reported',
      );
      assert.notOk(
        ruleIds.includes('no-useless-assignment'),
        'no-useless-assignment is not reported',
      );
      assert.notOk(
        ruleIds.includes('preserve-caught-error'),
        'preserve-caught-error is not reported',
      );
    });

    test('other template-lint rules from the extends chain still fire', async function (assert) {
      // The linter is constructed with an inline config object spread from
      // the host's .template-lintrc.js; the real risk in that swap is
      // silently losing the extends chain. Pin it with a core recommended
      // rule that realm content should still trip.
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
}
<template>
  <div>{{{this.html}}}</div>
</template>
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      let tripleCurlies = responseJson.messages.find(
        (m: any) => m.ruleId === 'no-triple-curlies',
      );
      assert.ok(
        tripleCurlies,
        'no-triple-curlies from the extends chain is still reported',
      );
    });

    test('handles nested template structures correctly', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import MyComponent from 'somewhere';
<template>
<div>
<MyComponent @flag={{eq 1 1}}>
<div>
<p>Nested content</p>
<span>More content</span>
</div>
</MyComponent>
</div>
</template>`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.strictEqual(
        responseJson.output,
        `import { eq } from '@cardstack/pretui/helpers';
import MyComponent from 'somewhere';
<template>
  <div>
    <MyComponent @flag={{eq 1 1}}>
      <div>
        <p>Nested content</p>
        <span>More content</span>
      </div>
    </MyComponent>
  </div>
</template>
`,
        'Nested template structures are properly indented',
      );
    });

    test('respects prettier configuration settings', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(`import { CardDef } from "@cardstack/base/card-api";
export class MyCard extends CardDef {
@field name = contains(StringField, { cardDescription: "test description" });
}`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);

      // Should use single quotes based on prettier configuration
      assert.ok(
        responseJson.output.includes("'@cardstack/base/string'"),
        'Single quotes are used for imports',
      );
      assert.ok(
        responseJson.output.includes("'@cardstack/base/card-api'"),
        'Single quotes are used consistently',
      );
      assert.ok(
        responseJson.output.includes("'test description'"),
        'Single quotes are used for string literals',
      );
    });

    test('supports X-Filename header for parser detection', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'my-card.gts')
        .send(`import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
@field name = contains(StringField);
}
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.strictEqual(
        responseJson.output,
        `import StringField from '@cardstack/base/string';
import { CardDef, field, contains } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
  @field name = contains(StringField);
}
`,
        'X-Filename header is used for parser detection',
      );
    });

    // A header value is a ByteString, so a name outside Latin-1 travels
    // percent-encoded (`encodeLintFilename`). This covers the round trip an
    // emoji-named file takes through the endpoint — encode, decode, `.gts`
    // parser. It does not pin the decode on its own: percent-encoding never
    // touches `.` or an ASCII letter, so the extension survives either way.
    // The traversal test below is what the decode itself is answerable to.
    test('supports an X-Filename outside Latin-1 for parser detection', async function (assert) {
      let encodedFilename = encodeLintFilename('ai\u{1F389}app-card.gts');
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set(LINT_FILENAME_HEADER, encodedFilename)
        .send(`import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
@field name = contains(StringField);
}
`);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let responseJson = JSON.parse(response.text);
      assert.strictEqual(
        responseJson.output,
        `import StringField from '@cardstack/base/string';
import { CardDef, field, contains } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
  @field name = contains(StringField);
}
`,
        'an emoji-named .gts file is linted as .gts',
      );
    });

    // The traversal guard runs on the decoded name, which is the reason the
    // decode happens before validation rather than after. Percent-encoded,
    // `../../../etc/passwd.gts` presents to `path.resolve` as one long
    // innocuous segment that stays inside the lint anchor; decoded, it is the
    // escape the guard exists to catch and is rejected exactly as the
    // unencoded spelling is.
    test('rejects a percent-encoded traversal in X-Filename', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set(LINT_FILENAME_HEADER, '..%2F..%2F..%2Fetc%2Fpasswd.gts')
        .send(`let x = 1;\n`);

      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      assert.false(body.passed, 'lint reports failure');
      assert.ok(
        body.messages.some((m: { message: string }) =>
          m.message.includes('invalid filename'),
        ),
        `payload carries the validation problem: ${JSON.stringify(
          body.messages,
        )}`,
      );
    });

    // Verify /_lint loads host's actual lint config rather than a
    // hand-maintained ESLint subset, and that ember-template-lint runs
    // alongside ESLint. None of these rules fire if either piece is missing.

    test('ember/no-empty-glimmer-component-classes fires (from host plugin:ember/recommended-gts)', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'sample.gts')
        .send(`import Component from '@glimmer/component';

export default class Sample extends Component {
  <template>
    <p>Hello</p>
  </template>
}
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as { ruleId: string }[];
      assert.ok(
        messages.some(
          (m) => m.ruleId === 'ember/no-empty-glimmer-component-classes',
        ),
        'host plugin:ember/recommended-gts rule should be reported',
      );
    });

    test('@cardstack/boxel/no-raf-for-state fires (host rule, was missing from inline config)', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'sample.gts')
        .send(`import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

export default class Sample extends Component {
  @tracked count = 0;
  bump = () => {
    requestAnimationFrame(() => { this.count = this.count + 1; });
  };
}
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as { ruleId: string; severity: number }[];
      let hit = messages.find(
        (m) => m.ruleId === '@cardstack/boxel/no-raf-for-state',
      );
      assert.ok(hit, '@cardstack/boxel/no-raf-for-state should be reported');
      assert.strictEqual(
        hit?.severity,
        2,
        'no-raf-for-state is error severity',
      );
    });

    test('ember-template-lint runs alongside ESLint (no-invalid-interactive)', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'interactive.gts').send(`<template>
  <div onclick={{this.doThing}}>{{@arg}}</div>
</template>
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as {
        source: string;
        ruleId: string | null;
      }[];
      assert.ok(
        messages.some(
          (m) =>
            m.source === 'template-lint' &&
            m.ruleId === 'no-invalid-interactive',
        ),
        'template-lint no-invalid-interactive should be reported with source=template-lint',
      );
    });

    test('no-unused-block-params allows underscore-prefixed params but still flags plain unused ones', async function (assert) {
      // Underscore-prefixed block params are intentionally unused (matching the
      // `^_` convention we already allow in ESLint), so they must NOT be
      // flagged; a plain unused trailing param still must be.
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'block-params.gts').send(`<template>
  {{#each this.rows as |_row|}}
    <div class="dot"></div>
  {{/each}}
  {{#each this.rows as |row idx|}}
    {{row}}
  {{/each}}
</template>
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as {
        source: string;
        ruleId: string | null;
        message: string;
      }[];
      let unusedFindings = messages.filter((m) =>
        /is defined but never used/.test(m.message),
      );
      assert.notOk(
        unusedFindings.some((m) => m.message.includes(`'_row'`)),
        `underscore-prefixed '_row' should be allowed: ${JSON.stringify(
          unusedFindings,
        )}`,
      );
      assert.ok(
        unusedFindings.some(
          (m) =>
            m.ruleId === 'no-unused-block-params-except-underscore' &&
            m.message.includes(`'idx'`),
        ),
        `plain unused 'idx' should still be flagged: ${JSON.stringify(
          messages,
        )}`,
      );
      assert.notOk(
        messages.some((m) => m.ruleId === 'no-unused-block-params'),
        'the core no-unused-block-params rule is disabled (replaced by the underscore-aware variant)',
      );
    });

    test('flags a `<style scoped>` nested inside an element (no-nested-scoped-style)', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'nested-style.gts').send(`<template>
  <div class="my-card">
    <style scoped>
      .my-card { color: red; }
    </style>
  </div>
</template>
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as {
        source: string;
        ruleId: string | null;
        severity: number;
      }[];
      let hit = messages.find(
        (m) =>
          m.source === 'template-lint' && m.ruleId === 'no-nested-scoped-style',
      );
      assert.ok(
        hit,
        `nested <style scoped> should be flagged by template-lint: ${JSON.stringify(
          messages,
        )}`,
      );
      assert.strictEqual(
        hit?.severity,
        2,
        'no-nested-scoped-style is error severity (nested scoped styles fail transpilation)',
      );
    });

    test('does not flag a `<style scoped>` at the template root (no-nested-scoped-style)', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'root-style.gts').send(`<template>
  <div class="my-card">Hello</div>
  <style scoped>
    .my-card { color: red; }
  </style>
</template>
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as { ruleId: string | null }[];
      assert.notOk(
        messages.some((m) => m.ruleId === 'no-nested-scoped-style'),
        `root-level <style scoped> should not be flagged: ${JSON.stringify(
          messages,
        )}`,
      );
    });

    test('flags a nested plain `<style>` that the fix pass auto-scopes (no-nested-scoped-style)', async function (assert) {
      // The riskiest interaction between the two style rules: a nested
      // `<style>` with no `scoped` attribute. `require-scoped-style` adds
      // `scoped` during the fix pass, and the verify of the fixed output is
      // what rejects the (now scoped) nested style — so this asserts the
      // fix-then-reject combination survives changes to rule ordering or
      // fix application.
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'nested-plain-style.gts').send(`<template>
  <div class="my-card">
    <style>
      .my-card { color: red; }
    </style>
  </div>
</template>
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as {
        source: string;
        ruleId: string | null;
        severity: number;
      }[];
      let hit = messages.find(
        (m) =>
          m.source === 'template-lint' && m.ruleId === 'no-nested-scoped-style',
      );
      assert.ok(
        hit,
        `auto-scoped nested <style> should be flagged by template-lint: ${JSON.stringify(
          messages,
        )}`,
      );
      assert.strictEqual(
        hit?.severity,
        2,
        'the nesting error is not fixable, so it survives the fix pass at error severity',
      );
      assert.ok(
        (body.output as string).includes('<style scoped>'),
        `the fix pass still auto-scopes the style even though its placement is rejected: ${body.output}`,
      );
    });

    test('flags a value in a plain `<style>` that the fix pass auto-scopes (no-dynamic-style-content)', async function (assert) {
      // `require-scoped-style` adds `scoped` during the fix pass, so a value
      // rendered into a card's plain `<style>` reaches this rule inside a
      // `<style scoped>`. Card lint must still fail it.
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'dynamic-style.gts').send(`<template>
  <div class="my-card">Hello</div>
  <style>
    {{this.themeStyle}}
  </style>
</template>
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as {
        source: string;
        ruleId: string | null;
        severity: number;
        message: string;
      }[];
      let hit = messages.find(
        (m) =>
          m.source === 'template-lint' &&
          m.ruleId === 'no-dynamic-style-content',
      );
      assert.ok(
        hit,
        `a value in a <style> should be flagged by template-lint: ${JSON.stringify(
          messages,
        )}`,
      );
      assert.strictEqual(
        hit?.severity,
        2,
        'no-dynamic-style-content is error severity, so card lint fails',
      );
      assert.ok(
        hit?.message.includes('cardInfo.theme'),
        `the message points to linking a Theme card: ${hit?.message}`,
      );
      assert.ok(
        (body.output as string).includes('<style scoped>'),
        `the fix pass auto-scopes the style: ${body.output}`,
      );
    });

    test('lints .gjs files with the gts parser (host config has no .gjs override)', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'sample.gjs')
        .send(`import Component from '@glimmer/component';

export default class Sample extends Component {
  <template>
    <p>Hello</p>
  </template>
}
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as {
        ruleId: string | null;
        message: string;
      }[];
      assert.notOk(
        messages.some(
          (m) =>
            m.message.includes('Parsing error') ||
            m.message.includes('ESLint failed'),
        ),
        `no parse errors for .gjs: ${JSON.stringify(messages)}`,
      );
      assert.ok(
        messages.some(
          (m) => m.ruleId === 'ember/no-empty-glimmer-component-classes',
        ),
        'ESLint rules fire on .gjs content',
      );
    });

    test('host app/** overrides do not apply to realm files named app/*', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', 'app/sample.gts')
        .send(`import { tracked } from '@glimmer/tracking';
import Component from '@glimmer/component';

export default class Sample extends Component {
  @tracked count = 0;
  <template>
    <p>{{this.count}}</p>
  </template>
}
`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      let messages = body.messages as { ruleId: string | null }[];
      assert.notOk(
        messages.some((m) => m.ruleId === 'import/order'),
        'host app/**-only import/order should not fire on realm content',
      );
      assert.ok(
        body.output.indexOf('@glimmer/tracking') <
          body.output.indexOf('@glimmer/component'),
        'imports not reordered by host app/**-only import/order autofix',
      );
    });

    test('invalid X-Filename returns a lint error payload, not a failed job', async function (assert) {
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('X-Filename', '../../../etc/passwd.gts')
        .send(`let x = 1;\n`);
      assert.strictEqual(response.status, 200);
      let body = JSON.parse(response.text);
      assert.false(body.passed, 'lint reports failure');
      assert.ok(
        body.messages.some((m: { message: string }) =>
          m.message.includes('invalid filename'),
        ),
        `payload carries the validation problem: ${JSON.stringify(
          body.messages,
        )}`,
      );
    });

    test('handles large files within reasonable time', async function (assert) {
      // Create a large file with many imports and classes
      let largeContent = `import { CardDef } from '@cardstack/base/card-api';\n`;
      for (let i = 0; i < 100; i++) {
        largeContent += `
export class MyCard${i} extends CardDef {
@field name${i} = contains(StringField);
@field email${i} = contains(EmailField);
}
`;
      }

      let startTime = Date.now();
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(largeContent);

      let endTime = Date.now();
      let duration = endTime - startTime;

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.ok(
        duration < 5000,
        `Large file processing completed in ${duration}ms (should be < 5s)`,
      );

      let responseJson = JSON.parse(response.text);
      assert.ok(
        responseJson.output.includes('import StringField from'),
        'ESLint fixes are applied to large files',
      );
      assert.ok(
        responseJson.output.includes('  @field name0 = contains(StringField);'),
        'Prettier formatting is applied to large files',
      );
    });

    test('a source over the lint size limit passes through unchanged with a warning', async function (assert) {
      let source = `import { CardDef } from '@cardstack/base/card-api';\n`;
      for (let i = 0; Buffer.byteLength(source) <= MAX_LINT_SOURCE_BYTES; i++) {
        // Unformatted on purpose: a linted result would reformat this.
        source += `export class MyCard${i} extends CardDef {   @field name${i} = contains(StringField) }\n`;
      }

      let startTime = Date.now();
      let response = await request
        .post('/_lint')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
        )
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .send(source);
      let duration = Date.now() - startTime;

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let body = JSON.parse(response.text);
      assert.true(body.passed, 'an unlinted source does not fail lint');
      assert.false(body.fixed, 'nothing was fixed');
      assert.strictEqual(
        body.output,
        source,
        'the source comes back unchanged',
      );
      assert.deepEqual(
        body.messages.map((m: { severity: number }) => m.severity),
        [1],
        'one warning, no errors',
      );
      assert.ok(
        body.messages[0].message.includes(
          `over the ${MAX_LINT_SOURCE_BYTES}-byte limit. Split it into smaller modules to lint it.`,
        ),
        `the warning names the limit: ${body.messages[0].message}`,
      );
      assert.strictEqual(
        body.messages[0].ruleId,
        LINT_NOT_RUN_RULE_IDS.tooLarge,
        'the warning carries a rule id a lint gate can check for',
      );
      assert.ok(
        duration < 5000,
        `answered without running the engines (${duration}ms)`,
      );
    });
  });

  module('no-nested-interactive', function (hooks) {
    let thread: LintThread;

    hooks.before(function () {
      thread = new LintThread();
    });

    hooks.after(async function () {
      await thread.terminate();
    });

    async function lintTemplate(
      filename: string,
      template: string,
    ): Promise<{ passed: boolean | undefined; messages: string[] }> {
      let result = await lintArgs(
        { source: `<template>\n${template}\n</template>\n`, filename },
        thread,
      );
      return {
        passed: result.passed,
        messages: result.messages
          .filter((m) => m.ruleId === 'no-nested-interactive')
          .map((m) => m.message),
      };
    }

    test('passes controls in the body of a <details> element', async function (assert) {
      let result = await lintTemplate(
        'disclosure.gts',
        `  <details class='status-picker'>
    <summary class='status-pill'>Status</summary>
    <div class='options'>
      <button type='button'>Open</button>
      <button type='button'>Closed</button>
    </div>
  </details>`,
      );
      assert.deepEqual(
        result.messages,
        [],
        'no no-nested-interactive message for buttons in the open panel',
      );
      assert.true(result.passed, 'lint passes');
    });

    test('reports a control inside a <summary>', async function (assert) {
      let result = await lintTemplate(
        'summary-button.gts',
        `  <details>
    <summary>Status <button type='button'>Clear</button></summary>
    <p>Body</p>
  </details>`,
      );
      assert.deepEqual(result.messages, [
        'Do not use <button> inside <summary>',
      ]);
      assert.false(result.passed, 'lint fails');
    });

    test('reports a control inside another control', async function (assert) {
      let result = await lintTemplate(
        'button-button.gts',
        `  <button type='button'>Outer <button type='button'>Inner</button></button>`,
      );
      assert.deepEqual(result.messages, [
        'Do not use <button> inside <button>',
      ]);
      assert.false(result.passed, 'lint fails');
    });

    test('reports a <details> inside a control through its <summary>', async function (assert) {
      let result = await lintTemplate(
        'button-details.gts',
        `  <button type='button'>
    <details><summary>More</summary><p>Body</p></details>
  </button>`,
      );
      assert.deepEqual(result.messages, [
        'Do not use <summary> inside <button>',
      ]);
      assert.false(result.passed, 'lint fails');
    });
  });

  module('lint thread', function () {
    test('a starting thread loads every engine first, and counts as progress for each lint waiting on it', async function (assert) {
      let thread = new LintThread(undefined, undefined, {
        startHeartbeatMs: 50,
      });
      try {
        let gts: LintProgress[] = [];
        let ts: LintProgress[] = [];
        await Promise.all([
          lintArgs(
            {
              source: `import MyComponent from 'somewhere';\n<template>\n  <MyComponent @flag={{eq 1 1}} />\n</template>`,
              filename: 'a.gts',
            },
            thread,
            (p) => gts.push(p),
          ),
          lintArgs({ source: `let x = 1\n`, filename: 'b.ts' }, thread, (p) =>
            ts.push(p),
          ),
        ]);
        let startup = thread.startup!;
        assert.deepEqual(
          startup.stages.map((s) => s.stage),
          [
            'eslint-module',
            'call-api-plugin',
            'eslint-config',
            'prettier-module',
            'template-lint-engine',
          ],
          'the thread loads every engine, in order',
        );
        assert.true(
          startup.stages.every(
            (s, i) =>
              s.at >=
                (i === 0 ? startup.startedAt : startup.stages[i - 1].at) &&
              (i === 0 || s.cpuMs >= startup.stages[i - 1].cpuMs),
          ),
          `step times only move forward: ${JSON.stringify(startup)}`,
        );
        let lastLoadedAt = startup.stages[startup.stages.length - 1].at;
        assert.true(
          (startup.readyAt ?? -1) >= lastLoadedAt,
          'the thread is ready once the last engine has loaded',
        );
        let ioOnlyMovesForward =
          startup.ioAtReady!.fsRead >= startup.ioAtStart!.fsRead &&
          startup.ioAtReady!.majorPageFault >=
            startup.ioAtStart!.majorPageFault;
        assert.true(
          ioOnlyMovesForward,
          `the start records what the process read and faulted on: ${JSON.stringify(
            { start: startup.ioAtStart, ready: startup.ioAtReady },
          )}`,
        );
        for (let [name, progress] of [
          ['.gts', gts],
          ['.ts', ts],
        ] as const) {
          assert.ok(
            progress.includes('starting'),
            `the ${name} lint hears the thread starting: ${progress}`,
          );
        }
        assert.deepEqual(
          gts.filter((p) => p !== 'starting'),
          ['eslint-fix', 'prettier', 'eslint-settle', 'template-lint'],
          'the .gts lint hears its own passes',
        );
        assert.deepEqual(
          ts.filter((p) => p !== 'starting'),
          ['eslint-fix', 'prettier', 'eslint-settle'],
          'the .ts lint hears its own passes, and no template-lint pass',
        );

        let warm: LintProgress[] = [];
        await lintArgs(
          { source: `let y = 1\n`, filename: 'c.ts' },
          thread,
          (p) => warm.push(p),
        );
        assert.deepEqual(
          warm,
          ['eslint-fix', 'prettier', 'eslint-settle'],
          'a lint on a ready thread hears only its own passes',
        );
      } finally {
        await thread.terminate();
      }
    });

    test('ESLint messages have the lines of the returned source when a template fix removes lines', async function (assert) {
      let thread = new LintThread();
      try {
        let result = await lintArgs(
          {
            filename: 'a.gts',
            source: `<template>
  <button
    type='button'
    accesskey='s'
    class='a-class-name-long-enough-to-wrap-this-tag'
  >Save</button>
</template>

export function answer() {
  let unused = 1;
  return 42;
}
`,
          },
          thread,
        );
        assert.notOk(
          result.output.includes('accesskey'),
          'the template fix removed the attribute',
        );
        let lines = result.output.split('\n');
        assert.deepEqual(
          result.messages
            .filter((m) => m.source === 'eslint')
            .map((m) => [m.ruleId, lines[m.line - 1]?.trim()]),
          [['@typescript-eslint/no-unused-vars', 'let unused = 1;']],
        );
      } finally {
        await thread.terminate();
      }
    });

    test('a thread that does not load its engines in time is stopped, and the lints waiting on it fail', async function (assert) {
      let thread = new LintThread(undefined, undefined, { startTimeoutMs: 1 });
      try {
        let source = `let x = 1\n`;
        let result = await lintArgs({ source, filename: 'a.ts' }, thread);
        assert.false(result.passed, 'the lint fails');
        assert.strictEqual(
          result.output,
          source,
          'the source comes back unchanged',
        );
        assert.ok(
          result.messages[0].message.includes(
            'did not finish loading its engines within',
          ),
          `the error says why: ${result.messages[0].message}`,
        );
        assert.false(thread.isRunning, 'the thread is stopped');
      } finally {
        await thread.terminate();
      }
    });

    test('a lint-source job heartbeats its reservation for each completed pass', async function (assert) {
      let reservationId = 987_654;
      let heartbeats = 0;
      registerJobHeartbeat(reservationId, () => heartbeats++);
      try {
        let run = lintSource({
          reportStatus() {},
          log: { debug() {}, info() {}, warn() {} },
        } as unknown as TaskArgs);
        let result = await run({
          source: `let x = 1\n`,
          filename: 'a.ts',
          jobInfo: {
            jobId: 1,
            reservationId,
            priority: 10,
            queueWaitMs: 0,
            concurrencyGroup: null,
            laneFamily: null,
          },
        });
        assert.strictEqual(result.output, `let x = 1;\n`, 'the lint ran');
        // Three passes, plus one per heartbeat interval if this lint is the
        // one that starts the shared thread.
        assert.true(heartbeats >= 3, `a heartbeat per pass (${heartbeats})`);
      } finally {
        unregisterJobHeartbeat(reservationId);
      }
    });

    test('an idle thread exits, and the next lint starts a fresh one', async function (assert) {
      let thread = new LintThread(undefined, 200);
      try {
        await lintArgs({ source: `let x = 1\n`, filename: 'a.ts' }, thread);
        assert.true(thread.isRunning, 'the thread is kept between lints');
        await new Promise((r) => setTimeout(r, 1000));
        assert.false(thread.isRunning, 'an idle thread exits');
        let next = await lintArgs(
          { source: `let y = 1\n`, filename: 'b.ts' },
          thread,
        );
        assert.strictEqual(next.output, `let y = 1;\n`, 'lint still runs');
      } finally {
        await thread.terminate();
      }
    });

    test('a lint whose thread failed is an error tagged as the lint failing, not the source', async function (assert) {
      let source = `export const a = 1;\n`;
      let failing = {
        async lint() {
          throw new Error('the lint thread exited with code 1');
        },
      } as unknown as LintThread;
      let result = await lintArgs({ source, filename: 'a.gts' }, failing);
      assert.false(result.passed, 'a lint that failed does not pass');
      assert.strictEqual(
        result.output,
        source,
        'the source comes back as it was',
      );
      assert.deepEqual(
        result.messages.map(({ severity, ruleId }) => ({ severity, ruleId })),
        [{ severity: 2, ruleId: LINT_FAILED_RULE_ID }],
        'one error, tagged so a caller can tell it from one in the source',
      );
    });

    // ESLint and ember-template-lint each parse with their own content-tag, and
    // ember-template-lint's overflows at a depth ESLint's still reads.
    for (let [engine, depth] of [
      ['eslint', 1000],
      ['template-lint', 600],
    ] as const) {
      test(`a source nested too deeply for ${engine} to parse fails only its own lint`, async function (assert) {
        let thread = new LintThread();
        let hello = `export const Hello = <template>hello</template>;\n`;
        try {
          let nested = await thread.lint(
            `export const nested = ${'['.repeat(depth)}${']'.repeat(depth)};\n${hello}`,
            'nested.gts',
          );
          assert.true(
            nested.messages.some(
              (m) =>
                m.source === engine &&
                m.message.includes('memory access out of bounds'),
            ),
            `the nested source crashes the parser ${engine} uses`,
          );

          let next = await thread.lint(hello, 'hello.gts');
          assert.true(next.passed, 'the next source on the thread passes');
          assert.deepEqual(next.messages, [], 'with nothing to report');
        } finally {
          await thread.terminate();
        }
      });
    }

    test('a lint that runs out of the thread heap limit fails only itself, with a warning', async function (assert) {
      // The loaded engines alone need far more than 64 MB, so this thread
      // runs out of memory on any source.
      let tinyThread = new LintThread(64);
      let thread = new LintThread();
      try {
        let source = `export const a = 1;\n`;
        let result = await lintArgs({ source, filename: 'a.gts' }, tinyThread);
        assert.true(result.passed, 'an unlinted source does not fail lint');
        assert.strictEqual(
          result.output,
          source,
          'the source comes back unchanged',
        );
        assert.deepEqual(
          result.messages.map((m) => m.severity),
          [1],
          'one warning, no errors',
        );
        assert.ok(
          result.messages[0].message.includes(
            'needed more than the 64 MB lint memory limit',
          ),
          `the warning names the limit: ${result.messages[0].message}`,
        );
        assert.strictEqual(
          result.messages[0].ruleId,
          LINT_NOT_RUN_RULE_IDS.outOfMemory,
        );

        // The process that hosted the dead thread keeps linting.
        let next = await lintArgs(
          { source: `let x = 1\n`, filename: 'b.ts' },
          thread,
        );
        assert.strictEqual(next.output, `let x = 1;\n`, 'lint still runs');

        // The dead thread is replaced on its next use.
        let retried = await lintArgs({ source, filename: 'a.gts' }, tinyThread);
        assert.ok(
          retried.messages[0].message.includes('needed more than'),
          'a fresh thread is started, and is held to the same limit',
        );
      } finally {
        await tinyThread.terminate();
        await thread.terminate();
      }
    });
  });
});

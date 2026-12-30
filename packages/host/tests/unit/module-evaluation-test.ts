import { module, test } from 'qunit';

import { Loader } from '@cardstack/runtime-common';
import { evaluateModuleInCurrentRealm } from '@cardstack/runtime-common/loader';
import {
  canEvaluateStrings,
  evaluateModuleWithInlineScript,
  type ModuleRegistration,
} from '@cardstack/runtime-common/script-evaluation';

type Evaluator = (amdSource: string, id: string) => ModuleRegistration;

const evaluators: [string, Evaluator][] = [
  ['eval', evaluateModuleInCurrentRealm],
  ['inline-script', evaluateModuleWithInlineScript],
];

const ID = 'https://module-evaluation.example/m.js';

// The value `run` threw, or `notThrown` when it returned.
const notThrown = Symbol('not thrown');
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (e) {
    return e;
  }
  return notThrown;
}

// An inline script's syntax error reaches the page's own `window.onerror`
// before the evaluator's listener, and the test runner reports it there as a
// global failure. The page handler stands aside while `run` runs.
function thrownBySyntaxError(run: () => unknown): unknown {
  let pageHandler = window.onerror;
  window.onerror = () => true;
  try {
    return thrownBy(run);
  } finally {
    window.onerror = pageHandler;
  }
}

module('Unit | module evaluation', function () {
  for (let [name, evaluate] of evaluators) {
    module(`${name} evaluator`, function () {
      test('returns what the module registered', function (assert) {
        let registration = evaluate(
          `define("m", ["exports", "./dep.js"], function (exports, dep) {
             exports.answer = dep.base + 1;
           });`,
          ID,
        );
        assert.deepEqual(registration.dependencyList, ['exports', './dep.js']);
        let exports: Record<string, unknown> = {};
        registration.implementation(exports, { base: 41 });
        assert.strictEqual(exports.answer, 42);
      });

      test('runs the module text in strict mode', function (assert) {
        let thrown = thrownBy(() =>
          evaluate(
            `boxelModuleEvaluationSloppyGlobal = 1;
             define("m", [], function () {});`,
            ID,
          ),
        );
        assert.true(
          thrown instanceof ReferenceError,
          'assigning an undeclared name throws',
        );
        assert.false(
          'boxelModuleEvaluationSloppyGlobal' in globalThis,
          'no global was created',
        );
      });

      test('throws what the module text throws at the top level', function (assert) {
        let thrown = thrownBy(() =>
          evaluate(
            `define("m", [], function () {});
             throw new TypeError("top-level failure");`,
            ID,
          ),
        );
        assert.true(thrown instanceof TypeError);
        assert.strictEqual((thrown as Error).message, 'top-level failure');
      });

      test('throws a falsy value the module text throws', function (assert) {
        assert.strictEqual(
          thrownBy(() => evaluate(`throw 0;`, ID)),
          0,
          'a thrown 0',
        );
        assert.strictEqual(
          thrownBy(() => evaluate(`throw undefined;`, ID)),
          undefined,
          'a thrown undefined',
        );
      });

      test('throws a SyntaxError for text that does not parse', function (assert) {
        let thrown = thrownBySyntaxError(() =>
          evaluate(
            `define("m", [], function () {
               let x = ;
             });`,
            ID,
          ),
        );
        assert.true(thrown instanceof SyntaxError, String(thrown));
      });

      test('refuses text that never calls define', function (assert) {
        assert.throws(
          () => evaluate(`let unused = 1;`, ID),
          new RegExp(`Module ${ID} did not register itself`),
        );
      });
    });
  }

  test('the inline-script evaluator names the module and position of a syntax error', function (assert) {
    let thrown = thrownBySyntaxError(() =>
      evaluateModuleWithInlineScript(
        `define("m", [], function () {
           let x = ;
         });`,
        ID,
      ),
    );
    assert.true(thrown instanceof SyntaxError);
    assert.true(
      (thrown as Error).message.includes(`(${ID}:2:`),
      (thrown as Error).message,
    );
  });

  module('a Loader', function (hooks) {
    let added: Node[];
    let observer: MutationObserver;

    function collect(records: MutationRecord[]) {
      for (let record of records) {
        added.push(
          ...[...record.addedNodes].filter(
            (node) => node.nodeName === 'SCRIPT',
          ),
        );
      }
    }

    hooks.beforeEach(function () {
      added = [];
      observer = new MutationObserver(collect);
      observer.observe(document.head, { childList: true });
    });

    hooks.afterEach(function () {
      observer.disconnect();
      delete (globalThis as any).__boxelModuleEvaluator;
    });

    function scriptsAdded(): Node[] {
      collect(observer.takeRecords());
      return added;
    }

    async function loadAnswer(url: string): Promise<number> {
      let loader = new Loader(
        async () =>
          new Response(`export const answer = 42;`, {
            status: 200,
            headers: { 'content-type': 'text/javascript' },
          }),
      );
      let { answer } = await loader.import<{ answer: number }>(url);
      return answer;
    }

    test("on the app's page evaluates modules with eval", async function (assert) {
      assert.true(canEvaluateStrings());
      assert.strictEqual(
        await loadAnswer('https://module-evaluation.example/eval'),
        42,
      );
      assert.strictEqual(scriptsAdded().length, 0, 'no inline script ran');
    });

    test('on a page that sets __boxelModuleEvaluator runs modules as inline scripts', async function (assert) {
      (globalThis as any).__boxelModuleEvaluator = 'inline-script';
      let scriptsBefore = document.head.querySelectorAll('script').length;
      assert.false(canEvaluateStrings());
      assert.strictEqual(
        await loadAnswer('https://module-evaluation.example/inline'),
        42,
      );
      assert.true(scriptsAdded().length > 0, 'the module ran as a script');
      assert.strictEqual(
        document.head.querySelectorAll('script').length,
        scriptsBefore,
        'each script element is removed after it runs',
      );
    });
  });
});

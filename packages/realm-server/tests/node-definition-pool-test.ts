import QUnit from 'qunit';
const { module, test } = QUnit;
import { spawn } from 'child_process';
import { readFileSync, existsSync } from 'fs';
import { basename, join } from 'path';

import { trimExecutableExtension } from '@cardstack/runtime-common';
import { lowerOperationDeclarations } from '@cardstack/runtime-common/card-operations';
import { resolveModuleDefinitions } from '@cardstack/runtime-common/definition-resolver/resolve';
import type {
  LowerOperations,
  ResolvedModule,
} from '@cardstack/runtime-common/definition-resolver/types';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import type { ModuleIR } from '@cardstack/runtime-common/module-ir/types';
import type { ModuleLookup } from '@cardstack/runtime-common/node-definitions/build-entry';
import type { ModuleSource } from '@cardstack/runtime-common/translator/helpers';

import { NodeDefinitionPool } from '../lib/node-definition-pool.ts';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
import { REPO_REALMS } from './helpers/definition-resolver.ts';

const realmURL = 'http://test-realm/test/';

const files: Record<string, string> = {
  'address.gts': `
    import { contains, field, FieldDef } from "@cardstack/base/card-api";
    import StringField from "@cardstack/base/string";
    export class Address extends FieldDef {
      @field city = contains(StringField);
    }
  `,
  'fees.ts': `
    export const withFee = (amount: number) => amount + 5;
  `,
  'visit.gts': `
    import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
    import NumberField from "@cardstack/base/number";
    import StringField from "@cardstack/base/string";
    import BuildingIcon from "@cardstack/boxel-icons/building";
    import { Address } from "./address";
    import { withFee } from "./fees";
    export class Visit extends CardDef {
      static displayName = "Visit";
      static icon = BuildingIcon;
      @field reason = contains(StringField, { searchable: true });
      @field address = contains(Address);
      @field price = contains(NumberField);
      @field total = contains(NumberField, {
        computeVia: function (this: Visit) {
          return withFee(this.price);
        },
      });
      @field now = contains(NumberField, {
        computeVia: function () { return Date.now(); },
      });
      @field place = linksTo(() => Visit);
    }
    export class Unrelated {}
  `,
  'unparsable.gts': `
    import { CardDef } from "@cardstack/base/card-api";
    export class Unparsable extends CardDef {
  `,
  'imports-unparsable.gts': `
    import { Unparsable } from "./unparsable";
    export class Child extends Unparsable {}
  `,
  'orphan.gts': `
    import { Parent } from "./parent";
    export class Orphan extends Parent {}
  `,
  'iconless.gts': `
    import { CardDef } from "@cardstack/base/card-api";
    import Icon from "@cardstack/boxel-icons/no-such-icon";
    export class Iconless extends CardDef {
      static icon = Icon;
    }
  `,
  // Past the nesting limits. The BXL literal and the module nest deeper than
  // the main thread's stack can read but a thread's can, so only the limits
  // keep the answers the same.
  'deep-formula.gts': `
    import { contains, field, CardDef } from "@cardstack/base/card-api";
    import NumberField from "@cardstack/base/number";
    export class DeepFormula extends CardDef {
      @field a = contains(NumberField);
      @field total = contains(NumberField, {
        computeVia: function (this: DeepFormula) {
          return ${Array(500).fill('this.a').join(' + ')};
        },
      });
    }
  `,
  'deep-bxl.gts': `
    import { contains, field, CardDef } from "@cardstack/base/card-api";
    import NumberField from "@cardstack/base/number";
    import { bxl } from "@cardstack/bxl";
    export class DeepBxl extends CardDef {
      @field a = contains(NumberField);
      @field total = contains(NumberField, {
        computeVia: bxl\`${'('.repeat(1_500)}.a${')'.repeat(1_500)}\`,
      });
    }
  `,
  'deep-module.ts': `
    export const sum = ${Array(5_000).fill('1').join(' + ')};
  `,
};

// A module of a large bundle: about 100 characters a function, so 20,000 of
// them take seconds to parse and several hundred megabytes of heap.
function bundleSource(functions = 20_000) {
  let lines = [`function helper(y) { return y; }`];
  for (let i = 0; i < functions; i++) {
    lines.push(
      `export function f${i}(x) { let y = x * ${i}; if (y > ${i}) { return [y, "s${i}", { k: y }]; } return helper(y); }`,
    );
  }
  return lines.join('\n');
}

function sourceOf(identifier: string): string | undefined {
  if (identifier.startsWith(realmURL)) {
    let file = Object.keys(files).find(
      (name) => trimExecutableExtension(realmURL + name) === identifier,
    );
    return file ? files[file] : undefined;
  }
  for (let [prefix, dir] of Object.entries(REPO_REALMS)) {
    for (let extension of ['.gts', '.ts']) {
      let path = join(dir, identifier.slice(prefix.length) + extension);
      if (identifier.startsWith(prefix) && existsSync(path)) {
        return readFileSync(path, 'utf8');
      }
    }
  }
  return undefined;
}

// Reads modules as `RealmModules` does, with its IR cache in front of
// `parse` or the parser a lookup is given, and counts the parses.
function reader(parse: (url: string, source: string) => Promise<ModuleIR>) {
  let irs = new Map<string, Promise<ModuleSource>>();
  let parsed: string[] = [];
  let lookupModule: ModuleLookup = async (identifier, parseHere) => {
    if (
      !identifier.startsWith(realmURL) &&
      !identifier.startsWith('@cardstack/')
    ) {
      return 'non-realm';
    }
    let source = sourceOf(identifier);
    if (source === undefined) {
      return 'missing';
    }
    let pending = irs.get(identifier);
    if (!pending) {
      parsed.push(identifier);
      pending = (parseHere ?? parse)(identifier, source).then((ir) => ({
        ir,
        source,
      }));
      irs.set(identifier, pending);
    }
    return await pending;
  };
  return { lookupModule, parsed };
}

function resolveInProcess(module: ModuleSource, lookupModule: ModuleLookup) {
  return resolveModuleDefinitions(module, {
    lookupModule,
    lookupIconModuleIR: lookupPlatformIconModuleIR,
    lowerOperations: lowerOperationDeclarations as LowerOperations,
  });
}

function definedNames(resolved: ResolvedModule) {
  return 'definitions' in resolved
    ? Object.entries(resolved.definitions)
        .filter(([, entry]) => 'definition' in entry)
        .map(([name]) => name)
    : resolved.error;
}

module(basename(import.meta.filename), function () {
  test('parses and resolves as the calling thread does, errors included', async function (assert) {
    let pool = new NodeDefinitionPool({ threads: 1 });
    try {
      for (let file of Object.keys(files)) {
        let identifier = trimExecutableExtension(realmURL + file);
        let inProcess = reader(parseModuleIR);
        let pooled = reader(pool.parseModule);
        let expectedModule = await inProcess.lookupModule(identifier as any);
        let actualModule = await pooled.lookupModule(identifier as any);
        assert.deepEqual(actualModule, expectedModule, `the IR of ${file}`);
        assert.deepEqual(
          await pool.resolveModule(
            actualModule as ModuleSource,
            pooled.lookupModule,
          ),
          await resolveInProcess(
            expectedModule as ModuleSource,
            inProcess.lookupModule,
          ),
          `the definitions or error of ${file}`,
        );
      }
      let inProcess = reader(parseModuleIR);
      let ir = (await inProcess.lookupModule(
        `${realmURL}unparsable` as any,
      )) as ModuleSource;
      assert.ok(ir.ir.parseError, 'a module that does not parse is among them');
      let reasonsOf = async (file: string) =>
        JSON.stringify(
          await resolveInProcess(
            (await inProcess.lookupModule(
              `${realmURL}${file}` as any,
            )) as ModuleSource,
            inProcess.lookupModule,
          ),
        );
      assert.true(
        (await reasonsOf('deep-formula')).includes('"too-large"'),
        'a deep computeVia is too large to translate',
      );
      assert.true(
        (await reasonsOf('deep-bxl')).includes('"bxl-syntax"'),
        'a deep BXL literal does not parse',
      );
      assert.strictEqual(
        (
          (await inProcess.lookupModule(
            `${realmURL}deep-module` as any,
          )) as ModuleSource
        ).ir.parseError?.message,
        'the module nests more than 1000 levels deep',
        'a deep module does not parse',
      );
    } finally {
      await pool.close();
    }
  });

  test('the modules a resolve reaches are parsed on its own thread', async function (assert) {
    // A parse queued behind the resolve waiting for it would never start, so
    // the short limit stops the thread rather than the test timing out.
    let pool = new NodeDefinitionPool({ threads: 1, timeLimitMs: 10_000 });
    try {
      let { lookupModule, parsed } = reader(pool.parseModule);
      let visit = (await lookupModule(
        `${realmURL}visit` as any,
      )) as ModuleSource;
      let address = (await lookupModule(
        `${realmURL}address` as any,
      )) as ModuleSource;
      // Two resolves and one thread: the second waits for the thread, which
      // the first holds while it waits for the modules it reaches to parse.
      let [first, second] = await Promise.all([
        pool.resolveModule(visit, lookupModule),
        pool.resolveModule(address, lookupModule),
      ]);
      assert.deepEqual(definedNames(first), ['Visit'], 'the first resolves');
      assert.deepEqual(definedNames(second), ['Address'], 'so does the second');
      assert.true(
        parsed.includes('@cardstack/base/card-api'),
        'the modules they reach are parsed in the pool',
      );
      let { threads, threadFailures } = pool.takeStats();
      assert.strictEqual(threads, 1, 'on the one thread');
      assert.strictEqual(threadFailures, 0, 'which no limit stopped');
    } finally {
      await pool.close();
    }
  });

  test('a parse asked for by a resolve that has ended does not start beside the next job', async function (assert) {
    let pool = new NodeDefinitionPool({ threads: 1 });
    try {
      let { lookupModule: read } = reader(pool.parseModule);
      let pair = {
        source: `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import NumberField from "@cardstack/base/number";
          import { double } from "./slow";
          import { triple } from "./broken";
          export class Pair extends CardDef {
            @field n = contains(NumberField);
            @field total = contains(NumberField, {
              computeVia: function (this: Pair) {
                return double(this.n) + triple(this.n);
              },
            });
          }
        `,
      } as ModuleSource;
      pair.ir = await pool.parseModule(`${realmURL}pair.gts`, pair.source);
      let slowSource = `export const double = (n: number) => n * 2;`;
      let release!: () => void;
      let released = new Promise<void>((resolve) => (release = resolve));
      let late: Promise<ModuleIR> | undefined;
      // The translator reads the two helper modules at once. One fails, so
      // the resolve ends while the other is still being read.
      let lookupModule: ModuleLookup = async (identifier, parseHere) => {
        if (identifier === `${realmURL}broken`) {
          throw new Error('the realm answered 500');
        }
        if (identifier === `${realmURL}slow`) {
          await released;
          late = parseHere!(identifier, slowSource);
          return { ir: await late, source: slowSource };
        }
        return await read(identifier, parseHere);
      };
      let resolving = pool.resolveModule(pair, lookupModule);
      let ended = await Promise.race([
        resolving.then(
          () => true,
          () => true,
        ),
        new Promise<false>((resolve) =>
          setTimeout(() => resolve(false), 5_000),
        ),
      ]);
      assert.true(ended, 'the resolve ends without waiting for slow.ts');
      let next = pool.parseModule(`${realmURL}bundle.js`, bundleSource(5_000));
      release();
      await assert.rejects(
        (async () => {
          while (!late) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return await late;
        })(),
        new RegExp(
          `parsing ${realmURL}slow could not start: the job that needed it had ended`,
        ),
        'the parse of slow.ts does not start on the thread',
      );
      assert.ok((await next).exports, 'the next job completes');
    } finally {
      await pool.close();
    }
  });

  test('a parse that runs past its limit stops its thread, and fails only itself', async function (assert) {
    // The limit starts once a thread has loaded its code, and a parse of the
    // larger bundle takes 1.7 s on a laptop and about seven on a small
    // cloud machine.
    let pool = new NodeDefinitionPool({ threads: 2, timeLimitMs: 750 });
    try {
      // Both threads start before the slow parse, so that the limit is the
      // same whichever thread a job gets.
      await Promise.all([
        pool.parseModule(`${realmURL}address.gts`, files['address.gts']),
        pool.parseModule(`${realmURL}fees.ts`, files['fees.ts']),
      ]);
      assert.strictEqual(pool.stats().threads, 2, 'two threads have started');
      let slow = pool.parseModule(`${realmURL}bundle.js`, bundleSource(30_000));
      let next = pool.parseModule(`${realmURL}fees.ts`, files['fees.ts']);
      await assert.rejects(
        slow,
        new RegExp(
          `parsing ${realmURL}bundle\\.js took longer than 0\\.75 s, so its definition thread was stopped`,
        ),
        'the parse rejects, naming the module',
      );
      assert.deepEqual(
        await next,
        await parseModuleIR(`${realmURL}fees.ts`, files['fees.ts']),
        'the parse beside it completes',
      );
      assert.strictEqual(
        pool.takeStats().threadFailures,
        1,
        'and the failure is counted for the health line',
      );
    } finally {
      await pool.close();
    }
  });

  test('a thread that dies fails only its own work', async function (assert) {
    let pool = new NodeDefinitionPool({ threads: 2, heapLimitMb: 128 });
    try {
      let { lookupModule } = reader(pool.parseModule);
      let visit = (await lookupModule(
        `${realmURL}visit` as any,
      )) as ModuleSource;
      let huge = pool.parseModule(`${realmURL}bundle.js`, bundleSource());
      let resolving = pool.resolveModule(visit, lookupModule);
      let queued = pool.parseModule(`${realmURL}fees.ts`, files['fees.ts']);
      await assert.rejects(
        huge,
        new RegExp(
          `parsing ${realmURL}bundle\\.js ran out of its definition thread's 128 MB heap limit`,
        ),
        'the parse whose thread ran out of memory rejects, naming its module',
      );
      assert.deepEqual(
        definedNames(await resolving),
        ['Visit'],
        'the resolve on the other thread completes',
      );
      assert.ok((await queued).exports, 'so does the parse queued behind them');
      assert.strictEqual(pool.takeStats().threadFailures, 1);
    } finally {
      await pool.close();
    }
  });

  test("a thread's heap limit holds in a process started with --max-old-space-size", async function (assert) {
    let output = '';
    let child = spawn(
      process.execPath,
      [
        '--max-old-space-size=4096',
        join(import.meta.dirname, 'fixtures/thread-heap-limit-child.ts'),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    let code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    assert.strictEqual(code, 0, output);
    assert.true(
      output.includes(
        "parsing http://test/bundle.js ran out of its definition thread's 128 MB heap limit",
      ),
      output,
    );
  });
});

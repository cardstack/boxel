import QUnit from 'qunit';
const { module, test } = QUnit;
import { spawnSync } from 'child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import { convertDirectory, writeConversion } from '../lib/codemod-directory.ts';

const PACKAGE = join(import.meta.dirname, '..');

const IMPORTS = `import { CardDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
`;

// A card with a computed field the codemod converts.
function card(name: string, body = 'return this.name;', imports = '') {
  return `${IMPORTS}${imports}
export class ${name} extends CardDef {
  @field name = contains(StringField);
  @field title = contains(StringField, { computeVia() { ${body} } });
}
`;
}

type Files = Record<string, string>;

module(basename(import.meta.filename), function (hooks) {
  let dir: string;

  hooks.beforeEach(function () {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'codemod-directory-')));
  });

  hooks.afterEach(function () {
    rmSync(dir, { recursive: true });
  });

  function write(files: Files) {
    for (let [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  }

  // Every file but git's own, by path.
  function read(): Files {
    return Object.fromEntries(
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => !path.includes('/.git/'))
        .map((path) => [
          path.slice(dir.length + 1),
          readFileSync(path, 'utf8'),
        ]),
    );
  }

  function changedSince(before: Files): string[] {
    let after = read();
    return Object.keys({ ...before, ...after })
      .filter((path) => before[path] !== after[path])
      .sort();
  }

  // Runs what `mise run codemod:bxl` runs, called from `dir`.
  function codemod(...args: string[]) {
    let { status, stdout, stderr } = spawnSync(
      'sh',
      ['../../mise-tasks/codemod/bxl', ...args],
      {
        cwd: PACKAGE,
        env: { ...process.env, MISE_ORIGINAL_CWD: dir },
        encoding: 'utf8',
      },
    );
    return { status, stdout, stderr };
  }

  function reportOf(...args: string[]): RealmReport {
    let { status, stdout, stderr } = codemod(...args, '--json');
    if (status !== 0) {
      throw new Error(stderr);
    }
    return JSON.parse(stdout);
  }

  function git(...args: string[]) {
    gitIn('.', ...args);
  }

  function gitIn(path: string, ...args: string[]) {
    let { status, stderr } = spawnSync(
      'git',
      [
        ...[
          'user.name=Test',
          'user.email=test@example.com',
          'commit.gpgsign=false',
        ].flatMap((setting) => ['-c', setting]),
        ...args,
      ],
      { cwd: join(dir, path), encoding: 'utf8' },
    );
    if (status !== 0) {
      throw new Error(stderr);
    }
  }

  test('reports first, then writes what it reported, then has nothing to do', function (assert) {
    write({
      'garden/realm.json': '{}',
      'garden/plant.gts': card(
        'Plant',
        'return label(this.name);',
        `import { label } from './my text';\n`,
      ),
      'garden/my text.ts': `export const label = (s: string) => s ?? 'none';\n`,
      'garden/beds/bed.gts': card('Bed', 'return Date.now();'),
      'garden/plain.ts': `export const one = 1;\n`,
      'other.gts': card('Other'),
    });
    let before = read();
    let converted = ['beds/bed.gts', 'my text.ts', 'plant.gts'];

    let dryRun = codemod('garden');
    assert.strictEqual(dryRun.status, 0, dryRun.stderr);
    assert.deepEqual(changedSince(before), [], 'a dry run writes nothing');
    assert.true(dryRun.stdout.startsWith('# BXL conversion report'));
    assert.true(
      dryRun.stdout.includes('- `Plant` in `plant.gts`: `title`'),
      dryRun.stdout,
    );
    assert.deepEqual(
      dryRun.stderr.match(/^ {2}.+$/gm)?.map((line) => line.trim()),
      converted,
    );

    let written = codemod('garden', '--write');
    assert.strictEqual(written.status, 0, written.stderr);
    assert.strictEqual(written.stdout, dryRun.stdout, 'the same report');
    assert.deepEqual(
      changedSince(before),
      converted.map((path) => `garden/${path}`),
    );
    let after = read();
    assert.true(
      after['garden/plant.gts'].includes('helper_label(.name)'),
      after['garden/plant.gts'],
    );
    assert.true(after['garden/beds/bed.gts'].includes('@boxel-codemod'));

    let second = codemod('garden', '--write');
    assert.strictEqual(second.status, 0, second.stderr);
    assert.deepEqual(changedSince(after), []);
  });

  test('leaves alone what is ignored, linked or in another realm', function (assert) {
    write({
      '.gitignore': 'garden/generated/\n',
      'outside.gts': card('Outside'),
      'garden/realm.json': '{}',
      'garden/.boxelignore': 'drafts\n*.skip.gts\n',
      'garden/plant.gts': card('Plant'),
      'garden/a.skip.gts': card('A'),
      'garden/drafts/draft.gts': card('Draft'),
      'garden/node_modules/pkg/pkg.gts': card('Pkg'),
      'garden/.boxel-history/realm.json': '{}',
      'garden/.boxel-history/plant.gts': card('Plant'),
      'garden/.cache/plant.gts': card('Plant'),
      'garden/generated/made.gts': card('Made'),
      'garden/beds/.gitignore': '*\n!kept.skip.gts\n',
      'garden/beds/bed.gts': card('Bed'),
      'garden/beds/kept.skip.gts': card('Kept'),
      'garden/shed/realm.json': '{}',
      'garden/shed/tool.gts': card('Tool'),
    });
    symlinkSync(join(dir, 'outside.gts'), join(dir, 'garden/linked.gts'));
    git('init');
    let before = read();
    let { status, stderr } = codemod('garden', '--write', '--allow-dirty');
    assert.strictEqual(status, 0, stderr);
    assert.deepEqual(changedSince(before), [
      'garden/beds/kept.skip.gts',
      'garden/plant.gts',
    ]);
    assert.true(
      stderr.includes(`Left alone: ${join(dir, 'garden/shed')}`),
      stderr,
    );
    assert.false(stderr.includes('.boxel-history'), stderr);
  });

  test('reports an import from a realm it has no directory for', function (assert) {
    write({
      'garden/realm.json': '{}',
      'garden/price.gts': card(
        'Price',
        'return money(this.name);',
        `import { money } from 'https://realm.example/shop/money';\n`,
      ),
      'shop/money.ts': `export const money = (s: string) => s ?? 'free';\n`,
    });
    let before = read();
    let { stdout, stderr } = codemod('garden');
    assert.true(
      stdout.includes(
        "- `https://realm.example/shop/money` in `price.gts`: the codemod wasn't given a directory for it",
      ),
      stdout,
    );
    assert.true(stderr.includes('--map <realm>=<directory>'), stderr);

    let report = reportOf(
      'garden',
      '--write',
      '--map',
      'https://realm.example/shop=shop',
    );
    assert.deepEqual(report.unreadImports, []);
    assert.deepEqual(report.convertFirst, [
      {
        realm: 'https://realm.example/shop/',
        modules: [
          {
            module: 'https://realm.example/shop/money.ts',
            functions: ['money'],
          },
        ],
      },
    ]);
    assert.deepEqual(changedSince(before), [], 'the other realm is only read');
  });

  test('converts a directory inside a realm as part of that realm', function (assert) {
    write({
      'garden/.boxel-sync.json': JSON.stringify({
        realmUrl: 'https://realm.example/garden/',
        files: {},
      }),
      'garden/beds/bed.gts': card(
        'Bed',
        'return label(this.name);',
        `import { label } from '../text';\n`,
      ),
      'garden/beds/pot.gts': card(
        'Pot',
        'return label(this.name);',
        `import { label } from 'https://realm.example/garden/beds/text';\n`,
      ),
      'garden/beds/text.ts': `export const label = (s: string) => s ?? 'none';\n`,
      'garden/text.ts': `export const label = (s: string) => s ?? 'none';\n`,
      'garden/plant.gts': card('Plant'),
    });
    let before = read();
    let report = reportOf('garden/beds', '--write');
    assert.strictEqual(report.realm, 'https://realm.example/garden/');
    assert.deepEqual(report.unreadImports, []);
    assert.deepEqual(changedSince(before), [
      'garden/beds/pot.gts',
      'garden/beds/text.ts',
    ]);
    assert.deepEqual(
      report.convertFirst.flatMap(({ modules }) => modules),
      [
        {
          module: 'https://realm.example/garden/text.ts',
          functions: ['label'],
        },
      ],
    );
  });

  test("won't write over changes that aren't committed", function (assert) {
    write({
      'garden/realm.json': '{}',
      'garden/plant.gts': card('Plant'),
      'garden/bed.gts': card('Bed'),
      'garden/notes.ts': `export const one = 1;\n`,
    });
    git('init');
    git('add', 'garden/plant.gts', 'garden/notes.ts');
    git('commit', '-m', 'Add a plant');
    write({ 'garden/notes.ts': `export const two = 2;\n` });
    let before = read();

    let refused = codemod('garden', '--write');
    assert.strictEqual(refused.status, 1);
    assert.deepEqual(
      refused.stderr.match(/^ {2}.+$/gm),
      ['  bed.gts'],
      'only a file it would change is in the way',
    );
    assert.deepEqual(changedSince(before), [], 'none of them is written');

    git('add', 'garden/bed.gts');
    git('commit', '-m', 'Add a bed');
    write({ 'garden/plant.gts': card('Shrub') });
    before = read();
    refused = codemod('garden', '--write');
    assert.strictEqual(refused.status, 1);
    assert.deepEqual(refused.stderr.match(/^ {2}.+$/gm), ['  plant.gts']);
    assert.deepEqual(changedSince(before), []);

    let { status, stderr } = codemod('garden', '--write', '--allow-dirty');
    assert.strictEqual(status, 0, stderr);
    assert.deepEqual(changedSince(before), [
      'garden/bed.gts',
      'garden/plant.gts',
    ]);
  });

  test("won't write over text that git status doesn't list", function (assert) {
    write({
      '.gitignore': 'synced/\ngarden/drafts/\ngarden/nested/\n',
      'synced/realm.json': '{}',
      'synced/plant.gts': card('Plant'),
      'garden/realm.json': '{}',
      'garden/drafts/draft.gts': card('Draft'),
      'garden/nested/tool.gts': card('Tool'),
      'garden/marked/assumed.gts': card('Assumed'),
      'garden/marked/kept.gts': card('Kept'),
      'garden/marked/skipped.gts': card('Skipped'),
    });
    git('init');
    git('add', '.');
    git('commit', '-m', 'Add a garden');
    gitIn('garden/nested', 'init');
    gitIn('garden/nested', 'add', '.');
    gitIn('garden/nested', 'commit', '-m', 'Add a tool');
    git('update-index', '--assume-unchanged', 'garden/marked/assumed.gts');
    git('update-index', '--skip-worktree', 'garden/marked/skipped.gts');
    write({
      'garden/nested/tool.gts': card('Rake'),
      'garden/marked/assumed.gts': card('Edited'),
      'garden/marked/skipped.gts': card('Edited'),
    });
    let before = read();
    for (let [directory, files] of [
      ['synced', ['plant.gts']],
      ['garden/drafts', ['drafts/draft.gts']],
      ['garden/nested', ['nested/tool.gts']],
      ['garden/marked', ['marked/assumed.gts', 'marked/skipped.gts']],
    ] as [string, string[]][]) {
      let { status, stderr } = codemod(directory, '--write');
      assert.strictEqual(status, 1, directory);
      assert.deepEqual(
        stderr.match(/^ {2}.+$/gm)?.map((line) => line.trim()),
        files,
      );
    }
    assert.deepEqual(changedSince(before), []);

    gitIn('garden/nested', 'commit', '-a', '-m', 'Make it a rake');
    let { status, stderr } = codemod('garden/nested', '--write');
    assert.strictEqual(status, 0, stderr);
    assert.deepEqual(changedSince(before), ['garden/nested/tool.gts']);
  });

  test('puts every file back when one cannot be written', function (assert) {
    write({
      'garden/realm.json': '{}',
      'garden/a.gts': card(
        'A',
        'return label(this.name);',
        `import { label } from './text';\n`,
      ),
      'garden/text.ts': `export const label = (s: string) => s ?? 'none';\n`,
    });
    let before = read();
    chmodSync(join(dir, 'garden/text.ts'), 0o444);
    let { status, stderr } = codemod('garden', '--write');
    assert.strictEqual(status, 1);
    assert.true(stderr.includes('text.ts could not be written'), stderr);
    assert.true(stderr.includes('Every file is as it was'), stderr);
    assert.deepEqual(changedSince(before), []);

    chmodSync(join(dir, 'garden/text.ts'), 0o644);
    let again = codemod('garden', '--write');
    assert.strictEqual(again.status, 0, again.stderr);
    assert.deepEqual(changedSince(before), ['garden/a.gts', 'garden/text.ts']);
  });

  test("won't convert a module that isn't UTF-8, and keeps a byte order mark", function (assert) {
    let latin1 = Buffer.from(`// caf\u00e9\n${card('Plant')}`, 'latin1');
    write({ 'garden/realm.json': '{}' });
    writeFileSync(join(dir, 'garden/plant.gts'), latin1);
    let { status, stderr } = codemod('garden', '--write');
    assert.strictEqual(status, 1);
    assert.true(stderr.includes('plant.gts is not valid UTF-8'), stderr);
    assert.true(
      readFileSync(join(dir, 'garden/plant.gts')).equals(latin1),
      'its bytes are unchanged',
    );

    write({ 'garden/plant.gts': `\ufeff// café\n${card('Plant')}` });
    let before = read();
    let marked = codemod('garden', '--write');
    assert.strictEqual(marked.status, 0, marked.stderr);
    assert.deepEqual(changedSince(before), ['garden/plant.gts']);
    assert.true(
      read()['garden/plant.gts'].startsWith('\ufeff// café\n'),
      read()['garden/plant.gts'],
    );
  });

  test("won't write over an edit made while it ran", async function (assert) {
    write({
      'garden/realm.json': '{}',
      'garden/plant.gts': card('Plant'),
      'garden/bed.gts': card('Bed'),
    });
    let conversion = await convertDirectory(join(dir, 'garden'), []);
    write({ 'garden/plant.gts': card('Shrub') });
    let before = read();
    await assert.rejects(
      writeConversion(conversion, { allowDirty: true }),
      /changed while the codemod ran:\n {2}plant\.gts\n/,
    );
    assert.deepEqual(changedSince(before), []);
  });

  test('refuses arguments it has no use for', function (assert) {
    write({
      'garden/realm.json': '{}',
      'garden/readme.md': 'No modules.\n',
      'app/card.gts': card('Card'),
    });
    for (let [args, message] of [
      [[], 'Give one directory or realm URL.'],
      [['garden', 'shed'], 'Give one directory or realm URL.'],
      [['shed'], 'shed is not a directory.'],
      [['garden'], 'has no modules to convert.'],
      [['app', '--write'], 'app is not in a realm'],
      [['app', '--profile', 'me'], '--profile is for a realm URL'],
      [['garden', '--map', 'shop'], '--map takes <realm>=<directory>'],
      [['garden', '--map', 'shop=garden'], "shop is not a realm's URL"],
    ] as [string[], string][]) {
      let { status, stdout, stderr } = codemod(...args);
      assert.strictEqual(status, 1);
      assert.strictEqual(stdout, '');
      assert.true(stderr.includes(message), stderr);
    }
  });
});

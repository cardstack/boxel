import QUnit from 'qunit';
const { module, test } = QUnit;
import { execFile } from 'child_process';
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import type { Realm, RealmAdapter } from '@cardstack/runtime-common';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import { PrefixRealmNetwork } from '@cardstack/runtime-common/prefix-realm-network';
import { rri } from '@cardstack/runtime-common/realm-identifiers';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import { CodemodRefusal, type LocalRealm } from '../lib/codemod-directory.ts';
import {
  convertServedRealm,
  NoRealmAccess,
} from '../lib/codemod-served-realm.ts';
import {
  createJWT,
  setupPermissionedRealmsCached,
  testPort,
  testRealmURLFor,
} from './helpers/index.ts';

const PACKAGE = join(import.meta.dirname, '..');
const BASE: LocalRealm = {
  address: '@cardstack/base/',
  directory: join(PACKAGE, '../base'),
};

const OWNER = '@node-test_realm:localhost';
const garden = testRealmURLFor('garden/').href;
const words = `http://127.0.0.1:${testPort(4445)}/words/`;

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

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let adapter: RealmAdapter;
  let realmPath: string;
  let tokens: Record<string, string>;
  let home: string;
  let systemTmp: string | undefined;

  setupPermissionedRealmsCached(hooks, {
    realms: [
      {
        realmURL: garden,
        permissions: { [OWNER]: ['read', 'write', 'realm-owner'] },
        fileSystem: {
          'plant.gts': card(
            'Plant',
            'return label(this.name);',
            `import { label } from './my text';\n`,
          ),
          'my text.ts': `export const label = (s: string) => s ?? 'none';\n`,
          'beds/bed.gts': card('Bed'),
          'beds/clock.gts': card('Clock', 'return Date.now();'),
          'shed.gts': card(
            'Shed',
            'return shout(this.name);',
            `import { shout } from '${words}shout';\n`,
          ),
          '.boxelignore': 'ignored/\n',
          'ignored/old.gts': card('Old'),
          'fern.json': {
            data: {
              type: 'card',
              attributes: { name: 'Fern' },
              meta: { adoptsFrom: { module: rri('./plant'), name: 'Plant' } },
            },
          },
        },
      },
      {
        realmURL: words,
        permissions: {
          '@test_realm:localhost': ['read', 'write', 'realm-owner'],
          [OWNER]: ['read'],
        },
        fileSystem: {
          'shout.ts': `export function shout(s: string) { return s + '!'; }\n`,
        },
      },
    ],
    onRealmSetup({ realms: [gardenRealm, wordsRealm] }) {
      realm = gardenRealm.realm;
      adapter = gardenRealm.realmAdapter;
      realmPath = gardenRealm.realmPath;
      tokens = {
        [garden]: createJWT(realm, OWNER, ['read', 'write', 'realm-owner']),
        [words]: createJWT(wordsRealm.realm, OWNER, ['read']),
      };
    },
  });

  hooks.beforeEach(async function () {
    home = await mkdtemp(join(tmpdir(), 'codemod-served-realm-'));
    writeProfile(new URL(garden).origin);
    // Where a write saves the files it replaces.
    systemTmp = process.env.TMPDIR;
    process.env.TMPDIR = home;
  });

  hooks.afterEach(async function () {
    if (systemTmp === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = systemTmp;
    }
    // The database goes away next.
    await realm.incrementalIndexing();
    await rm(home, { recursive: true });
  });

  // Signs the Boxel CLI in, for commands run with `home` as the home directory.
  function writeProfile(realmServerUrl: string) {
    mkdirSync(join(home, '.boxel-cli'), { recursive: true });
    writeFileSync(
      join(home, '.boxel-cli/profiles.json'),
      JSON.stringify({
        activeProfile: OWNER,
        profiles: {
          [OWNER]: {
            displayName: 'Owner',
            matrixUrl: 'http://localhost:8008',
            matrixUserId: OWNER,
            realmServerUrl,
            passwordFromEnv: true,
            realmTokens: tokens,
          },
        },
      }),
    );
  }

  // Runs what `mise run codemod:bxl` runs. The realm is served by this process,
  // so it can't wait for the command synchronously.
  function codemod(
    ...args: string[]
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    let env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env.BOXEL_PROFILE;
    return new Promise((resolve) => {
      execFile(
        'sh',
        ['../../mise-tasks/codemod/bxl', ...args],
        { cwd: PACKAGE, env, maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) =>
          resolve({ status: error ? Number(error.code) : 0, stdout, stderr }),
      );
    });
  }

  function filesNamedIn(stderr: string): string[] | undefined {
    return stderr.match(/^ {2}.+$/gm)?.map((line) => line.trim());
  }

  // `onFetch` can answer a request in the server's place.
  function convert(
    onFetch: (url: string, init?: RequestInit) => Response | void = () => {},
    {
      realms = [],
      network = new PrefixRealmNetwork(),
      write = true,
    }: {
      realms?: LocalRealm[];
      network?: PrefixRealmNetwork;
      write?: boolean;
    } = {},
  ) {
    return convertServedRealm(garden, {
      realms: [...realms, BASE],
      write,
      server: {
        async fetch(url, init) {
          let answer = onFetch(url, init);
          if (answer) {
            return answer;
          }
          let realmURL = url.startsWith(garden) ? garden : words;
          return fetch(url, {
            ...init,
            headers: { ...init?.headers, Authorization: tokens[realmURL] },
          });
        },
        network,
      },
    });
  }

  async function served(path: string): Promise<string> {
    let response = await fetch(new URL(path, garden), {
      headers: {
        Accept: 'application/vnd.card+source',
        Authorization: tokens[garden],
      },
    });
    return await response.text();
  }

  function onDisk(path: string): string {
    return readFileSync(join(realmPath, path), 'utf8');
  }

  function edit(path: string, text: string) {
    mkdirSync(dirname(join(realmPath, path)), { recursive: true });
    writeFileSync(join(realmPath, path), text);
  }

  // The realm's index events from here on, once each write is indexed.
  function recordIndexEvents() {
    let events: RealmEventContent[] = [];
    let broadcast = adapter.broadcastRealmEvent.bind(adapter);
    adapter.broadcastRealmEvent = async (event, ...rest) => {
      events.push(event);
      return await broadcast(event, ...rest);
    };
    return async () => {
      await realm.incrementalIndexing();
      return events.filter(
        (event) =>
          event.eventName === 'index' && event.indexType === 'incremental',
      );
    };
  }

  test('reports first, then writes what it reported as one change, then has nothing to do', async function (assert) {
    let indexEvents = recordIndexEvents();
    let converted = [
      'beds/bed.gts',
      'beds/clock.gts',
      'my text.ts',
      'plant.gts',
    ];
    let before = converted.map(onDisk);

    let dryRun = await codemod(garden, '--json');
    assert.strictEqual(dryRun.status, 0, dryRun.stderr);
    assert.deepEqual(filesNamedIn(dryRun.stderr), converted);
    let report: RealmReport = JSON.parse(dryRun.stdout);
    assert.strictEqual(report.realm, garden);
    assert.deepEqual(report.summary.fields, { converted: 2, left: 2 });
    assert.deepEqual(
      report.convertFirst,
      [
        {
          realm: words,
          modules: [{ module: `${words}shout.ts`, functions: ['shout'] }],
        },
      ],
      "another local realm's function is read from its server",
    );
    assert.deepEqual(converted.map(onDisk), before, 'a dry run writes nothing');
    assert.deepEqual(await indexEvents(), []);

    // Without the trailing slash.
    let written = await codemod(garden.slice(0, -1), '--write');
    assert.strictEqual(written.status, 0, written.stderr);
    assert.deepEqual(filesNamedIn(written.stderr), converted);
    let [, backup] = written.stderr.match(/as they were are in (.+)$/m)!;
    assert.deepEqual(
      converted.map((path) => readFileSync(join(backup, path), 'utf8')),
      before,
      'the text it replaced is saved',
    );
    assert.false(dryRun.stderr.includes('as they were'));
    let events = await indexEvents();
    assert.strictEqual(events.length, 1, 'one index event');
    let { invalidations } = events[0] as { invalidations: string[] };
    for (let path of ['beds/bed', 'my%20text', 'plant', 'fern']) {
      assert.true(
        invalidations.some((id) => id.startsWith(`${garden}${path}`)),
        `it names ${path}: ${invalidations.join(', ')}`,
      );
    }

    assert.true((await served('plant.gts')).includes('bxl'));
    assert.false((await served('plant.gts')).includes('computeVia()'));
    assert.true((await served('my%20text.ts')).includes('helper_label'));
    assert.true(
      (await served('beds/clock.gts')).includes('@boxel-codemod'),
      'a field that is left has a comment',
    );
    assert.strictEqual(onDisk('ignored/old.gts'), card('Old'));
    let fern = await fetch(`${garden}fern`, {
      headers: {
        Accept: 'application/vnd.card+json',
        Authorization: tokens[garden],
      },
    });
    assert.strictEqual(
      ((await fern.json()) as any).data.attributes.title,
      'Fern',
      'the formula gives what the JavaScript did',
    );

    let again = await codemod(garden, '--write');
    assert.strictEqual(again.status, 0, again.stderr);
    assert.true(again.stderr.includes(`Nothing to change in ${garden}.`));
    assert.strictEqual((await indexEvents()).length, 1, 'no further event');
  });

  test('leaves a file that changed after it was read, with what needs it, for the next run', async function (assert) {
    let label = `export const label = (s: string) => s ?? 'unnamed';\n`;
    let writes: string[][] = [];
    let isEdited = false;
    let read = new Set<string>();
    let onFetch = (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        writes.push(
          JSON.parse(init.body as string)['atomic:operations'].map(
            ({ href }: { href: string }) => href,
          ),
        );
      } else if (read.has(url) && !isEdited && !url.endsWith('_mtimes')) {
        isEdited = true;
        // As an editor saves it, not through the realm.
        edit('my text.ts', label);
      }
      read.add(url);
    };

    let first = await convert(onFetch);

    assert.deepEqual(first.editedMeanwhile, ['my text.ts']);
    assert.deepEqual(
      writes,
      [[`${garden}beds/bed.gts`, `${garden}beds/clock.gts`]],
      'the rest is written, in one request',
    );
    assert.strictEqual(onDisk('my text.ts'), label, 'the edit is kept');
    assert.true(
      onDisk('plant.gts').includes('computeVia()'),
      'a field that needs a helper in the edited file stays JavaScript',
    );

    let second = await convert();
    assert.deepEqual(second.editedMeanwhile, []);
    assert.deepEqual(second.changed, ['my text.ts', 'plant.gts']);
    assert.true(onDisk('my text.ts').includes(label.trimEnd()));
    assert.false(onDisk('plant.gts').includes('computeVia()'));
  });

  test('leaves out a file that was removed after it was read', async function (assert) {
    let reads = 0;
    let { changed, editedMeanwhile } = await convert((url) => {
      if (url.includes('bed.gts') && ++reads === 2) {
        rmSync(join(realmPath, 'beds/bed.gts'));
      }
    });
    assert.deepEqual(editedMeanwhile, ['beds/bed.gts']);
    assert.true(changed.includes('plant.gts'));
    assert.throws(() => onDisk('beds/bed.gts'), /ENOENT/);
  });

  test('leaves a file that changed after it was checked again', async function (assert) {
    let text = card('Bed', 'return this.name + 1;');
    let listings = 0;
    let { changed, editedMeanwhile } = await convert((url) => {
      if (url.endsWith('_mtimes') && ++listings === 2) {
        edit('beds/bed.gts', text);
        // The times are in seconds, and the test can be quicker than that.
        let later = Date.now() / 1000 + 10;
        utimesSync(join(realmPath, 'beds/bed.gts'), later, later);
      }
    });
    assert.deepEqual(editedMeanwhile, ['beds/bed.gts']);
    assert.strictEqual(onDisk('beds/bed.gts'), text, 'the edit is kept');
    assert.true(changed.includes('plant.gts'));
  });

  test("reads a realm from the directory it is mapped to, by the realm's prefix or its URL", async function (assert) {
    let directory = join(home, 'words');
    mkdirSync(directory);
    // The realm server has `shout.ts`.
    writeFileSync(
      join(directory, 'shout.gts'),
      `export function shout(s: string) { return s + '?'; }\n`,
    );
    for (let address of ['@test/words/', words]) {
      let { report } = await convert(
        (url) => {
          assert.false(url.startsWith(words), `${url} is not requested`);
        },
        {
          realms: [{ address, directory }],
          network: new PrefixRealmNetwork({ '@test/words/': words }),
          write: false,
        },
      );
      assert.deepEqual(
        report.convertFirst,
        [
          {
            realm: '@test/words/',
            modules: [
              { module: '@test/words/shout.gts', functions: ['shout'] },
            ],
          },
        ],
        `mapped as ${address}`,
      );
    }
  });

  test('tells a realm the user cannot read from one whose server fails', async function (assert) {
    for (let refuse of [
      () => new Response('', { status: 403 }),
      () => {
        throw new NoRealmAccess('No realm token available');
      },
    ]) {
      let { report } = await convert(
        (url) => (url.startsWith(words) ? refuse() : undefined),
        { write: false },
      );
      assert.deepEqual(
        report.unreadImports.map(({ specifier, why }) => [specifier, why]),
        [[`${words}shout`, 'unmapped']],
      );
    }

    let shed = onDisk('shed.gts');
    await assert.rejects(
      convert((url) =>
        url.startsWith(words) ? new Response('', { status: 500 }) : undefined,
      ),
      /shout could not be read: HTTP 500/,
    );
    assert.strictEqual(onDisk('shed.gts'), shed, 'nothing is written');
  });

  test('says that files may have been written when the connection drops', async function (assert) {
    await assert.rejects(
      convert((_url, init) => {
        if (init?.method === 'POST') {
          throw new CodemodRefusal('fetch failed');
        }
      }),
      /may have written some of the files.*as they were are in .*fetch failed/,
    );
  });

  test('writes nothing to a realm whose own URL is another one', async function (assert) {
    let posts = 0;
    await assert.rejects(
      convert((url, init) => {
        if (init?.method === 'POST') {
          posts++;
        }
        return url.endsWith('_mtimes')
          ? Response.json({
              data: {
                id: 'https://app.boxel.ai/example-user/garden/',
                attributes: { mtimes: { [`${garden}plant.gts`]: 1 } },
              },
            })
          : undefined;
      }),
      /says its URL is https:\/\/app\.boxel\.ai/,
    );
    assert.strictEqual(posts, 0);
  });

  test('writes nothing when the files keep changing', async function (assert) {
    let edits = 0;
    let bed = onDisk('beds/bed.gts');
    await assert.rejects(
      convert((url) => {
        if (url.includes('my%20text.ts')) {
          edit('my text.ts', `export const label = ${++edits};\n`);
        }
      }),
      /files kept changing/,
    );
    assert.strictEqual(onDisk('beds/bed.gts'), bed);
  });

  test('refuses a realm that is not on this machine, or that the profile is not for', async function (assert) {
    let refusal = async (...args: string[]) => {
      let { status, stdout, stderr } = await codemod(...args);
      assert.strictEqual(status, 1, args.join(' '));
      assert.strictEqual(stdout, '');
      return stderr;
    };
    for (let url of [
      'https://app.boxel.ai/example-user/garden/',
      'https://localhost.example.com/garden/',
      'http://192.168.1.20:4201/garden/',
    ]) {
      let stderr = await refusal(url, '--write');
      assert.true(stderr.includes('is not on this machine'), stderr);
      assert.true(
        stderr.includes('The platform converts deployed realms'),
        stderr,
      );
    }
    assert.true(
      (await refusal(garden, '--allow-dirty')).includes(
        '--allow-dirty is for a directory',
      ),
    );
    assert.true(
      (await refusal(`${garden}beds/`)).includes('could not be read'),
      'a directory in a realm',
    );

    writeProfile('https://app.boxel.ai/');
    let stderr = await refusal(garden, '--write');
    assert.true(stderr.includes('is for https://app.boxel.ai/'), stderr);
    assert.true(stderr.includes('--profile'), stderr);
    assert.false(stderr.includes(tokens[garden]));
  });
});

import '../helpers/setup-realm-server.ts';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  getTestPrerenderer,
  stopTestPrerenderServer,
} from '#realm-server/tests/helpers/index';
import { holdIndexingLane } from '#realm-server/tests/helpers/indexing';
import { userInitiatedPriority } from '@cardstack/runtime-common/queue';
import type { IndexingErrorsDocument } from '../../src/commands/realm/indexing-errors.ts';
import {
  startTestRealmServer,
  stopTestRealmServer,
  createTestHome,
  setupJwtTestProfile,
  getTestDbAdapter,
  TEST_REALM_SERVER_URL,
} from '../helpers/integration.ts';
import { runBoxel } from '../helpers/run-boxel.ts';

// `boxel file write` prints the client request id it sent, and
// `boxel realm indexing-errors --touched-by <id>` reports on that one write.
// The realm indexes for real here (a browser-backed prerenderer), so the
// errors a broken module causes on the cards adopting from it are the realm's
// own.

const ownerUserId = '@cli-test:localhost';
const realmURL = new URL(`${TEST_REALM_SERVER_URL}/test/`);

const person = `
import StringField from '@cardstack/base/string';
import { CardDef, field, contains } from '@cardstack/base/card-api';
export class Person extends CardDef {
  static displayName = 'Person';
  @field firstName = contains(StringField);
}
`;

// Imports a module that isn't there. The module's own row indexes, and the
// unresolvable import surfaces as an error on every card adopting from it.
const brokenPerson = `
import { CardDef } from '@cardstack/base/card-api';
import { Missing } from './does-not-exist';
export class Person extends CardDef {
  static displayName = Missing;
}
`;

let realmHref: string;
let home: string;
let cleanupProfile: () => void;

async function writeFile(path: string, source: string): Promise<string> {
  let res = await runBoxel(['file', 'write', path, '--realm', realmHref], {
    home,
    input: source,
  });
  expect(res.ok, res.stderr).toBe(true);
  let id = /Client request id: ([0-9a-f-]{36})/.exec(res.stdout)?.[1];
  expect(id, res.stdout).toBeTruthy();
  return id!;
}

async function reportJSON(
  id: string,
  waitSeconds: number,
): Promise<IndexingErrorsDocument> {
  let res = await runBoxel(
    [
      'realm',
      'indexing-errors',
      '--realm',
      realmHref,
      '--touched-by',
      id,
      '--wait',
      String(waitSeconds),
      '--json',
    ],
    { home },
  );
  expect(res.ok, res.stderr).toBe(true);
  return res.json<IndexingErrorsDocument>();
}

beforeAll(async () => {
  let { realms } = await startTestRealmServer({
    realms: [
      {
        realmURL,
        fileSystem: {
          'person.gts': person,
          'Person/1.json': JSON.stringify({
            data: {
              type: 'card',
              attributes: { firstName: 'Paper' },
              meta: { adoptsFrom: { module: '../person', name: 'Person' } },
            },
          }),
        },
        permissions: {
          [ownerUserId]: ['read', 'write', 'realm-owner'],
        },
      },
    ],
    prerenderer: await getTestPrerenderer(),
    registerMatrixUser: false,
  });
  realmHref = realms.find((r) => r.url === realmURL.href)!.url;

  let testHome = createTestHome();
  home = testHome.home;
  cleanupProfile = testHome.cleanup;
  await setupJwtTestProfile(testHome.profileManager, {
    user: ownerUserId,
    realmServerUrl: `${realmURL.origin}/`,
  });
}, 600_000);

afterAll(async () => {
  cleanupProfile?.();
  try {
    await stopTestRealmServer();
  } finally {
    // The prerender port is process-wide: stopped after the realm server, so
    // nothing is rendering when it closes, and in `finally`, so the next
    // suite's getTestPrerenderer() finds it free (see search.test.ts).
    await stopTestPrerenderServer();
  }
}, 600_000);

describe('realm indexing-errors --touched-by (integration)', () => {
  it('reports a write whose indexing is held back as pending, then as settled', async () => {
    let release = await holdIndexingLane(getTestDbAdapter()!, realmHref, {
      priority: userInitiatedPriority,
    });
    let id: string;
    try {
      id = await writeFile('note.gts', `export const note = 'held';`);

      let res = await runBoxel(
        [
          'realm',
          'indexing-errors',
          '--realm',
          realmHref,
          '--touched-by',
          id,
          '--wait',
          '0',
        ],
        { home },
      );
      expect(res.ok, res.stderr).toBe(true);
      expect(res.stdout).toContain(`Write ${id} is still indexing.`);
    } finally {
      await release();
    }

    let document = await reportJSON(id, 50);
    expect(document.meta?.write?.touchedBy).toBe(id);
    expect(document.meta?.write?.outcome).toBe('clean');
    expect(document.data).toEqual([]);
  }, 120_000);

  it('reports the errors a broken module causes on the cards adopting from it', async () => {
    let id = await writeFile('person.gts', brokenPerson);

    let document = await reportJSON(id, 50);
    expect(document.meta?.write?.outcome).toBe('errors');
    // The module's unresolvable import surfaces on the card that loads it.
    let urls = document.data.map((finding) => finding.attributes.url);
    expect(urls).toContain(`${realmHref}Person/1.json`);
    expect(document.meta?.write?.indexedURLs).toEqual(
      expect.arrayContaining([
        `${realmHref}person.gts`,
        `${realmHref}Person/1.json`,
      ]),
    );

    let res = await runBoxel(
      ['realm', 'indexing-errors', '--realm', realmHref, '--touched-by', id],
      { home },
    );
    expect(res.ok, res.stderr).toBe(true);
    expect(res.stdout).toContain(`indexing finding`);
    expect(res.stdout).toContain(`for write ${id}:`);
    expect(res.stdout).toContain(`${realmHref}Person/1.json`);
  }, 120_000);
});

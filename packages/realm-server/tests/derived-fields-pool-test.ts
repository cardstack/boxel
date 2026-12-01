import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import {
  open,
  setupStack,
  thing,
  type Stack,
} from './helpers/derived-fields-stack.ts';

// Many writers at once against a small connection pool. Each write holds one
// pooled connection for its file locks, so a write that then waits on
// anything the pool cannot see it waiting on leaves the pool held by waiters
// for good, and every realm on the server with it.

const POOL = 4;
const WRITERS = 12;
const ROUNDS = 3;
const ROUND_MS = 30_000;

function smallPool(hooks: NestedHooks) {
  let before: Record<string, string | undefined> = {};
  hooks.before(function () {
    before = {
      PG_POOL_MAX: process.env.PG_POOL_MAX,
      PG_POOL_OVERFLOW: process.env.PG_POOL_OVERFLOW,
    };
    process.env.PG_POOL_MAX = String(POOL);
    delete process.env.PG_POOL_OVERFLOW;
  });
  hooks.after(function () {
    for (let [name, value] of Object.entries(before)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
}

async function createTogether(stack: Stack, round: number): Promise<number[]> {
  let timer: ReturnType<typeof setTimeout>;
  let timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `round ${round}: ${WRITERS} simultaneous creates did not all answer in ${ROUND_MS} ms; pool ${JSON.stringify(stack.dbAdapter.connectionStats)}`,
          ),
        ),
      ROUND_MS,
    );
  });
  let creates = Promise.all(
    Array.from({ length: WRITERS }, async (_, n) => {
      let response = await stack.realm.handle(
        new Request(stack.realmURL, {
          method: 'POST',
          headers: {
            Accept: SupportedMimeType.CardJson,
            'Content-Type': SupportedMimeType.CardJson,
            [SKIP_INDEX_WAIT_HEADER]: 'true',
          },
          body: JSON.stringify(thing(1000 + round * 100 + n)),
        }),
      );
      await response?.text();
      return response?.status ?? 0;
    }),
  );
  try {
    return await Promise.race([creates, timedOut]);
  } finally {
    clearTimeout(timer!);
  }
}

module(basename(import.meta.filename), function () {
  for (let derivedFields of [false, true]) {
    module(
      `with derived fields ${derivedFields ? 'on' : 'off'}`,
      function (hooks) {
        smallPool(hooks);
        let stack = setupStack(
          hooks,
          `http://127.0.0.1:4461/pool-${derivedFields ? 'on' : 'off'}/`,
          derivedFields,
        );

        test(`${WRITERS} simultaneous creates against a pool of ${POOL} all answer, round after round`, async function (assert) {
          assert.strictEqual(
            stack.dbAdapter.connectionStats.limit,
            POOL,
            'the pool is small',
          );
          for (let round = 0; round < ROUNDS; round++) {
            let statuses = await createTogether(stack, round);
            assert.deepEqual(
              statuses,
              statuses.map(() => 201),
              `round ${round}: every create is answered 201`,
            );
          }
          await open(stack);
        });
      },
    );
  }
});

import type { SharedTests } from '../helpers/index.ts';
import { exceedsCeiling } from '../oauth-route-admission.ts';

// Every ceiling an OAuth caller can have, against every level a call can ask
// for. The ceiling is one level, `read` or `write`, or nothing when the
// scopes allow neither; nothing allows administering a realm.
const CEILINGS = ['read', 'write', undefined] as const;
const LEVELS = ['read', 'write', 'administer'] as const;

const tests = Object.freeze({
  'a level at or under the ceiling is not over it': async (assert) => {
    assert.false(exceedsCeiling('read', 'read'), 'read under a read ceiling');
    assert.false(exceedsCeiling('write', 'read'), 'read under a write ceiling');
    assert.false(
      exceedsCeiling('write', 'write'),
      'write under a write ceiling',
    );
  },

  'a write is over a read ceiling': async (assert) => {
    assert.true(exceedsCeiling('read', 'write'));
  },

  'administering is over every ceiling': async (assert) => {
    for (let ceiling of CEILINGS) {
      assert.true(
        exceedsCeiling(ceiling, 'administer'),
        `administer over a ${ceiling ?? 'missing'} ceiling`,
      );
    }
  },

  'a caller whose scopes allow nothing is over every ceiling': async (
    assert,
  ) => {
    for (let level of LEVELS) {
      assert.true(exceedsCeiling(undefined, level), `${level} with no ceiling`);
    }
  },

  'the nine pairs together': async (assert) => {
    let over = new Set<string>();
    for (let ceiling of CEILINGS) {
      for (let level of LEVELS) {
        if (exceedsCeiling(ceiling, level)) {
          over.add(`${ceiling ?? 'none'}/${level}`);
        }
      }
    }
    assert.deepEqual(
      [...over].sort(),
      [
        'none/administer',
        'none/read',
        'none/write',
        'read/administer',
        'read/write',
        'write/administer',
      ],
      'exactly these pairs are over the ceiling',
    );
  },
} as SharedTests<Record<string, never>>);

export default tests;

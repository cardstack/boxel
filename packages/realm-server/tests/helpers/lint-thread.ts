import type { TaskArgs } from '@cardstack/runtime-common/tasks';
import {
  lintSource,
  LINT_THREAD_START_TIMEOUT_MS,
} from '@cardstack/runtime-common/tasks/lint';

// Starts the process's shared lint thread before a module's tests lint.
// The first lint in a process loads every engine first, which on a busy CI
// runner can take longer than a test's 60 s timeout but stays within the
// start limit lint-source itself allows. Starting it here, under that limit,
// leaves each test to measure only its own lints, whichever module in the
// process lints first.
export function warmLintThread(hooks: NestedHooks): void {
  hooks.before(async function (assert) {
    assert.timeout(LINT_THREAD_START_TIMEOUT_MS + 30_000);
    await lintSource({
      reportStatus() {},
      log: { debug() {}, info() {}, warn() {} },
    } as unknown as TaskArgs)({ source: '', filename: 'start.gts' });
  });
}

import QUnit from 'qunit';
const { module, test } = QUnit;
import { execFile } from 'child_process';
import { basename, join } from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// Sentry starts only when REALM_SENTRY_DSN is set, as it is in staging and
// production. Its import hook then applies to every module a process imports
// after startup, for the life of the process, so this runs in one of its own.
module(basename(import.meta.filename), function () {
  test('a worker with Sentry on can load the shadow row comparison after startup', async function (assert) {
    let { stdout } = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `await import('./instrument.ts');
         let Sentry = await import('@sentry/node');
         let { checkRows } = await import('@cardstack/runtime-common/shadow-index/check-rows');
         console.log('RESULT ' + JSON.stringify({
           sentry: Boolean(Sentry.getClient()),
           checkRows: typeof checkRows,
         }));
         process.exit(0);`,
      ],
      {
        cwd: join(import.meta.dirname, '..'),
        env: {
          ...process.env,
          REALM_SENTRY_DSN: 'https://public@sentry.example.invalid/1',
        },
      },
    );
    let result = stdout.split('\n').find((line) => line.startsWith('RESULT '));
    assert.deepEqual(JSON.parse(result?.slice('RESULT '.length) ?? 'null'), {
      sentry: true,
      checkRows: 'function',
    });
  });
});

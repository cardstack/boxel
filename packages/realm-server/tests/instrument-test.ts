import QUnit from 'qunit';
const { module, test } = QUnit;
import { execFile } from 'child_process';
import { basename, join } from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// Sentry starts only when REALM_SENTRY_DSN is set, as it is in staging and
// production, and then applies to the whole process for as long as it runs. So
// each test runs its code in a process of its own, with `instrument.ts` loaded
// first, as every server process loads it.
async function runWithSentry(code: string): Promise<unknown> {
  let { stdout } = await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `await import('./instrument.ts');
       let Sentry = await import('@sentry/node');
       let report = (result) => console.log('RESULT ' + JSON.stringify(result));
       ${code}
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
  return JSON.parse(result?.slice('RESULT '.length) ?? 'null');
}

module(basename(import.meta.filename), function () {
  test('a worker with Sentry on can load the shadow row comparison after startup', async function (assert) {
    let result = await runWithSentry(
      `let { checkRows } = await import('@cardstack/runtime-common/shadow-index/check-rows');
       report({ sentry: Boolean(Sentry.getClient()), checkRows: typeof checkRows });`,
    );
    assert.deepEqual(result, { sentry: true, checkRows: 'function' });
  });

  test('loading the postgres package keeps the Sentry options set at startup', async function (assert) {
    let result = await runWithSentry(
      `await import('@cardstack/postgres');
       let sent = new Promise((resolve) =>
         Sentry.getClient().on('beforeSendEvent', resolve),
       );
       Sentry.withScope((scope) => {
         scope.addEventProcessor((event) => ({
           ...event,
           request: {
             method: 'POST',
             url: 'https://realm.example/_example',
             headers: { accept: 'text/plain', 'x-example-signature': 'abc' },
           },
         }));
         Sentry.captureException(new Error('example'));
       });
       report((await sent).request.headers);`,
    );
    assert.deepEqual(result, { accept: 'text/plain' });
  });
});

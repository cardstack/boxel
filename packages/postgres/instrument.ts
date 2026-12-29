import './setup-logger.ts'; // This should be first
import * as Sentry from '@sentry/node';
import { setErrorReporter } from '@cardstack/runtime-common/realm';

// A second `init` replaces the client, and with it the options of a process that
// has already set Sentry up, such as the realm server's.
if (process.env.REALM_SENTRY_DSN && !Sentry.getClient()) {
  Sentry.init({
    dsn: process.env.REALM_SENTRY_DSN,
    environment: process.env.REALM_SENTRY_ENVIRONMENT || 'development',
    maxValueLength: 8192, // this prevents error messages reported in sentry from being truncated
    // See the same option in the realm server's `instrument.ts`.
    registerEsmLoaderHooks: { onlyIncludeInstrumentedModules: true },
  });

  setErrorReporter(Sentry.captureException);
}

import './setup-logger.ts'; // This should be first
import * as Sentry from '@sentry/node';
import { setErrorReporter } from '@cardstack/runtime-common/realm';

if (process.env.REALM_SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.REALM_SENTRY_DSN,
    environment: process.env.REALM_SENTRY_ENVIRONMENT || 'development',
    maxValueLength: 8192, // this prevents error messages reported in sentry from being truncated
    // See the same option in the realm server's `instrument.ts`. Only the first
    // `init` in a process registers the hook, and a process that loads only this
    // package gets it from here.
    registerEsmLoaderHooks: { onlyIncludeInstrumentedModules: true },
  });

  setErrorReporter(Sentry.captureException);
}

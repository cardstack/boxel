import './setup-logger.ts'; // This should be first
import * as Sentry from '@sentry/node';
import { setErrorReporter } from '@cardstack/runtime-common/realm';

// A process that started Sentry before loading this package keeps its client: a
// second `init` replaces the client, and with it the `beforeSend` that keeps
// credentials out of events (`packages/realm-server/instrument.ts`).
if (process.env.REALM_SENTRY_DSN && !Sentry.getClient()) {
  Sentry.init({
    dsn: process.env.REALM_SENTRY_DSN,
    environment: process.env.REALM_SENTRY_ENVIRONMENT || 'development',
    maxValueLength: 8192, // this prevents error messages reported in sentry from being truncated
  });

  setErrorReporter(Sentry.captureException);
}

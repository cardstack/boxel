import './setup-localhost-resolver.ts';
import './lib/unbuffer-stdio.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  makeLogDefinitions,
  reapplyLogLevels,
} from '@cardstack/runtime-common';
import { useCallContextStorage } from '@cardstack/runtime-common/realm-procedures/call-telemetry';
// Where a procedure call's id and its gate decisions are held while it runs,
// so the lines it writes, however deep in its work, can be joined.
useCallContextStorage(new AsyncLocalStorage());
(globalThis as any)._logDefinitions = makeLogDefinitions(
  process.env.LOG_LEVELS || '*=info',
);
// Importing the barrel above eagerly evaluates module-scope `logger()`
// calls (e.g. in definition-lookup.ts) before `_logDefinitions` is set,
// leaving those loggers at loglevel's default. Re-apply the configured
// levels now that the definitions are installed so category overrides
// (e.g. `definition-cache-key=debug`) actually take effect.
reapplyLogLevels();

// Entry point of a module compile thread (`module-compile-pool.ts`). It
// compiles one `{ source, debugFilename, identity }` at a time.
import { transpileModule } from '@cardstack/runtime-common/transpile';

import { serveJobs } from './thread-pool-thread.ts';

export interface ModuleCompileRequest {
  source: string;
  debugFilename: string;
  identity?: { moduleIdentifier: string };
}

serveJobs<ModuleCompileRequest>(({ source, debugFilename, identity }) =>
  transpileModule(source, debugFilename, identity),
);

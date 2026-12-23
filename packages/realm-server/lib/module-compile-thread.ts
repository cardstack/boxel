// Entry point of a module compile thread (`module-compile-pool.ts`). The pool
// sends one `{ id, source, debugFilename, identity }` at a time and gets back
// `{ id, result }`, or `{ id, error }` when the compile threw.
import { parentPort } from 'node:worker_threads';

import {
  transpileModule,
  type CompiledModule,
} from '@cardstack/runtime-common/transpile';

export interface ModuleCompileRequest {
  id: number;
  source: string;
  debugFilename: string;
  identity?: { moduleIdentifier: string };
}

export type ModuleCompileResponse =
  | { id: number; result: CompiledModule }
  | { id: number; error: { message: string; stack?: string } };

parentPort!.on(
  'message',
  async ({ id, source, debugFilename, identity }: ModuleCompileRequest) => {
    let response: ModuleCompileResponse;
    try {
      response = {
        id,
        result: await transpileModule(source, debugFilename, identity),
      };
    } catch (e: any) {
      response = {
        id,
        error: { message: e?.message ?? String(e), stack: e?.stack },
      };
    }
    parentPort!.postMessage(response);
  },
);

// The data key procedures: where the rotation of the data key that seals
// stored secrets stands, and starting a re-seal pass. The work of
// `GET /_data-keys` and `POST /_data-keys/reseal`, which only an operator with
// an operator token for `data-keys` calls. They report key ids and row
// counts, never a value.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import {
  dataKeyStatus,
  ResealPass,
  secretsKeyring,
  type ResealOptions,
} from '../../lib/secrets-at-rest/index.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import type { OperatorAnswer } from './system-keys.ts';

type Reads = Pick<RealmServerDeps, 'dbAdapter'>;

// The re-seal pass runs in the background on this process, one at a time.
let resealPass = new ResealPass();
let resealOptions: Omit<ResealOptions, 'signal'> = {};

// Test affordances: tune or hold the pass, and stop it between tests.
export function configureResealPass(
  options: Omit<ResealOptions, 'signal'>,
): void {
  resealOptions = options;
}

export async function resetResealPass(): Promise<void> {
  await resealPass.stop();
  resealPass = new ResealPass();
  resealOptions = {};
}

export function currentResealPass(): ResealPass {
  return resealPass;
}

// Both calls are about the server, and only an operator with a `data-keys`
// token makes them.
function descriptor(
  name: string,
  level: 'read' | 'write',
): ServerDescriptor<'service'> {
  return {
    name,
    level,
    target: 'server',
    posture: {
      callers: 'service',
      service: { name: 'operator', scope: 'data-keys' },
    },
  };
}

export const readDataKeyStatusDescriptor = descriptor(
  'readDataKeyStatus',
  'read',
);

// Where the rotation stands: the data keys this process loaded, the rows each
// one sealed, which keys can be retired, and this process's re-seal pass.
export const readDataKeyStatus: ServerProcedure<
  Record<string, never>,
  OperatorAnswer,
  'service',
  Reads
> = defineProcedure(readDataKeyStatusDescriptor, async (_input, _c, host) => {
  let status = await dataKeyStatus(host.dbAdapter, secretsKeyring());
  return { status: 200, body: { ...status, pass: resealPass.state } };
});

export const startResealDescriptor = descriptor('startReseal', 'write');

export interface StartResealInput {
  // The data key the caller expects to be current (`?currentKeyId=`).
  currentKeyId: string | null;
}

// Starts a re-seal pass in the background on this process, unless one is
// running, and answers straight away. The caller names the data key it expects
// to be current. A process whose current key differs, such as one still on
// the previous revision mid-deploy, answers 409 rather than re-sealing rows
// under the key the rotation is moving away from.
export const startReseal: ServerProcedure<
  StartResealInput,
  OperatorAnswer,
  'service',
  Reads
> = defineProcedure(
  startResealDescriptor,
  async ({ currentKeyId: expected }, _c, host) => {
    let keyring = secretsKeyring();
    if (!expected) {
      return {
        status: 400,
        body: {
          errors: [
            'name the data key expected to be current as ?currentKeyId=',
          ],
        },
      };
    }
    if (expected !== keyring.currentKeyId) {
      return {
        status: 409,
        body: {
          errors: [
            `this server's current data key is ${keyring.currentKeyId}, not ${expected}`,
          ],
          currentKeyId: keyring.currentKeyId,
        },
      };
    }
    let started = resealPass.start(host.dbAdapter, keyring, resealOptions);
    return { status: 202, body: { started, pass: resealPass.state } };
  },
);

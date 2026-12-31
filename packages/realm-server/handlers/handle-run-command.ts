// `POST /_run-command`: the codec `serve` runs `runCommand`
// (`realm-procedures/procedures/run-command.ts`) with. This is the public
// endpoint for executing host commands.
//
// Request body (JSON:API):
// ```json
// {
//   "data": {
//     "type": "run-command",
//     "attributes": {
//       "realmURL": "https://realm.example/user/workspace/",
//       "command": "@cardstack/boxel-host/commands/get-card-type-schema/default",
//       "commandInput": { ... },
//       "realms": ["https://realm.example/user/other-workspace/"]
//     }
//   }
// }
// ```
//
// Answers `201` with the command's result, a `run-command-result` document.

import type { RunCommandResponse } from '@cardstack/runtime-common';
import { parseNamedRealms } from '@cardstack/runtime-common/run-command-request';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import {
  callerTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type { RunCommandInput } from '../realm-procedures/procedures/run-command.ts';

export const runCommandCodec: ServeCodec<
  RunCommandInput,
  RunCommandResponse,
  UserRequester
> = {
  target: callerTarget,
  async input(ctxt) {
    let invalid = (message: string) =>
      targetRefusal(ctxt, { code: 'invalid-input' }, message);
    let body: any;
    try {
      body = await (await fetchRequestFromContext(ctxt)).json();
    } catch {
      return invalid('Invalid JSON body');
    }
    let attrs = body?.data?.attributes;
    if (!attrs) {
      return invalid('Missing data.attributes in request body');
    }
    let { realmURL, command, commandInput } = attrs;
    if (!realmURL || typeof realmURL !== 'string') {
      return invalid('realmURL is required');
    }
    if (!command || typeof command !== 'string') {
      return invalid('command is required');
    }
    let parsedRealms = parseNamedRealms(attrs.realms);
    if (!parsedRealms.ok) {
      return invalid(parsedRealms.error);
    }
    return {
      realmURL,
      command,
      commandInput: commandInput ?? null,
      realms: parsedRealms.realms,
    };
  },
  async encode(ctxt, result) {
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: {
            type: 'run-command-result',
            attributes: result,
          },
        }),
        {
          status: 201,
          headers: { 'Content-Type': 'application/vnd.api+json' },
        },
      ),
    );
  },
};

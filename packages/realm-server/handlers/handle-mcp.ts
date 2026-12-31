// Boxel's MCP server at `/mcp` (`@cardstack/mcp-server`), mounted behind its
// OAuth resource's controller (`lib/oauth-provider/resource.ts`), so only a
// request with a valid token for `/mcp` gets here. Its caller is
// `ctxt.state.oauthCaller`; the token itself never gets here (ADR 021 §1.5).
// The MCP server reads only the caller's scopes, and hands the caller back to
// its telemetry, which names it on the log line. The caller also carries the
// requester the OAuth caller is (`realm-procedures/requester.ts`), built from
// the verified caller alone: its ceiling from `/mcp`'s scopes, its issue time
// from its grant. Nothing here reads a header, so a request can't ask to act
// as another user, and nothing mints or reads a session, so the requester
// never carries `secureSession` (ADR 005 §1.2, ADR 021 §1.6).
//
// Each tool names the scope it needs where it is defined, and a request that
// calls a tool whose scope the caller doesn't hold is answered `403
// insufficient_scope`, as the controller answers a route outside a token's
// scopes, and logged as the same refusal (ADR 021 §1.3).
//
// Each tool call is logged on the `boxel:mcp` channel (`lib/mcp-telemetry.ts`),
// a refused one included, with the call id the lines of the procedures it
// runs share (`withCallId`).
//
// It is stateless, with plain JSON responses: no session, and no event
// stream. A body over `MCP_MAX_BODY_BYTES` is answered `413` unread, and the
// MCP server answers a JSON-RPC batch `400`.

import { randomUUID } from 'node:crypto';
import type Koa from 'koa';
import { withCallId } from '@cardstack/runtime-common/realm-procedures/call-telemetry';
import {
  includedScopes,
  stepUpScopes,
  type OAuthCaller,
} from '@cardstack/runtime-common/oauth-route-admission';
import { createMcpHandler } from '@cardstack/mcp-server/src/handler';
import type { RealmAccess } from '@cardstack/mcp-server/src/realm-access';
import type {
  Docs,
  Downloads,
  Limits,
  McpHandlerOptions,
  McpResource,
  McpTool,
} from '@cardstack/mcp-server/src/types';
import {
  fetchRequestFromContext,
  setRequestText,
} from '../middleware/index.ts';
import { clientIdForLogs } from '../lib/oauth-provider/client-metadata-document.ts';
import {
  logCallerRefused,
  refusedRoute,
} from '../lib/oauth-provider/events.ts';
import {
  mcpInputHasher,
  mcpTelemetry,
  type RealmServerMcpCaller,
} from '../lib/mcp-telemetry.ts';
import type { OAuthResource } from '../lib/oauth-provider/registry.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import { bearerChallenge } from '../lib/oauth-provider/resource.ts';

export { MCP_SERVER_NAME } from '@cardstack/mcp-server/src/handler';

// The largest body `/mcp` reads. Any account can get a token, so a body is
// refused as soon as its declared length or the bytes received pass this,
// and is never held whole. It leaves room for a tool call that writes a file.
export const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;

class BodyTooLarge extends Error {}

// `POST /mcp`, for the `/mcp` resource of the provider at `issuer`. The
// tools reach Boxel through `realmAccess`, the server's own in-process one
// (`lib/mcp-realm-access.ts`).
export function mcpHandler({
  issuer,
  resource,
  tools,
  resources,
  limits,
  takeCall,
  realmAccess,
  downloads,
  docs,
  realmSecretSeed,
}: {
  issuer: string;
  resource: OAuthResource;
  tools: readonly McpTool[];
  // The resources it serves. Empty, it declares no `resources` capability,
  // as when the probe is off (`lib/mcp-probe.ts`).
  resources: readonly McpResource<RealmServerMcpCaller>[];
  // The size, time and rate limits each tool call is held to. The handler
  // applies the size and time limits, and takes each call's token from its
  // connection's `call` bucket through `takeCall`; `realmAccess` takes the
  // prerender pool's buckets.
  limits: Limits;
  takeCall: McpHandlerOptions<RealmServerMcpCaller>['takeCall'];
  realmAccess: RealmAccess<RealmServerMcpCaller>;
  // How a tool fetches a file the model names by URL (`lib/mcp-downloads.ts`).
  downloads?: Downloads;
  // What `boxel_docs` serves (`lib/mcp-docs.ts`).
  docs: Docs;
  // Keys the hash a write's input is logged as (`mcpInputHasher`).
  realmSecretSeed: string;
}): (ctxt: Koa.Context) => Promise<void> {
  let handle = createMcpHandler<RealmServerMcpCaller>({
    realmAccess,
    ...(downloads ? { downloads } : {}),
    outcomes: {},
    limits,
    takeCall,
    telemetry: mcpTelemetry,
    hashInput: mcpInputHasher(realmSecretSeed),
    docs,
    tools,
    ...(resources.length > 0 ? { resources } : {}),
    // A `boxel:write` connection reads too, as its ceiling does.
    scopeIncludes: includedScopes(resource.scopes),
  });
  return async (ctxt) => {
    // The controller, mounted ahead of this handler, sets it.
    let caller = ctxt.state.oauthCaller as OAuthCaller | undefined;
    if (!caller) {
      throw new Error('/mcp was reached without its OAuth controller');
    }
    try {
      setRequestText(ctxt, await readBody(ctxt));
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        return jsonRPCError(
          ctxt,
          413,
          `The request body is larger than ${MCP_MAX_BODY_BYTES} bytes.`,
        );
      }
      throw error;
    }
    // The request holds one tool call, whose lines share this id: its
    // `boxel:mcp` line, and the lines of the procedures it runs and of the
    // gate decisions they make. A write's `boxel:mcp` line also names its
    // writeId.
    let callId = randomUUID();
    let request = await fetchRequestFromContext(ctxt);
    let result = await withCallId(callId, () =>
      handle(request, {
        scopes: caller.scopes,
        oauthCaller: caller,
        requester: requesterFromOAuthCaller(caller, resource),
        callId,
      }),
    );
    if (!(result instanceof Response)) {
      logCallerRefused(
        caller,
        clientIdForLogs(caller.clientId),
        'insufficient-scope',
        resource.id,
        refusedRoute({ on: 'mcp', tool: result.tool }),
        `token refused: insufficient scope for tool ${result.tool}, resource ${resource.id}, client ${caller.clientId}`,
      );
      ctxt.status = 403;
      // The challenge names the scopes the caller holds as well as the
      // tool's (ADR 021 §1.3).
      ctxt.set(
        'WWW-Authenticate',
        bearerChallenge(issuer, resource, {
          error: 'insufficient_scope',
          scope: stepUpScopes(caller.scopes, [result.scope]),
        }),
      );
      ctxt.body = { error: 'insufficient_scope' };
      return;
    }
    // The body is set before the status, and an empty one as `null`: Koa
    // would otherwise write its status message as the body of a response
    // that has none, such as the `202` that answers notifications.
    let body = await result.text();
    ctxt.body = body || null;
    ctxt.status = result.status;
    // Koa sets the length from the body it writes.
    result.headers.forEach((value, name) => {
      if (name !== 'content-length') {
        ctxt.set(name, value);
      }
    });
  };
}

// `GET` and `DELETE /mcp`. A stateless server opens no event stream and has no
// session to end, so both answer `405` (MCP's Streamable HTTP transport allows
// this). Neither serves anything, so neither looks at a token.
export async function handleMCPMethodNotAllowed(
  ctxt: Koa.Context,
): Promise<void> {
  ctxt.set('Allow', 'POST');
  jsonRPCError(ctxt, 405, 'Method not allowed.');
}

async function readBody(ctxt: Koa.Context): Promise<string> {
  let declared = Number(ctxt.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MCP_MAX_BODY_BYTES) {
    throw new BodyTooLarge();
  }
  let chunks: Buffer[] = [];
  let received = 0;
  for await (let chunk of ctxt.req) {
    let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += buffer.length;
    if (received > MCP_MAX_BODY_BYTES) {
      throw new BodyTooLarge();
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// An error answered over HTTP before any JSON-RPC request is read, shaped as
// the MCP SDK's transport shapes its own.
function jsonRPCError(ctxt: Koa.Context, status: number, message: string) {
  ctxt.status = status;
  ctxt.body = { jsonrpc: '2.0', error: { code: -32000, message }, id: null };
}

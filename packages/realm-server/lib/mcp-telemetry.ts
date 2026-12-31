// The `boxel:mcp` channel: one JSON line for each tool call at `/mcp`, one for
// each resource read, one for each call a rate bucket refused or that took
// from a prerender bucket, and, where the probe is on, one for each probe
// record (`lib/mcp-probe.ts`). The
// MCP server records the call (`McpToolCallRecord`) through
// its `telemetry` collaborator; this adds who called, as the OAuth provider's
// events name a caller: the client as `clientIdForLogs` names it, and the
// user and grant only by pseudonym.
//
// A line holds no token, no card or file content, and no tool argument but
// a request key's hash and a write's input hash (`mcpInputHasher`): the
// record holds none, and the caller is named only as above (ADR 054).

import { createHmac } from 'node:crypto';
import * as Sentry from '@sentry/node';
import { logger } from '@cardstack/runtime-common';
import type { OAuthCaller } from '@cardstack/runtime-common/oauth-route-admission';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { RateBucket } from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  McpCaller,
  McpResourceReadRecord,
  McpToolCallRecord,
  Telemetry,
} from '@cardstack/mcp-server/src/types';
import type { ProbeResults } from '@cardstack/mcp-server/src/tools/probe';
import { clientIdForLogs } from './oauth-provider/client-metadata-document.ts';
import { pseudonym, type Pseudonym } from './oauth-provider/events.ts';

export const MCP_CHANNEL = 'boxel:mcp';

const log = logger(MCP_CHANNEL);

// The caller the realm server hands the MCP server: the scopes it reads, the
// verified OAuth caller this telemetry names, the requester that caller is,
// and the id the request's tool call shares with the lines of the procedures
// it runs (`withCallId`).
export interface RealmServerMcpCaller extends McpCaller {
  oauthCaller: OAuthCaller;
  requester: Requester;
  callId: string;
}

export interface McpToolCallEvent extends McpToolCallRecord {
  event: 'tool-call';
  // The id the call's procedure lines and the gate's records share, writes
  // included; a write's `writeId` is a field of its own.
  callId: string;
  client: string;
  user: Pseudonym;
  grant: Pseudonym;
}

export const mcpTelemetry: Telemetry<RealmServerMcpCaller> = {
  toolCall(record, { oauthCaller, callId }) {
    let event: McpToolCallEvent = {
      event: 'tool-call',
      ...record,
      callId,
      client: clientIdForLogs(oauthCaller.clientId),
      user: pseudonym(oauthCaller.userId),
      grant: pseudonym(oauthCaller.grantId),
    };
    // A tool that failed stands out from the calls that worked.
    log[record.outcome === 'error' ? 'warn' : 'info'](
      JSON.stringify({
        channel: MCP_CHANNEL,
        ...event,
        message: message(event),
      }),
    );
  },
  // What a tool threw goes to Sentry, tagged with the tool, and never onto
  // the channel's line, since its message may hold content (ADR 054 §1.2).
  // The call's own line marks it `error`.
  toolThrew(tool, error) {
    Sentry.captureException(error, { tags: { mcpTool: tool } });
  },
  resourceRead(record, { oauthCaller }) {
    let event: McpResourceReadEvent = {
      event: 'resource-read',
      ...record,
      client: clientIdForLogs(oauthCaller.clientId),
      user: pseudonym(oauthCaller.userId),
      grant: pseudonym(oauthCaller.grantId),
    };
    log[record.outcome === 'error' ? 'warn' : 'info'](
      JSON.stringify({
        channel: MCP_CHANNEL,
        ...event,
        message: `resource read: ${record.uri ?? 'an unknown resource'} ${record.outcome}, client ${event.client}, ${record.latencyMs}ms`,
      }),
    );
  },
};

export interface McpResourceReadEvent extends McpResourceReadRecord {
  event: 'resource-read';
  client: string;
  user: Pseudonym;
  grant: Pseudonym;
}

// One `boxel_probe_record` call's results (`lib/mcp-probe.ts`). Each is a
// value from the probe's fixed vocabulary, which the tool checked, so the
// line holds nothing a card or the page chose freely.
export interface McpProbeRecordEvent {
  event: 'probe-record';
  results: ProbeResults;
  // The app behind the connection, as the connections page names it: a
  // domain, or a stand-in such as "an app on this computer".
  app: string;
  client: string;
  user: Pseudonym;
  grant: Pseudonym;
}

export function logProbeRecord(
  results: ProbeResults,
  { oauthCaller }: RealmServerMcpCaller,
  app: string,
): void {
  let event: McpProbeRecordEvent = {
    event: 'probe-record',
    results,
    app,
    client: clientIdForLogs(oauthCaller.clientId),
    user: pseudonym(oauthCaller.userId),
    grant: pseudonym(oauthCaller.grantId),
  };
  log.info(
    JSON.stringify({
      channel: MCP_CHANNEL,
      ...event,
      message: `probe record: ${results.phase ?? 'no phase'}, app ${app}, client ${event.client}`,
    }),
  );
}

// The plain sentence a person reads, e.g. `tool call: boxel_read_card ok,
// client boxel-cli, 12ms`, and for a write that was checked, `, check
// pending after 5001ms (budget ran out)`.
function message(event: McpToolCallEvent): string {
  let outcome = event.refusal
    ? `${event.outcome} (${event.refusal})`
    : event.outcome;
  let check =
    event.write?.checks !== undefined
      ? `, check ${event.write.checks} after ${event.write.indexWaitMs}ms${event.write.budgetRanOut ? ' (budget ran out)' : ''}`
      : '';
  return `tool call: ${event.tool ?? 'an unknown tool'} ${outcome}, client ${event.client}, ${event.latencyMs}ms${check}`;
}

// The hash of a write's input (`McpHandlerOptions.hashInput`): an HMAC keyed
// from the realm server's secret seed, over the grant, the tool and the
// input, as 16 hex characters. Every replica computes the same one, so an
// input sent twice on one connection has one hash on the channel whichever
// replica answered each call; only the server can compute it, so a reader
// of the logs can't test a guess at the content against it; and the same
// input from two connections hashes apart, so the channel doesn't show that
// two users wrote the same thing (ADR 054 §1.2).
export function mcpInputHasher(
  realmSecretSeed: string,
): (caller: RealmServerMcpCaller, tool: string, input: string) => string {
  let key = createHmac('sha256', realmSecretSeed)
    .update('boxel:mcp input hash')
    .digest();
  return ({ oauthCaller }, tool, input) =>
    createHmac('sha256', key)
      .update(JSON.stringify([oauthCaller.grantId, tool, input]))
      .digest('hex')
      .slice(0, 16);
}

// A call through `/mcp` its connection's rate bucket refused, or whose
// bucket couldn't be read, naming the bucket, so a bucket set too tight, or a
// connection calling too fast, shows on the channel.
export interface McpRateLimitEvent {
  event: 'rate-limited';
  bucket: RateBucket;
  client: string;
  user: Pseudonym;
  grant: Pseudonym;
  retryAfterSeconds?: number;
  unavailable?: true;
}

export function logRateLimitRefusal(
  { oauthCaller }: RealmServerMcpCaller,
  bucket: RateBucket,
  outcome: { retryAfterSeconds: number } | { unavailable: true },
): void {
  let event: McpRateLimitEvent = {
    event: 'rate-limited',
    bucket,
    client: clientIdForLogs(oauthCaller.clientId),
    user: pseudonym(oauthCaller.userId),
    grant: pseudonym(oauthCaller.grantId),
    ...outcome,
  };
  let message =
    'unavailable' in outcome
      ? `rate limit: ${bucket} could not be counted, client ${event.client}`
      : `rate limit: ${bucket} refused, client ${event.client}, retry after ${outcome.retryAfterSeconds}s`;
  log.warn(JSON.stringify({ channel: MCP_CHANNEL, ...event, message }));
}

// A call through `/mcp` that took from a bucket for the prerender pool,
// so the pool's use by `/mcp` can be counted by bucket.
export interface McpPrerenderPoolUseEvent {
  event: 'prerender-pool-use';
  bucket: RateBucket;
  client: string;
  user: Pseudonym;
  grant: Pseudonym;
}

export function logPrerenderPoolUse(
  { oauthCaller }: RealmServerMcpCaller,
  bucket: RateBucket,
): void {
  let event: McpPrerenderPoolUseEvent = {
    event: 'prerender-pool-use',
    bucket,
    client: clientIdForLogs(oauthCaller.clientId),
    user: pseudonym(oauthCaller.userId),
    grant: pseudonym(oauthCaller.grantId),
  };
  log.info(
    JSON.stringify({
      channel: MCP_CHANNEL,
      ...event,
      message: `prerender pool: ${bucket}, client ${event.client}`,
    }),
  );
}

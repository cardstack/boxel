import { param, type Querier } from '@cardstack/runtime-common';

// Boxel Connect: a visitor signed in to Boxel connects to a realm from the
// realm's own site, its canonical whole-origin host URL (ADR 033), once the
// realm's administrator turns the Connect switch on for that host URL
// (ADR 052).
//
// The realm server reads one flag for all of it. Off, the switch can't be
// turned on, no site reports Connect as available, and no realm accepts a
// connect session.

export const CONNECT_ENABLED_VAR = 'BOXEL_CONNECT_ENABLED';

// On only where the flag is exactly `true`.
export function readConnectEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[CONNECT_ENABLED_VAR] === 'true';
}

// Why a host URL's connections end.
export type EndedConnectionsReason =
  | 'switch-off'
  | 'not-canonical'
  | 'unmounted';

// Ends every live connection made from a host URL, recording why, and clears
// the visitors' consent for the site, so a host URL that turns Connect on
// again asks them afresh. It runs in the transaction that turns the host
// URL's switch off, moves the canonical mark away from it, or removes it, so
// the change and the end commit together. A realm already refuses their
// sessions once the host URL loses Connect; this records that they ended.
export async function endConnectionsForHostURL(
  q: Querier,
  hostURLId: string,
  reason: EndedConnectionsReason,
): Promise<void> {
  // Consents before connections: the order every writer of the two tables
  // takes their rows in, so a Disconnect can't deadlock with this.
  await q([
    `UPDATE realm_connect_consents SET cleared_at = now()`,
    `WHERE cleared_at IS NULL AND host_url_id =`,
    param(hostURLId),
  ]);
  await q([
    `UPDATE realm_connections SET ended_at = now(), ended_reason =`,
    param(reason),
    `WHERE ended_at IS NULL AND host_url_id =`,
    param(hostURLId),
  ]);
}

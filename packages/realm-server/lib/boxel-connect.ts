import type { Querier } from '@cardstack/runtime-common';

// Boxel Connect: a visitor signed in to Boxel connects to a realm from the
// realm's own site, its canonical whole-origin host URL (ADR 033), once the
// realm's administrator turns the Connect switch on for that host URL.
//
// The realm server reads one flag for all of it. Off, the switch can't be
// turned on and no site reports Connect as available.

export const CONNECT_ENABLED_VAR = 'BOXEL_CONNECT_ENABLED';

// On only where the flag is exactly `true`.
export function readConnectEnabled(
  env: Record<string, string | undefined>,
): boolean {
  return env[CONNECT_ENABLED_VAR] === 'true';
}

// Why a host URL's connections end.
export type EndedConnectionsReason =
  | 'switch-off'
  | 'not-canonical'
  | 'unmounted';

// Ends every live connection made from a host URL. It runs in the
// transaction that turns the host URL's switch off, moves the canonical mark
// away from it, or removes it, so the change and the end commit together.
// Nothing stores a connection yet, so there is nothing to end.
export async function endConnectionsForHostURL(
  _q: Querier,
  _hostURLId: string,
  _reason: EndedConnectionsReason,
): Promise<void> {}

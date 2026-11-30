// The other realms an automation's runs may read (ADR 026 §1.6).
//
// An automation card may name realms besides its own in `realms`. Its runs'
// tokens admit reads there, and nothing else: a run never writes another
// realm. The payer must be a direct writer of each realm the card names, the
// same standing ADR 026 §1.5 asks of them in the automation's own realm, so
// a realm's administrators decide which automations read it, and an
// automation reads only what its payer could read by hand.
//
// Switch-on and resume refuse a card naming a realm the payer doesn't
// administer (`unadministeredRealmProblems`). The caps snapshot keeps the
// realms the payer agreed to, so a card edit that names another pauses the
// automation with `realms-changed` until a resume. Each run's admission asks
// again (`realmsNotAdministered`) and pauses the automation with
// `realm-access-lost` when the payer no longer administers one, and each of a
// run's calls to such a realm asks once more on the realm that answers it.

import type {
  AutomationDeclaration,
  AutomationProblem,
} from './automation-declaration.ts';
import type { DBAdapter } from './db.ts';
import {
  isDirectWriter,
  isDirectWriterLocked,
} from './db-queries/realm-permission-queries.ts';
import { param, type Querier } from './expression.ts';
import type { RealmIdentifier } from './realm-identifiers.ts';
import type { VirtualNetwork } from './virtual-network.ts';

// The realms a declaration names, each once, sorted. The caps snapshot keeps
// them as the realms the payer agreed to.
export function declaredReadRealms(
  declaration: Pick<AutomationDeclaration, 'realms'>,
): string[] {
  return [...new Set(declaration.realms.map(({ realm }) => realm))].sort();
}

// Whether the card names a realm the payer didn't agree to, and so pauses
// with `realms-changed`. Removing a realm asks for nothing more.
export function readRealmsWidenedFrom(
  agreed: readonly string[],
  card: Pick<AutomationDeclaration, 'realms'>,
): boolean {
  let agreedRealms = new Set(agreed);
  return declaredReadRealms(card).some((realm) => !agreedRealms.has(realm));
}

// A problem for each realm the card names that this realm server doesn't
// serve (`unknown-realm`: no permission rows name it), or whose permission
// rows don't make `user` a direct writer (`realm-not-administered`). Asked
// inside the caller's transaction, with each of the user's permission rows
// locked until it ends, so a loss of write meanwhile waits for the caller's
// change to commit and then counts.
export async function unadministeredRealmProblems(
  txQuery: Querier,
  declaration: Pick<AutomationDeclaration, 'realms'>,
  user: string,
  {
    matrixServerName,
    virtualNetwork,
  }: {
    matrixServerName: string;
    virtualNetwork: Pick<VirtualNetwork, 'toURL'>;
  },
): Promise<AutomationProblem[]> {
  let problems: AutomationProblem[] = [];
  for (let [index, { realm }] of declaration.realms.entries()) {
    let realmURL: URL;
    try {
      realmURL = virtualNetwork.toURL(realm);
    } catch {
      problems.push(unknownRealm(index, realm));
      continue;
    }
    let [served] = await txQuery([
      'SELECT 1 FROM realm_user_permissions WHERE realm_url =',
      param(realmURL.href),
      'LIMIT 1',
    ]);
    if (!served) {
      problems.push(unknownRealm(index, realm));
      continue;
    }
    if (
      !(await isDirectWriterLocked(txQuery, realmURL, user, matrixServerName))
    ) {
      problems.push(notAdministered(index, realm));
    }
  }
  return problems;
}

// The realms the card names that `user` isn't a direct writer of, read
// outside any transaction. Admission asks it before a run costs anything.
export async function realmsNotAdministered(
  dbAdapter: DBAdapter,
  declaration: Pick<AutomationDeclaration, 'realms'>,
  user: string,
  {
    matrixServerName,
    virtualNetwork,
  }: {
    matrixServerName: string;
    virtualNetwork: Pick<VirtualNetwork, 'toURL'>;
  },
): Promise<RealmIdentifier[]> {
  let missing: RealmIdentifier[] = [];
  for (let { realm } of declaration.realms) {
    let administers: boolean;
    try {
      administers = await isDirectWriter(
        dbAdapter,
        virtualNetwork.toURL(realm),
        user,
        matrixServerName,
      );
    } catch {
      administers = false;
    }
    if (!administers) {
      missing.push(realm);
    }
  }
  return missing;
}

function unknownRealm(index: number, realm: string): AutomationProblem {
  return {
    code: 'unknown-realm',
    path: `realms.${index}.realm`,
    message: `Boxel serves no workspace at ${realm} here, so the runs can’t read ${realm}`,
  };
}

function notAdministered(index: number, realm: string): AutomationProblem {
  return {
    code: 'realm-not-administered',
    path: `realms.${index}.realm`,
    message: `Only a realm administrator of ${realm} can pay for an automation that reads ${realm}`,
  };
}

// The other realms an automation's runs may read (ADR 026 §1.6).
//
// An automation card may name realms besides its own in `realms`. Its runs'
// tokens admit reads there, and nothing else: a run never writes another
// realm. The payer must be a direct writer of each realm the card names, the
// same standing ADR 026 §1.5 asks of them in the automation's own realm, so
// a realm's administrators decide which automations read it, and an
// automation reads only what its payer could read by hand.
//
// Switch-on and resume refuse a card naming a realm this server doesn't
// serve, one that is archived, or one the payer doesn't administer
// (`unadministeredRealmProblems`). The caps snapshot keeps the realms the
// payer agreed to, so a card edit that names another pauses the automation
// with `realms-changed` until a resume. Each run's admission asks again
// (`unreadableRealms`) and pauses the automation with `read-realm-deleted`,
// `read-realm-archived` or `realm-access-lost`, and each of a run's calls to
// such a realm asks once more on the realm that answers it. Archiving a realm
// pauses the automations that read it, and deleting one pauses them and
// takes it out of their snapshots (`pauseReadersOfRealm`,
// `forgetDeletedReadRealm`).

import type {
  AutomationDeclaration,
  AutomationProblem,
} from './automation-declaration.ts';
import type { DBAdapter } from './db.ts';
import {
  isDirectWriter,
  isDirectWriterLocked,
} from './db-queries/realm-permission-queries.ts';
import { isRealmArchived } from './db-queries/realm-metadata-queries.ts';
import { dbAdapterQuerier, param, type Querier } from './expression.ts';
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

// Serializes reading a realm with stopping the automations that read it, as
// `lockRealmAutomations` in automations.ts does for an automation's own
// realm. Switch-on and resume take it shared for each realm the card names,
// before any permission or automation row; `pauseReadersOfRealm` takes it
// exclusive. So a switch-on or resume that read a realm as not archived
// commits before the pause that archiving the realm makes reads which
// automations to pause.
export async function lockRealmReaders(
  txQuery: Querier,
  realm: string,
  mode: 'shared' | 'exclusive',
): Promise<void> {
  await txQuery([
    mode === 'shared'
      ? 'SELECT pg_advisory_xact_lock_shared(hashtext('
      : 'SELECT pg_advisory_xact_lock(hashtext(',
    param(`automations-reading-realm:${realm}`),
    '))',
  ]);
}

// A problem for each realm the card names that this realm server doesn't
// serve (`unknown-realm`: no realm registry row names it), that is archived
// (`archived-realm`), or whose permission rows don't make `user` a direct
// writer (`realm-not-administered`). Asked inside the caller's transaction,
// with each realm's readers lock held shared and the realm's registry row and
// each of the user's permission rows locked until it ends, so an archive, a
// delete or a loss of write meanwhile waits for the caller's change to commit
// and then counts.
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
  for (let realm of declaredReadRealms(declaration)) {
    await lockRealmReaders(txQuery, realm, 'shared');
  }
  for (let [index, { realm }] of declaration.realms.entries()) {
    let realmURL: URL;
    try {
      realmURL = virtualNetwork.toURL(realm);
    } catch {
      problems.push(unknownRealm(index, realm));
      continue;
    }
    let [served] = await txQuery([
      'SELECT 1 FROM realm_registry WHERE url =',
      param(realmURL.href),
      'FOR SHARE',
    ]);
    if (!served) {
      problems.push(unknownRealm(index, realm));
      continue;
    }
    let [archived] = await txQuery([
      'SELECT 1 FROM realm_metadata WHERE url =',
      param(realmURL.href),
      'AND archived_at IS NOT NULL',
    ]);
    if (archived) {
      problems.push(archivedRealm(index, realm));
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

// The realms the card names that a run can't read as `user`, read outside
// any transaction, each with why: the realm is gone (no realm registry row
// names it), archived, or `user` isn't a direct writer of it. Admission asks
// it before a run costs anything. Each problem names the realm at its path
// on the card, as the pause records it.
export interface UnreadableRealms {
  deleted: AutomationProblem[];
  archived: AutomationProblem[];
  notAdministered: AutomationProblem[];
}

export async function unreadableRealms(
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
): Promise<UnreadableRealms> {
  let found: UnreadableRealms = {
    deleted: [],
    archived: [],
    notAdministered: [],
  };
  let querier = dbAdapterQuerier(dbAdapter);
  for (let [index, { realm }] of declaration.realms.entries()) {
    let realmURL: URL;
    try {
      realmURL = virtualNetwork.toURL(realm);
    } catch {
      found.deleted.push(deletedRealm(index, realm));
      continue;
    }
    let [served] = await querier([
      'SELECT 1 FROM realm_registry WHERE url =',
      param(realmURL.href),
    ]);
    if (!served) {
      found.deleted.push(deletedRealm(index, realm));
    } else if (await isRealmArchived(dbAdapter, realmURL)) {
      found.archived.push(archivedRealm(index, realm));
    } else if (
      !(await isDirectWriter(dbAdapter, realmURL, user, matrixServerName))
    ) {
      found.notAdministered.push(notAdministered(index, realm));
    }
  }
  return found;
}

function unknownRealm(index: number, realm: string): AutomationProblem {
  return {
    code: 'unknown-realm',
    path: `realms.${index}.realm`,
    realm,
    message: `Boxel serves no workspace at ${realm} here, so the runs can’t read ${realm}`,
  };
}

function deletedRealm(index: number, realm: string): AutomationProblem {
  return {
    code: 'unknown-realm',
    path: `realms.${index}.realm`,
    realm,
    message: `Someone deleted the workspace ${realm}, so the runs can’t read ${realm}`,
  };
}

function archivedRealm(index: number, realm: string): AutomationProblem {
  return {
    code: 'archived-realm',
    path: `realms.${index}.realm`,
    realm,
    message: `Someone archived the workspace ${realm}, so the runs can’t read ${realm}`,
  };
}

function notAdministered(index: number, realm: string): AutomationProblem {
  return {
    code: 'realm-not-administered',
    path: `realms.${index}.realm`,
    realm,
    message: `Only a realm administrator of ${realm} can pay for an automation that reads ${realm}`,
  };
}

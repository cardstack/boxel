// The other realms an automation's runs may reach (ADR 026 §1.6).
//
// An automation card may name realms besides its own in `realms`, each with
// an access of `read` or `write`. Its runs' tokens admit reads in every realm
// the card names, and writes only in one it gives `write`, which the realm
// stages in the run's overlay and commits as one batch after the script. The
// payer must be a direct writer of each realm the card names, whatever the
// access, the same standing ADR 026 §1.5 asks of them in the automation's own
// realm, so a realm's administrators decide which automations reach it, and
// an automation reaches only what its payer could by hand.
//
// Switch-on and resume refuse a card naming a realm this server doesn't
// serve, one that is archived, or one the payer doesn't administer
// (`unadministeredRealmProblems`). The caps snapshot keeps the realms the
// payer agreed to (`readRealms`, every realm whatever its access) and the
// ones of those it agreed to let the runs write (`writeRealms`), so a card
// edit that names another realm, or asks for `write` where the payer agreed
// to `read`, pauses the automation with `realms-changed` until a resume. Each run's admission asks again
// (`unreadableRealms`) and pauses the automation with `read-realm-deleted`,
// `read-realm-archived` or `realm-access-lost`, and each of a run's calls to
// such a realm asks once more on the realm that answers it. Archiving a realm
// pauses the automations that read it, and deleting one pauses them and
// takes it out of their snapshots (`pauseReadersOfRealm`,
// `forgetDeletedReadRealm`).

import type {
  AutomationDeclaration,
  AutomationProblem,
  AutomationRealmAccess,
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

// The realms a declaration gives `write`, each once, sorted. The caps
// snapshot keeps them as the realms the payer agreed the runs may write.
export function declaredWriteRealms(
  declaration: Pick<AutomationDeclaration, 'realms'>,
): string[] {
  return [
    ...new Set(
      declaration.realms
        .filter(({ access }) => access === 'write')
        .map(({ realm }) => realm),
    ),
  ].sort();
}

// Whether the card names a realm the payer didn't agree to, or gives `write`
// to one the payer agreed only to let the runs read, and so pauses with
// `realms-changed`. Removing a realm, or lowering its access to `read`, asks
// for nothing more.
export function readRealmsWidenedFrom(
  agreed: { readRealms: readonly string[]; writeRealms: readonly string[] },
  card: Pick<AutomationDeclaration, 'realms'>,
): boolean {
  let agreedRealms = new Set(agreed.readRealms);
  let agreedWrites = new Set(agreed.writeRealms);
  return (
    declaredReadRealms(card).some((realm) => !agreedRealms.has(realm)) ||
    declaredWriteRealms(card).some((realm) => !agreedWrites.has(realm))
  );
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
  for (let [index, { realm, access }] of declaration.realms.entries()) {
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
      problems.push(archivedRealmProblem(`realms.${index}.realm`, realm));
      continue;
    }
    if (
      !(await isDirectWriterLocked(txQuery, realmURL, user, matrixServerName))
    ) {
      problems.push(notAdministered(index, realm, access));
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
  for (let [index, { realm, access }] of declaration.realms.entries()) {
    let realmURL: URL;
    try {
      realmURL = virtualNetwork.toURL(realm);
    } catch {
      found.deleted.push(deletedRealmProblem(`realms.${index}.realm`, realm));
      continue;
    }
    let [served] = await querier([
      'SELECT 1 FROM realm_registry WHERE url =',
      param(realmURL.href),
    ]);
    if (!served) {
      found.deleted.push(deletedRealmProblem(`realms.${index}.realm`, realm));
    } else if (await isRealmArchived(dbAdapter, realmURL)) {
      found.archived.push(archivedRealmProblem(`realms.${index}.realm`, realm));
    } else if (
      !(await isDirectWriter(dbAdapter, realmURL, user, matrixServerName))
    ) {
      found.notAdministered.push(notAdministered(index, realm, access));
    }
  }
  return found;
}

function unknownRealm(index: number, realm: string): AutomationProblem {
  return {
    code: 'unknown-realm',
    path: `realms.${index}.realm`,
    realm,
    message: `Boxel serves no workspace at ${realm} here, so the runs can’t read or write ${realm}`,
  };
}

// The problem a deleted workspace raises for an automation that names it, at
// `path` in the automation's declaration.
export function deletedRealmProblem(
  path: string,
  realm: string,
): AutomationProblem {
  return {
    code: 'unknown-realm',
    path,
    realm,
    message: `Someone deleted the workspace ${realm}, so the runs can’t read or write ${realm}`,
  };
}

// The problem an archived workspace raises for an automation that names it,
// at `path` in the automation's declaration.
export function archivedRealmProblem(
  path: string,
  realm: string,
): AutomationProblem {
  return {
    code: 'archived-realm',
    path,
    realm,
    message: `Someone archived the workspace ${realm}, so the runs can’t read or write ${realm}`,
  };
}

function notAdministered(
  index: number,
  realm: string,
  access: AutomationRealmAccess,
): AutomationProblem {
  return {
    code: 'realm-not-administered',
    path: `realms.${index}.realm`,
    realm,
    message: `Only a realm administrator of ${realm} can pay for an automation that ${access === 'write' ? 'writes' : 'reads'} ${realm}`,
  };
}

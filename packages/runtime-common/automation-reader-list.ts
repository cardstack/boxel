// The automations in other realms that read or write a realm (ADR 026 §1.6),
// for the realm's direct writers: what the realm config's Automations section
// lists under "Automations in other workspaces that read or write this
// workspace".
//
// An automation's card may name other realms for its runs to read or write,
// and its payer must be a direct writer of each. So a realm's administrators
// can see every switched-on automation, wherever its card lives, whose runs
// reach their realm, and whether they write it: the realms its payer agreed
// to are in its caps snapshot (`readRealms`, and `writeRealms` for those the
// runs may write), which is what the runs' tokens admit. An automation whose
// card names the realm but that isn't switched on reads nothing, and isn't
// listed.
//
// Each entry comes from the automation's row and its runs. The card lives in
// another realm, which the viewer may not be able to read, so nothing is
// read from it: the entry names the card by the title its payer switched it
// on or last resumed it with, which the row records, and says whether the
// viewer can read the card's realm, where only then can the card open. The
// payer is a direct writer of this realm, as the viewer is, so the two share
// a realm grant and the payer may be named (ADR 011 §1.2).

import { readLastRunsOf } from './automation-list.ts';
import { pausedRealms } from './automation-notices.ts';
import {
  automationFromRow,
  type AutomationPauseReason,
  type AutomationRunResult,
  type AutomationState,
} from './automations.ts';
import type { DBAdapter } from './db.ts';
import {
  fetchEffectiveRealmPermissions,
  isDirectWriter,
  shareARealmGrant,
} from './db-queries/realm-permission-queries.ts';
import { dbAdapterQuerier, param } from './expression.ts';
import { ensureTrailingSlash } from './paths.ts';
import type { VirtualNetwork } from './virtual-network.ts';

export const AUTOMATION_READER_LIST_PATH = '_automations-reading';
export const AUTOMATION_READER_TYPE = 'automation-reader';

export interface AutomationReaderAttributes {
  // The realm the automation's card lives in, as its canonical identifier.
  realm: string;
  // The card's title when its payer switched it on or last resumed it, or
  // null when it had none.
  title: string | null;
  // Whether the viewer can read the realm the card lives in, and so open it.
  viewerCanRead: boolean;
  // What the payer agreed the runs may do in this realm: read it, or read
  // and write it (`writeRealms` in the caps snapshot).
  access: 'read' | 'write';
  state: AutomationState;
  pauseReason: AutomationPauseReason | null;
  // The realms the runs can't read, when the automation is paused for them.
  pausedRealms: string[];
  // The payer's Matrix id, or null when the viewer may not see who pays.
  payer: string | null;
  viewerIsPayer: boolean;
  // How the automation's last run that started and ended finished, and when,
  // leaving out Previews.
  lastResult: AutomationRunResult | null;
  lastFinishedAt: string | null;
}

export interface AutomationReaderResource {
  type: typeof AUTOMATION_READER_TYPE;
  // The automation card's URL.
  id: string;
  attributes: AutomationReaderAttributes;
}

export interface AutomationReaderListDocument {
  data: AutomationReaderResource[];
  meta: {
    // Whether the viewer is a direct writer of the realm. Only a direct
    // writer is listed any automation.
    directWriter: boolean;
  };
}

// Answers `GET <realm>/_automations-reading` for `viewer`, as
// `answerAutomationList` answers `_automations`: anyone but a direct writer
// of the realm is told so and listed nothing, with HTTP 200, since the realm
// config asks while it renders.
export async function answerAutomationReaderList({
  dbAdapter,
  realmURL,
  matrixServerName,
  virtualNetwork,
  viewer,
}: {
  dbAdapter: DBAdapter;
  realmURL: URL;
  matrixServerName: string;
  virtualNetwork: Pick<VirtualNetwork, 'toURLHref' | 'unresolveURL'>;
  viewer: string | undefined;
}): Promise<{ status: 200; document: AutomationReaderListDocument }> {
  if (
    !viewer ||
    !(await isDirectWriter(dbAdapter, realmURL, viewer, matrixServerName))
  ) {
    return {
      status: 200,
      document: { data: [], meta: { directWriter: false } },
    };
  }
  let querier = dbAdapterQuerier(dbAdapter);
  // The snapshot keeps each realm as its canonical identifier.
  let rows = (
    await querier([
      "SELECT * FROM automations WHERE caps_snapshot->'readRealms' @> jsonb_build_array(",
      param(ensureTrailingSlash(virtualNetwork.unresolveURL(realmURL.href))),
      '::text) ORDER BY automation_id',
    ])
  ).map(automationFromRow);
  let lastRuns = await readLastRunsOf(
    querier,
    rows.map((row) => row.automationId),
  );
  let payerShown = new Map<string, boolean>();
  let readable = new Map<string, boolean>();
  let data: AutomationReaderResource[] = [];
  for (let row of rows) {
    if (!readable.has(row.realm)) {
      let canRead: boolean;
      try {
        canRead = (
          await fetchEffectiveRealmPermissions(
            dbAdapter,
            new URL(virtualNetwork.toURLHref(row.realm)),
            viewer,
            matrixServerName,
          )
        ).includes('read');
      } catch {
        canRead = false;
      }
      readable.set(row.realm, canRead);
    }
    let shown = row.payer === viewer;
    if (!shown) {
      if (!payerShown.has(row.payer)) {
        payerShown.set(
          row.payer,
          await shareARealmGrant(dbAdapter, viewer, row.payer),
        );
      }
      shown = payerShown.get(row.payer) === true;
    }
    let lastRun = lastRuns.get(row.automationId);
    let listedAs = ensureTrailingSlash(
      virtualNetwork.unresolveURL(realmURL.href),
    );
    data.push({
      type: AUTOMATION_READER_TYPE,
      id: virtualNetwork.toURLHref(row.automationId),
      attributes: {
        realm: row.realm,
        title: row.title,
        viewerCanRead: readable.get(row.realm) === true,
        access: row.capsSnapshot.writeRealms.includes(listedAs)
          ? 'write'
          : 'read',
        state: row.state,
        pauseReason: row.pauseReason,
        pausedRealms: pausedRealms(row),
        payer: shown ? row.payer : null,
        viewerIsPayer: row.payer === viewer,
        lastResult: lastRun?.result ?? null,
        lastFinishedAt: lastRun?.finishedAt ?? null,
      },
    });
  }
  return { status: 200, document: { data, meta: { directWriter: true } } };
}

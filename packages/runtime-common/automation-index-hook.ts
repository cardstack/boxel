// The automation card's index hook: after an index pass commits, every
// switched-on automation whose card or script file the pass touched has its
// row brought in step with the card as indexed (`syncAutomationWithCard`),
// and its key approvals compared with the card and script as they are now
// (`approvalsStillMatch`), so an edit that changes what a key's owner
// approved makes the automation wait for key approval at once. The worker's
// indexing tasks call it once their pass has committed, so the row is read
// against the committed index.
//
// The worker can't read a private realm's operation definitions, so the hook
// compares only the approvals already given. The full check, which tells
// whether every operation's approvals are there, runs in a realm server once
// the pass lands (`Realm.followAutomationKeyApprovals`): after an incremental
// pass, over the automations the hook synced, as the worker that ran the
// pass asks, and in a realm that awaits the pass, over the automations
// `automationTouchedBy` names, as the realm follows its own pass; after a
// from-scratch pass, over every automation in the realm that isn't paused,
// as the worker that ran the pass asks (`FOLLOW_AUTOMATION_KEY_APPROVALS_PATH`).
// An edit that makes every approval match again runs the automation again,
// and one that adds an operation needing a key no approval covers makes it
// wait.
//
// The `automations` table is server-only, so the hook runs only against
// Postgres.

import {
  automationRef,
  readAutomationDeclaration,
  readAutomationScript,
} from './automation-declaration.ts';
import { approvalsStillMatch } from './automation-key-approval.ts';
import type { ReportAutomationChange } from './automation-change-events.ts';
import type { ReportRunChange } from './automation-run-events.ts';
import {
  automationsInRealm,
  syncAutomationWithCard,
  type AutomationSync,
} from './automations.ts';
import type { DBAdapter } from './db.ts';
import { dbAdapterQuerier } from './expression.ts';
import { trimExecutableExtension } from './executable-extensions.ts';
import type { DefinitionLookup } from './definition-lookup.ts';
import { internalKeyFor } from './index.ts';
import { IndexQueryEngine } from './index-query-engine.ts';
import { RealmPaths } from './paths.ts';
import { ri, type RealmResourceIdentifier } from './realm-identifiers.ts';
import type { CardResource } from './resource-types.ts';
import type { VirtualNetwork } from './virtual-network.ts';

export interface AutomationIndexHookArgs {
  dbAdapter: DBAdapter;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  realmURL: string;
  // The file URLs the pass visited or deleted. Absent for a pass over the
  // whole realm, which syncs every automation in it.
  touched?: readonly string[];
  // Unix seconds; the current time when absent.
  now?: number;
  // Reads a file of the realm as text, undefined when it can't be read. The
  // hook reads an automation's script with it to compare the automation with
  // its key approvals; absent, no approval is compared.
  readFile?: (url: string) => Promise<string | undefined>;
  // Told of each run a sync cancels.
  reportRunChange?: ReportRunChange;
  // Told of each automation a sync removes, pauses, or moves between active
  // and done.
  reportAutomationChange?: ReportAutomationChange;
}

// What the hook did with one automation: the sync's result, or the error
// that stopped its sync. One automation's failure doesn't stop the others.
export type AutomationSyncOutcome =
  | AutomationSync
  | { kind: 'failed'; error: unknown };

// Syncs each switched-on automation in the realm whose card is among
// `touched` (every one when `touched` is absent), and returns what it did to
// each, keyed by automation id. Each automation syncs on its own: one whose
// sync throws (a lock timeout, say) is reported as `failed`, and the rest
// still sync in this pass.
export async function syncAutomationsAfterIndex({
  dbAdapter,
  definitionLookup,
  virtualNetwork,
  realmURL,
  touched,
  now,
  readFile,
  reportRunChange,
  reportAutomationChange,
}: AutomationIndexHookArgs): Promise<Map<string, AutomationSyncOutcome>> {
  let synced = new Map<string, AutomationSyncOutcome>();
  if (dbAdapter.kind !== 'pg') {
    return synced;
  }
  // The row's realm is its canonical identifier, the spelling the realm's
  // served URL unresolves to.
  let realm = ri(virtualNetwork.unresolveURL(realmURL));
  let automations = await automationsInRealm(dbAdapter, realm);
  if (automations.length === 0) {
    return synced;
  }
  let touchedBy = touched
    ? automationTouchedBy({
        dbAdapter,
        definitionLookup,
        virtualNetwork,
        touched,
      })
    : undefined;
  let automationTypeKey = internalKeyFor(
    automationRef,
    undefined,
    virtualNetwork,
  );
  let engine = new IndexQueryEngine(
    dbAdapter,
    definitionLookup,
    virtualNetwork,
  );
  let querier = dbAdapterQuerier(dbAdapter);
  for (let { automationId } of automations) {
    try {
      let cardURL = virtualNetwork.toURLHref(automationId);
      if (touchedBy && !(await touchedBy(automationId))) {
        continue;
      }
      let result = await syncAutomationWithCard(
        dbAdapter,
        automationId,
        () => engine.getInstanceSource(new URL(cardURL)),
        {
          automationTypeKey,
          virtualNetwork,
          now,
          reportRunChange,
          reportAutomationChange,
          ...(readFile
            ? {
                keyApprovalsMatch: (automation, declaration) =>
                  approvalsStillMatch(querier, {
                    automationId,
                    realmURL,
                    declaration,
                    payer: automation.payer,
                    moduleOf: (module) =>
                      trimExecutableExtension(virtualNetwork.toURLHref(module)),
                    readScript: () =>
                      readFile(virtualNetwork.toURLHref(declaration.script)),
                  }),
              }
            : {}),
        },
      );
      if (result) {
        synced.set(automationId, result);
      }
    } catch (error) {
      synced.set(automationId, { kind: 'failed', error });
    }
  }
  return synced;
}

// Answers whether an index pass that visited or deleted the file URLs
// `touched` touched an automation: its card (whose file is its id plus
// `.json`; both spellings count), or the script its card names, as the card
// is indexed.
export function automationTouchedBy({
  dbAdapter,
  definitionLookup,
  virtualNetwork,
  touched,
}: {
  dbAdapter: DBAdapter;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  touched: readonly string[];
}): (automationId: RealmResourceIdentifier) => Promise<boolean> {
  let touchedFiles = new Set(touched);
  let touchedCards = new Set(touched.map((url) => url.replace(/\.json$/, '')));
  let scriptOf = indexedScriptOf({
    dbAdapter,
    definitionLookup,
    virtualNetwork,
  });
  return async (automationId) => {
    let cardURL = virtualNetwork.toURLHref(automationId);
    if (touchedCards.has(cardURL)) {
      return true;
    }
    if (touchedFiles.size === 0) {
      return false;
    }
    let script = await scriptOf(automationId);
    return script !== undefined && touchedFiles.has(script);
  };
}

// Answers whether a switched-on automation in the realm at `realmURL` names
// the file at `fileURL` (a served URL) as its script
// (`switchedOnAutomationScripts`).
export async function switchedOnAutomationNamesScript({
  fileURL,
  ...realm
}: SwitchedOnAutomationRealm & { fileURL: string }): Promise<boolean> {
  let target = localPathIn(realm.realmURL, fileURL);
  if (target === undefined) {
    return false;
  }
  return (await switchedOnAutomationScripts(realm)).has(target);
}

// The realm a switched-on automation's script is looked up in.
export interface SwitchedOnAutomationRealm {
  dbAdapter: DBAdapter;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  realmURL: string;
  // The stored document of the card at a served URL, as text, or undefined
  // when nothing is stored there.
  readCardDocument: (cardURL: string) => Promise<string | undefined>;
}

// The files that a switched-on automation in the realm at `realmURL` names
// as its script, by their path in the realm (`RealmPaths.local`). Every
// automation with a row counts, whatever its state: a paused one runs the
// script again once a direct writer resumes it.
//
// The script is the one the card links, read on its own (see
// `readAutomationScript`) from two places, and both count:
//
// - the card's index row, including one whose latest visit was withheld,
//   which still holds the document an earlier visit recorded;
// - the card's stored document (`readCardDocument`), which names the script
//   a run will read next, even while the card's index row is an error or
//   lags an edit. Only a direct writer writes an automation card (ADR 028
//   §1.2), so what it stores is what an administrator chose.
//
// So a card that doesn't read as a declaration, which keeps its automation
// switched on, never leaves its script open to a grant.
//
// A script is compared by the stored file it reads, as the realm reads it,
// so a link spelled with a query, a fragment or percent-encoding names the
// same file as the path a write targets.
//
// The `automations` table is server-only, so a realm on another database has
// no switched-on automations.
export async function switchedOnAutomationScripts({
  dbAdapter,
  definitionLookup,
  virtualNetwork,
  realmURL,
  readCardDocument,
}: SwitchedOnAutomationRealm): Promise<Set<string>> {
  let scripts = new Set<string>();
  if (dbAdapter.kind !== 'pg') {
    return scripts;
  }
  let automations = await automationsInRealm(
    dbAdapter,
    ri(virtualNetwork.unresolveURL(realmURL)),
  );
  if (automations.length === 0) {
    return scripts;
  }
  let engine = new IndexQueryEngine(
    dbAdapter,
    definitionLookup,
    virtualNetwork,
  );
  let add = (
    url: string,
    instance: Pick<CardResource, 'id' | 'relationships'> | null | undefined,
  ) => {
    if (!instance) {
      return;
    }
    let script = readAutomationScript(
      { url, realmURL, instance },
      virtualNetwork,
    );
    let path =
      script === undefined
        ? undefined
        : localPathIn(realmURL, virtualNetwork.toURLHref(script));
    if (path !== undefined) {
      scripts.add(path);
    }
  };
  await Promise.all(
    automations.map(async ({ automationId }) => {
      let cardURL = virtualNetwork.toURLHref(automationId);
      let [indexed, stored] = await Promise.all([
        engine.getInstanceSource(new URL(cardURL)),
        readCardDocument(cardURL),
      ]);
      add(cardURL, indexed?.instance);
      add(cardURL, storedCardResource(stored));
    }),
  );
  return scripts;
}

// The path in the realm at `realmURL` of the file at `href`, or undefined
// when it isn't in the realm.
function localPathIn(realmURL: string, href: string): string | undefined {
  try {
    return new RealmPaths(new URL(realmURL)).local(new URL(href));
  } catch {
    return undefined;
  }
}

// The `data` resource of a stored card document, or undefined for text that
// isn't one.
function storedCardResource(
  text: string | undefined,
): Pick<CardResource, 'id' | 'relationships'> | undefined {
  if (text === undefined) {
    return undefined;
  }
  try {
    let data = (JSON.parse(text) as { data?: unknown }).data;
    return data && typeof data === 'object'
      ? (data as Pick<CardResource, 'id' | 'relationships'>)
      : undefined;
  } catch {
    return undefined;
  }
}

// The URL of the script an automation's card names, as the card is indexed.
// Undefined when the index holds no readable card for it, or the card doesn't
// read as a declaration.
function indexedScriptOf({
  dbAdapter,
  definitionLookup,
  virtualNetwork,
}: {
  dbAdapter: DBAdapter;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
}): (automationId: RealmResourceIdentifier) => Promise<string | undefined> {
  let engine = new IndexQueryEngine(
    dbAdapter,
    definitionLookup,
    virtualNetwork,
  );
  let automationTypeKey = internalKeyFor(
    automationRef,
    undefined,
    virtualNetwork,
  );
  return async (automationId) => {
    let cardURL = virtualNetwork.toURLHref(automationId);
    let card = await engine.getInstanceSource(new URL(cardURL));
    if (!card?.instance || card.failureWithheld) {
      return undefined;
    }
    let read = readAutomationDeclaration(
      {
        url: cardURL,
        realmURL: card.realmURL,
        types: card.types,
        instance: card.instance,
      },
      { automationTypeKey, virtualNetwork },
    );
    return read.ok
      ? virtualNetwork.toURLHref(read.declaration.script)
      : undefined;
  };
}

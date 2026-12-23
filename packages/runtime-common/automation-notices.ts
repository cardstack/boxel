// Automation notices: what tells a realm's direct writers that an automation
// stopped doing its job, and what fixes it. A notice is read from the facts the
// automation's row and runs already record, never stored, so it stands once
// per problem however many runs the problem refuses, and it ends the moment its
// problem is fixed: the row leaves the state that raised it, or a later run of
// the automation's own gets past it.
//
// Each automation has at most one notice. The first of these that applies is
// the notice:
//
// 1. The row is paused for a reason a person has to act on (`repeated-failures`,
//    `too-many-files`, `payer-lost-access`, `caps-raised`, `batched-ai-enabled`,
//    `webhook-changed`, `webhook-owner-lost-access`, `realms-changed`,
//    `realm-access-lost`, `read-realm-archived`, `read-realm-deleted`,
//    `invalid-declaration`). A
//    pause a direct writer asked for, or the realm's archiving, raises none:
//    the person who did it already knows.
// 2. The row waits for key approval. When the automation's latest run of its
//    own was refused at admission for a key approval (`binding-not-approved`,
//    `binding-needs-reapproval`, `share-suspended`, `key-approval-ended`) and
//    that refusal is what put the row in this wait, the notice carries that
//    code and the operation refused, and for `share-suspended` the share.
//    Otherwise the automation waits from its
//    switch-on, or from an edit to its capability or a raise of one of its caps.
// 3. The row waits for credits.
// 4. The automation's latest run of its own ended on a rejected credential and
//    the credential is still broken (`CredentialNotices`, which asks the key,
//    its OAuth client and the share as they are now).
//
// "The latest run of its own" is read from the current switch-on or resume
// on, so a run from before a remove and a later switch-on, or before a
// resume, never raises a notice.
//
// A notice is for some of the realm's direct writers, never anyone else (ADR
// 011): the payer for most; every direct writer when the payer's account can
// no longer pay (any of them resumes the automation and becomes the payer),
// for a webhook whose owner lost access, and for a broken share; and the
// OAuth client's owner for a broken client, when that owner writes the realm
// directly. `forViewer` says whether the viewer is one of them; the console
// and the badges count only those.

import { fullestAutomationFolder } from './automation-files.ts';
import {
  readAutomationFailures,
  type AutomationPauseReason,
  type AutomationRow,
} from './automations.ts';
import {
  getAutomationRun,
  CREDENTIAL_REJECTED_REASON,
  type AutomationRun,
} from './automation-runs.ts';
import {
  identityShower,
  withHiddenIdentities,
} from './automation-identities.ts';
import type { DBAdapter } from './db.ts';
import {
  addExplicitParens,
  dbAdapterQuerier,
  param,
  separatedByCommas,
  type Expression,
  type Querier,
} from './expression.ts';
import { ri, type RealmResourceIdentifier } from './realm-identifiers.ts';
import type { VirtualNetwork } from './virtual-network.ts';

// The key approval refusals a notice names, with the operation refused. A
// run refused `waiting-for-key-approval` was only enqueued before the wait
// began, so it says nothing the wait doesn't.
export const KEY_APPROVAL_NOTICE_REASONS = [
  'binding-not-approved',
  'binding-needs-reapproval',
  'share-suspended',
  'key-approval-ended',
] as const;

// The pauses a person has to act on.
export const NOTICE_PAUSE_REASONS = [
  'repeated-failures',
  'too-many-files',
  'payer-lost-access',
  'caps-raised',
  'batched-ai-enabled',
  'webhook-changed',
  'webhook-owner-lost-access',
  'realms-changed',
  'realm-access-lost',
  'read-realm-archived',
  'read-realm-deleted',
  'invalid-declaration',
] as const satisfies readonly AutomationPauseReason[];

export type AutomationNoticeReason =
  | (typeof NOTICE_PAUSE_REASONS)[number]
  | 'waiting-for-key-approval'
  | (typeof KEY_APPROVAL_NOTICE_REASONS)[number]
  | 'waiting-for-credits'
  | typeof CREDENTIAL_REJECTED_REASON;

// Who a notice is for, among the realm's direct writers.
export type AutomationNoticeAudience =
  | 'payer'
  | 'direct-writers'
  | 'client-owner';

// What fixes a credential a run ended on, as the realm server reads the key,
// its OAuth client and the share now:
//
// - `reconnect`: the vendor no longer accepts the payer's OAuth connection.
//   The payer signs in again from the secure window (`#reconnect=<keyId>`).
//   With `cause: 'app-replaced'`, the realm's share the connection signed in
//   through holds another sign-in app than the one the connection's tokens
//   were issued to, and signing in again through the share pins the
//   connection to that app.
// - `connect-again`: the client the payer's connection signed in through was
//   deleted, or, with `cause: 'share-holds-no-app'`, the realm's share of it
//   holds a key nobody signs in through, so the payer connects through a
//   client that exists.
// - `fix-client`: the OAuth client the credential mints through is broken,
//   and its owner replaces the client's secret.
// - `fix-share`: the realm's share is broken, and a direct writer resumes it
//   or swaps a working key into it.
export type AutomationCredentialFix =
  | { kind: 'reconnect'; keyId: string; cause?: 'app-replaced' }
  | { kind: 'connect-again'; keyId: string; cause?: 'share-holds-no-app' }
  | { kind: 'fix-client'; clientKeyId: string }
  | { kind: 'fix-share'; shareId: string };

// Who is told about a run that ended on a refused credential, and what each
// fixes. A notice stands only while what it reports does: an empty list means
// someone has fixed the credential.
export type AutomationCredentialNotice = AutomationCredentialFix & {
  recipients: string[];
};

// Reads the credential notices of a run that ended `credential-rejected`. Only
// a realm server can: the key, its client and its share are server-only rows.
export type CredentialNotices = (
  run: AutomationRun,
) => Promise<AutomationCredentialNotice[]>;

// The operation a run's admission refused, and the card type it is declared
// on, as the run's `admission` log line records them.
export interface AutomationNoticeOperation {
  name: string;
  module: string;
  typeName: string;
}

// The run a notice is about: the run refused or failed.
export interface AutomationNoticeRun {
  runId: string;
  // The run's error code and detail.
  reason: string | null;
  message: string | null;
  finishedAt: string | null;
}

export interface AutomationNotice {
  reason: AutomationNoticeReason;
  audience: AutomationNoticeAudience;
  // Whether the viewer is someone the notice is for.
  forViewer: boolean;
  run: AutomationNoticeRun | null;
  operation: AutomationNoticeOperation | null;
  // The realm's suspended share, for a `share-suspended` notice whose
  // refusal named it: the share whose replace-key page the notice's fix opens.
  shareId: string | null;
  // What fixes the credential the automation's latest run ended on, when it
  // ended on one that is still broken. A notice for a repeated-failures pause
  // carries it too when the runs fail on the credential.
  credential: AutomationCredentialFix | null;
  // The realms the runs can't read, for a `realm-access-lost`,
  // `read-realm-archived` or `read-realm-deleted` notice, as the pause
  // recorded them.
  realms?: string[];
  // The folder holding the most files the runs created, for a `too-many-files`
  // notice, as the folder is now. `realm` is set when the folder is in another
  // realm than the automation.
  folder?: { path: string; files: number; realm?: string };
}

interface NoticeReader {
  viewer: string;
  virtualNetwork: VirtualNetwork;
  credentialNotices?: CredentialNotices;
}

// The notice for each automation in `rows` that has one, as `viewer`, a direct
// writer of the automations' realm, reads it. `credentialNotices` is left out
// where no realm server answers (a published realm), and then a rejected
// credential raises no notice of its own.
export async function automationNotices(
  dbAdapter: DBAdapter,
  rows: AutomationRow[],
  { viewer, virtualNetwork, credentialNotices }: NoticeReader,
): Promise<Map<RealmResourceIdentifier, AutomationNotice>> {
  let notices = new Map<RealmResourceIdentifier, AutomationNotice>();
  if (rows.length === 0) {
    return notices;
  }
  let querier = dbAdapterQuerier(dbAdapter);
  let latest = await readLatestOwnRuns(
    querier,
    rows.map((row) => row.automationId),
  );
  // A run's message can name the person the run acts as or the payer, and
  // the viewer sees each id only under ADR 011 (`withHiddenIdentities`).
  // Several notices can name one person, who is looked up once.
  let show = identityShower(dbAdapter, viewer);
  for (let row of rows) {
    let notice = await noticeFor(dbAdapter, querier, row, latest, {
      viewer,
      virtualNetwork,
      credentialNotices,
    });
    if (notice) {
      if (notice.run?.message) {
        notice = {
          ...notice,
          run: {
            ...notice.run,
            message: await withHiddenIdentities(
              dbAdapter,
              viewer,
              notice.run.message,
              show,
            ),
          },
        };
      }
      notices.set(row.automationId, notice);
    }
  }
  return notices;
}

async function noticeFor(
  dbAdapter: DBAdapter,
  querier: Querier,
  row: AutomationRow,
  latest: Map<string, LatestRun>,
  { viewer, virtualNetwork, credentialNotices }: NoticeReader,
): Promise<AutomationNotice | undefined> {
  let last = latest.get(row.automationId);
  let credential = async () =>
    last?.reason === CREDENTIAL_REJECTED_REASON && credentialNotices
      ? await credentialNoticeOf(dbAdapter, last.runId, credentialNotices)
      : undefined;
  let forPayer = viewer === row.payer;
  if (row.state === 'paused') {
    let reason = row.pauseReason;
    if (!reason || !isNoticePause(reason)) {
      return undefined;
    }
    switch (reason) {
      case 'repeated-failures': {
        let { last: failure } = await readAutomationFailures(
          querier,
          row.automationId,
        );
        let fix =
          failure?.runId === last?.runId ? await credential() : undefined;
        return {
          reason,
          audience: 'payer',
          forViewer: forPayer,
          run: failure
            ? {
                runId: failure.runId,
                reason: failure.reason,
                message: failure.message,
                finishedAt: failure.finishedAt,
              }
            : null,
          operation: null,
          shareId: null,
          credential: fix?.fix ?? null,
        };
      }
      // Set when the payer lost direct write, or the payer's sessions were
      // revoked, or the account can't sign in: whoever still writes the realm
      // directly, the payer included, can resume it and pay.
      // Set too when the payer no longer administers a realm the runs read,
      // or someone archived or deleted such a realm: a direct writer who
      // administers each of those realms can resume it and pay, once the
      // realm is back or someone removed it from the card.
      case 'payer-lost-access':
      case 'webhook-owner-lost-access':
        return paused(reason, 'direct-writers', true);
      case 'realm-access-lost':
      case 'read-realm-archived':
      case 'read-realm-deleted':
        return {
          ...paused(reason, 'direct-writers', true),
          realms: pausedRealms(row),
        };
      case 'too-many-files': {
        let folder = await fullestAutomationFolder(querier, row.automationId);
        return {
          ...paused(reason, 'payer', forPayer),
          ...(folder
            ? {
                folder: {
                  path: folder.path,
                  files: folder.files,
                  ...(ri(virtualNetwork.unresolveURL(folder.realmURL)) ===
                  row.realm
                    ? {}
                    : { realm: folder.realmURL }),
                },
              }
            : {}),
        };
      }
      default:
        return paused(reason, 'payer', forPayer);
    }
  }
  if (row.state === 'waiting-for-key-approval') {
    // A refusal that moved the row into this wait finished after the move,
    // since admission moves the row before the run ends. One that finished
    // earlier belongs to a wait that has ended since, and names an operation
    // that may be approved by now.
    let refused =
      last &&
      isKeyApprovalNoticeReason(last.reason) &&
      last.finishedAt !== null &&
      Date.parse(last.finishedAt) >= Date.parse(row.updatedAt)
        ? last
        : undefined;
    let reason: AutomationNoticeReason = refused
      ? (refused.reason as AutomationNoticeReason)
      : 'waiting-for-key-approval';
    // A suspended share is the realm's to fix, so every direct writer hears.
    let audience: AutomationNoticeAudience =
      reason === 'share-suspended' ? 'direct-writers' : 'payer';
    return {
      reason,
      audience,
      forViewer: audience === 'direct-writers' || forPayer,
      run: refused ? runOf(refused) : null,
      operation: refused?.operation ?? null,
      shareId: reason === 'share-suspended' ? (refused?.shareId ?? null) : null,
      credential: null,
    };
  }
  if (row.state === 'waiting-for-credits') {
    return {
      reason: 'waiting-for-credits',
      audience: 'payer',
      forViewer: forPayer,
      run: last?.reason === 'insufficient-credits' ? runOf(last) : null,
      operation: null,
      shareId: null,
      credential: null,
    };
  }
  let rejected = await credential();
  if (!rejected || !last) {
    return undefined;
  }
  return {
    reason: CREDENTIAL_REJECTED_REASON,
    audience: rejected.audience,
    forViewer: rejected.recipients.includes(viewer),
    run: runOf(last),
    operation: last.operation,
    shareId: null,
    credential: rejected.fix,
  };
}

function paused(
  reason: AutomationNoticeReason,
  audience: AutomationNoticeAudience,
  forViewer: boolean,
): AutomationNotice {
  return {
    reason,
    audience,
    forViewer,
    run: null,
    operation: null,
    shareId: null,
    credential: null,
  };
}

// The realms a pause about the realms the runs read recorded, each once.
export function pausedRealms(
  row: Pick<AutomationRow, 'pauseProblems'>,
): string[] {
  return [
    ...new Set(
      (row.pauseProblems ?? []).flatMap(({ realm }) => (realm ? [realm] : [])),
    ),
  ];
}

function isNoticePause(
  reason: AutomationPauseReason,
): reason is (typeof NOTICE_PAUSE_REASONS)[number] {
  return (NOTICE_PAUSE_REASONS as readonly string[]).includes(reason);
}

function isKeyApprovalNoticeReason(reason: string | null): boolean {
  return (
    reason !== null &&
    (KEY_APPROVAL_NOTICE_REASONS as readonly string[]).includes(reason)
  );
}

function runOf(run: LatestRun): AutomationNoticeRun {
  return {
    runId: run.runId,
    reason: run.reason,
    message: run.message,
    finishedAt: run.finishedAt,
  };
}

// The credential notice a run's refused credential raises, read as the key,
// its client and its share are now, or undefined once someone fixed it. A run
// raises one notice per credential: the first the realm server answers.
async function credentialNoticeOf(
  dbAdapter: DBAdapter,
  runId: string,
  credentialNotices: CredentialNotices,
): Promise<
  | {
      fix: AutomationCredentialFix;
      audience: AutomationNoticeAudience;
      recipients: string[];
    }
  | undefined
> {
  let run = await getAutomationRun(dbAdapter, runId);
  if (!run) {
    return undefined;
  }
  let [notice] = await credentialNotices(run);
  if (!notice) {
    return undefined;
  }
  let { recipients, ...fix } = notice;
  let audience: AutomationNoticeAudience =
    fix.kind === 'fix-share'
      ? 'direct-writers'
      : fix.kind === 'fix-client'
        ? 'client-owner'
        : 'payer';
  return { fix: fix as AutomationCredentialFix, audience, recipients };
}

interface LatestRun {
  runId: string;
  state: 'complete' | 'error';
  reason: string | null;
  message: string | null;
  finishedAt: string | null;
  operation: AutomationNoticeOperation | null;
  shareId: string | null;
}

// Each automation's latest run of its own that ended complete or as an error,
// made since the automation's switch-on or last resume (`scheduled_since`): a
// run its triggers started, never a Preview or a Run
// now, which act as the person who clicked. A canceled run is left out, since
// a pause cancels the runs after the one that tells why it paused. Each comes
// with the operation its admission refused and the share that refused it,
// when its `admission` log line names them. One query for every automation, through the runs'
// `(automation_id, finished_at)` index.
async function readLatestOwnRuns(
  querier: Querier,
  ids: string[],
): Promise<Map<string, LatestRun>> {
  let latest = new Map<string, LatestRun>();
  let values = separatedByCommas(
    ids.map((id) => addExplicitParens([param(id)]) as Expression),
  );
  let rows = (await querier([
    'SELECT ids.automation_id, r.id, r.state, r.error_reason, r.error_message,',
    'r.finished_at, l.data AS admission FROM (VALUES',
    ...values,
    ') AS ids(automation_id) CROSS JOIN LATERAL (',
    'SELECT id, state, error_reason, error_message, finished_at',
    'FROM automation_runs WHERE automation_id = ids.automation_id',
    "AND finished_at IS NOT NULL AND state IN ('complete', 'error')",
    "AND NOT dry_run AND trigger <> 'manual'",
    'AND created_at >= (SELECT scheduled_since FROM automations a',
    'WHERE a.automation_id = ids.automation_id)',
    'ORDER BY finished_at DESC, id LIMIT 1',
    ') r LEFT JOIN LATERAL (',
    'SELECT data FROM automation_run_log',
    "WHERE run_id = r.id AND kind = 'admission'",
    'ORDER BY seq DESC LIMIT 1',
    ') l ON TRUE',
  ] as Expression)) as {
    automation_id: string;
    id: string;
    state: 'complete' | 'error';
    error_reason: string | null;
    error_message: string | null;
    finished_at: unknown;
    admission: unknown;
  }[];
  for (let row of rows) {
    let admission = admissionData(row.admission);
    latest.set(row.automation_id, {
      runId: row.id,
      state: row.state,
      reason: row.state === 'error' ? row.error_reason : null,
      message: row.state === 'error' ? row.error_message : null,
      finishedAt: iso(row.finished_at),
      operation: refusedOperation(admission),
      shareId: refusedShare(admission),
    });
  }
  return latest;
}

// An `admission` log line's `data`, as an object.
function admissionData(data: unknown): Record<string, unknown> | undefined {
  let parsed = typeof data === 'string' ? safeParse(data) : data;
  return parsed && typeof parsed === 'object'
    ? (parsed as Record<string, unknown>)
    : undefined;
}

// The operation an `admission` log line says was refused, from its `data`:
// `operation`, and the type it is declared on, `targetModule` and
// `targetName`.
function refusedOperation(
  data: Record<string, unknown> | undefined,
): AutomationNoticeOperation | null {
  if (!data) {
    return null;
  }
  let { operation, targetModule, targetName } = data;
  if (
    typeof operation !== 'string' ||
    typeof targetModule !== 'string' ||
    typeof targetName !== 'string'
  ) {
    return null;
  }
  return { name: operation, module: targetModule, typeName: targetName };
}

// The share an `admission` log line says refused the run, from its `data`:
// `shareId`.
function refusedShare(
  data: Record<string, unknown> | undefined,
): string | null {
  return typeof data?.shareId === 'string' ? data.shareId : null;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  let date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

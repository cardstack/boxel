import { getComponent, type CardContext, type CreateCardFn } from './card-api';
import { isLiveRender } from './render-context';
import { now } from './helpers/clock';
import {
  AUTOMATION_FILE_LIMIT,
  AUTOMATION_FOLDER_FILE_LIMIT,
  ensureTrailingSlash,
  realmConfigCardURL,
  rri,
  subscribeToRealm,
  type ResolvedCodeRef,
  type ToolContext,
} from '@cardstack/runtime-common';
import type {
  AutomationListDocument,
  AutomationSummaryResource,
} from '@cardstack/runtime-common/automation-list';
import type { AutomationNotice } from '@cardstack/runtime-common/automation-notices';
import type {
  AutomationReaderListDocument,
  AutomationReaderResource,
} from '@cardstack/runtime-common/automation-reader-list';
import { cn, eq } from '@cardstack/boxel-ui/helpers';
import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { Chip } from '@cardstack/pretui/components/chip';
import { EmptyState } from '@cardstack/pretui/components/empty-state';
import { Field } from '@cardstack/pretui/components/field';
import { FormatDate } from '@cardstack/pretui/components/format-date';
import { Item } from '@cardstack/pretui/components/item';
import { List } from '@cardstack/pretui/components/list';
import { Pagination } from '@cardstack/pretui/components/pagination';
import { FilterChips } from '@cardstack/pretui/components/filter-chips';
import {
  LayoutControl,
  type LayoutControlChoice,
  type LayoutControlForm,
} from '@cardstack/pretui/components/layout-control';
import { Select } from '@cardstack/pretui/components/select';
import { Spinner } from '@cardstack/pretui/components/spinner';
import ArrowUpDownIcon from '@cardstack/boxel-icons/arrow-up-down';
import CalendarClockIcon from '@cardstack/boxel-icons/calendar-clock';
import PlusIcon from '@cardstack/boxel-icons/plus';
import AuthedFetchTool from '@cardstack/boxel-host/tools/authed-fetch';
import ListWaitingAutomationApprovalsTool from '@cardstack/boxel-host/tools/list-waiting-automation-approvals';
import OpenSecureWindowTool from '@cardstack/boxel-host/tools/open-secure-window';
import ShowCardTool from '@cardstack/boxel-host/tools/show-card';
import { concat, fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { schedule } from '@ember/runloop';
import type Owner from '@ember/owner';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { restartableTask, task, timeout } from 'ember-concurrency';
import { modifier } from 'ember-modifier';
import { provide } from 'ember-provide-consume-context';

// The automations console: the realm config's Automations section, every
// automation in the realm for the realm's direct writers. It reads the
// realm's `_automations` route, which answers only a direct writer, and reads
// it again on each `job` and `automation` realm event, which reach only
// direct writers too, and on each index event, since a card edit changes the
// triggers and an added card adds an automation.

export type Automation = AutomationSummaryResource;
type Tone = 'neutral' | 'success' | 'warning' | 'info';

// The route's path, as `AUTOMATION_LIST_PATH` in runtime-common's
// `automation-list.ts` names it. That module reads the database, so the card
// imports its types alone.
const AUTOMATION_LIST_PATH = '_automations';
// The automations in other realms that read the realm, as
// `AUTOMATION_READER_LIST_PATH` in runtime-common's `automation-reader-list.ts`
// names the route.
const AUTOMATION_READER_LIST_PATH = '_automations-reading';

// The catalog's Automation type, as `automationRef` in runtime-common's
// `automation-declaration.ts` names it.
const AUTOMATION_TYPE: ResolvedCodeRef = {
  module: rri('@cardstack/catalog/automation/automation'),
  name: 'Automation',
};

// Provided to everything the console lists, as `true`, so an automation's own
// views can tell they already show in the console and leave out the way into
// the console.
export const AutomationsConsoleContextName = 'automations-console-context';

// The automation `showAutomationInConsole` asks the realm's next console to
// reveal. Only a console that mounts after the request takes it, once, as the
// console mounts: consoles already open, including ones buried in a stack,
// never see it, so the config card the request opens is the one that reveals
// the automation. Plain state rather than tracked, since nothing re-renders
// when it changes.
//
// A request lasts `CONSOLE_REQUEST_LIFETIME_MS`. A ShowCard call that opens
// no console (in code mode the tool previews the card rather than stacking
// it) leaves its request untaken, and the lifetime keeps that leftover from
// marking a console opened later for another reason. The opened config card
// mounts its console within seconds, well inside the lifetime.
const CONSOLE_REQUEST_LIFETIME_MS = 30_000;
let consoleRequest:
  | { realm: string; automation: string; expires: number }
  | undefined;

function takeConsoleRequest(realm: string | undefined): string | undefined {
  let request = consoleRequest;
  if (!realm || !request || request.realm !== ensureTrailingSlash(realm)) {
    return undefined;
  }
  consoleRequest = undefined;
  return now() <= request.expires ? request.automation : undefined;
}

// Opens the realm's config card on its Automations section with the given
// automation's row in view and marked, so the automation's own card leads
// to the console that lists the automation. `realm` is the realm's URL and
// `automation` the automation card's id.
export async function showAutomationInConsole(
  toolContext: ToolContext,
  realm: string,
  automation: string,
): Promise<void> {
  let request = {
    realm: ensureTrailingSlash(realm),
    automation,
    expires: now() + CONSOLE_REQUEST_LIFETIME_MS,
  };
  consoleRequest = request;
  try {
    await new ShowCardTool(toolContext).execute({
      cardId: realmConfigCardURL(new URL(request.realm)).href,
      format: 'isolated',
      // A config card already on top of the stack opens fresh too, so a
      // console mounts to take the request.
      reopen: true,
    });
  } catch (error) {
    // The config card mounts its console once the card loads, after the tool
    // returns, and that console takes the request. A config card that never
    // opened mounts no console, so its request is dropped here rather than
    // surfacing in a console opened later for another reason.
    if (consoleRequest === request) {
      consoleRequest = undefined;
    }
    throw error;
  }
}

// A card with no name reads by the last segment of the card's URL.
export function automationTitle(automation: Automation): string {
  let { title } = automation.attributes;
  if (title) {
    return title;
  }
  let path = new URL(automation.id).pathname.replace(/\/$/, '');
  return decodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
}

interface StateLook {
  label: string;
  tone: Tone;
  // A running automation's chip shows a spinner in place of the dot.
  dot: boolean;
}

// Whether Boxel goes on running the automation's runs: active, or done with
// the run of its last slot still going, since the tick marks the automation
// done in the pass that starts that run.
function runsGoOn(automation: Automation) {
  let { attributes } = automation;
  return (
    attributes.switchedOn &&
    (attributes.state === 'active' || attributes.state === 'done')
  );
}

// The automation's run in progress, when the run is between passes on
// batched AI (waiting for the batched AI, or resuming with its next pass
// queued) and the automation's state has nothing more pressing to say. A
// pause or a wait for key approval holds a waiting run too, so the
// automation's state says why. Waiting for credits doesn't hold the run, but
// the payer has to add credits for the run's next pass to go on, so the
// chip says that.
function runWaitingForBatchedAI(automation: Automation) {
  let { currentRun } = automation.attributes;
  return currentRun?.waiting && runsGoOn(automation) ? currentRun : undefined;
}

// The automation's state as a chip. A running run reads as Running whatever
// the row's state, and a run between passes on batched AI reads as Waiting
// for batched AI, or as Resuming once its next pass is
// queued, while the automation is on, since the run is what a viewer
// watches.
export function automationStateLook(automation: Automation): StateLook {
  let { attributes } = automation;
  let betweenPasses = runWaitingForBatchedAI(automation);
  if (betweenPasses) {
    return betweenPasses.goingOn
      ? { label: 'Resuming', tone: 'info', dot: true }
      : { label: 'Waiting for batched AI', tone: 'info', dot: true };
  }
  if (attributes.currentRun && !attributes.currentRun.waiting) {
    return { label: 'Running', tone: 'info', dot: false };
  }
  if (!attributes.switchedOn) {
    return { label: 'Off', tone: 'neutral', dot: true };
  }
  switch (attributes.state) {
    case 'paused':
      return { label: 'Paused', tone: 'warning', dot: true };
    case 'waiting-for-credits':
      return { label: 'Waiting for credits', tone: 'warning', dot: true };
    case 'waiting-for-key-approval':
      return { label: 'Waiting for key approval', tone: 'warning', dot: true };
    case 'done':
      return { label: 'Done', tone: 'neutral', dot: true };
    default:
      return { label: 'On', tone: 'success', dot: true };
  }
}

// Why Boxel paused the automation, by the reason the server records.
const PAUSED_BECAUSE: Record<string, string> = {
  requested: 'A person who edits this workspace paused the automation.',
  'caps-raised':
    'Boxel paused the automation because someone raised a limit above what the payer agreed to pay for.',
  'batched-ai-enabled':
    'Boxel paused the automation because someone turned on batched AI after the payer agreed to the limits.',
  'webhook-changed':
    'Boxel paused the automation because a trigger names an incoming webhook the payer didn’t agree to.',
  'webhook-owner-lost-access':
    'Boxel paused the automation because the person who made a trigger’s incoming webhook is no longer a realm administrator.',
  'payer-lost-access':
    'Boxel paused the automation because the payer’s account can no longer pay for runs.',
  'realms-changed':
    'Boxel paused the automation because someone added a workspace to the automation, or set a workspace to Read and write, without the payer’s agreement.',
  'realm-access-lost':
    'Boxel paused the automation because the payer is no longer a realm administrator of a workspace the automation reads or writes.',
  'read-realm-archived':
    'Boxel paused the automation because someone archived a workspace the automation reads or writes.',
  'read-realm-deleted':
    'Boxel paused the automation because someone deleted a workspace the automation reads or writes.',
  'realm-archived':
    'Boxel paused the automation because someone archived this workspace.',
  'repeated-failures':
    'Boxel paused the automation after the automation’s runs failed several times in a row.',
  'too-many-files': `Boxel paused the automation because the automation’s runs created too many files. An automation can keep up to ${AUTOMATION_FOLDER_FILE_LIMIT.toLocaleString('en-US')} files in one folder, and ${AUTOMATION_FILE_LIMIT.toLocaleString('en-US')} files in all.`,
  'invalid-declaration':
    'Boxel paused the automation because the automation’s settings have problems.',
};

// Why Boxel paused the automation, in a few words for a line under the
// automation's name, such as the console's row for it.
const PAUSED_SHORT: Record<string, string> = {
  requested: 'Paused by a realm administrator',
  'caps-raised': 'Paused: a limit went above what the payer agreed to',
  'batched-ai-enabled':
    'Paused: batched AI is on, which the payer didn’t agree to',
  'webhook-changed':
    'Paused: a trigger names a webhook the payer didn’t agree to',
  'webhook-owner-lost-access':
    'Paused: the maker of a trigger’s webhook is no longer a realm administrator',
  'payer-lost-access': 'Paused: the payer’s account can no longer pay for runs',
  'realms-changed':
    'Paused: the payer didn’t agree to a workspace the automation reads or writes',
  'realm-access-lost':
    'Paused: the payer no longer administers a workspace the automation reads or writes',
  'read-realm-archived':
    'Paused: someone archived a workspace the automation reads or writes',
  'read-realm-deleted':
    'Paused: someone deleted a workspace the automation reads or writes',
  'realm-archived': 'Paused: someone archived this workspace',
  'repeated-failures': 'Paused: the runs failed several times in a row',
  'too-many-files': 'Paused: the runs created too many files',
  'invalid-declaration': 'Paused: the automation’s settings have problems',
};

// The pauses about a workspace the runs read or write, which name that workspace when
// the pause recorded it.
function readRealmPause(
  reason: string | null,
  realms: readonly string[] | undefined,
): { because: string; short: string } | undefined {
  if (!realms?.length) {
    return undefined;
  }
  let named = workspaceList(realms);
  switch (reason) {
    case 'realm-access-lost':
      return {
        because: `Boxel paused the automation because the payer is no longer a realm administrator of ${named}, which the automation reads or writes.`,
        short: `Paused: the payer no longer administers ${named}`,
      };
    case 'read-realm-archived':
      return {
        because: `Boxel paused the automation because someone archived ${named}, which the automation reads or writes.`,
        short: `Paused: someone archived ${named}`,
      };
    case 'read-realm-deleted':
      return {
        because: `Boxel paused the automation because someone deleted ${named}, which the automation reads or writes.`,
        short: `Paused: someone deleted ${named}`,
      };
    default:
      return undefined;
  }
}

// Workspaces in a sentence: “A”, “A and B”, “A, B and C”.
function workspaceList(realms: readonly string[]): string {
  return realms.length === 1
    ? realms[0]!
    : `${realms.slice(0, -1).join(', ')} and ${realms[realms.length - 1]}`;
}

// A sentence, after a space, naming the folder where the automation created the
// most files, so the payer knows where to delete, or '' when the notice names
// none.
function fullestFolder({ folder }: AutomationNotice): string {
  if (!folder) {
    return '';
  }
  let where = folder.path
    ? `the folder “${folder.path}”`
    : 'the workspace’s top folder';
  let workspace = folder.realm ? ` of ${workspaceList([folder.realm])}` : '';
  let files = `${folder.files.toLocaleString('en-US')} ${folder.files === 1 ? 'file' : 'files'}`;
  return ` The fullest is ${where}${workspace}, with ${files} the automation created.`;
}

// `realms` names the workspaces the runs can't read, for a pause about them.
export function automationPausedReason(
  reason: string | null,
  realms?: readonly string[],
): string {
  return (
    readRealmPause(reason, realms)?.short ??
    (reason && PAUSED_SHORT[reason]) ??
    PAUSED_SHORT.requested!
  );
}

export function pausedBecause(automation: Automation): string {
  let { pauseReason: reason, pausedRealms } = automation.attributes;
  return (
    readRealmPause(reason, pausedRealms)?.because ??
    (reason && PAUSED_BECAUSE[reason]) ??
    'A person who edits this workspace paused the automation.'
  );
}

// Why Boxel paused an automation in another workspace that reads or writes
// this one, in a few words for the automation's row in this workspace's list.
// A reason about the automation's own workspace says so, since “this
// workspace” here is the workspace the automation reads or writes.
const READER_PAUSED_SHORT: Record<string, string> = {
  requested: 'Paused by a realm administrator of the automation’s workspace',
  'webhook-owner-lost-access':
    'Paused: the maker of a trigger’s webhook is no longer a realm administrator of the automation’s workspace',
  'realm-archived': 'Paused: someone archived the automation’s workspace',
};

export function readerPausedReason(
  reason: string | null,
  realms?: readonly string[],
): string {
  return (
    readRealmPause(reason, realms)?.short ??
    (reason && READER_PAUSED_SHORT[reason]) ??
    automationPausedReason(reason)
  );
}

// What an automation notice says: what happened, in a sentence naming the
// automation, and who fixes it and how. `name` is the automation's name.
// The console lists the first sentence; the automation's own card shows both
// with the fix itself. The audience comes from the server, which decides who
// each notice is for (`automation-notices.ts` in runtime-common).
export interface AutomationNoticeText {
  happened: string;
  fix: string;
}

export function automationNoticeText(
  notice: AutomationNotice,
  name: string,
): AutomationNoticeText {
  // A pause reads as the console's own sentence for it, naming the
  // automation.
  let paused = (reason: string) =>
    (
      readRealmPause(reason, notice.realms)?.because ?? PAUSED_BECAUSE[reason]!
    ).replace('Boxel paused the automation', `Boxel paused ${name}`);
  // The workspaces a pause about the realms the runs read or write names, or words
  // for them when the notice doesn't name them.
  let named = notice.realms?.length
    ? workspaceList(notice.realms)
    : 'the workspace';
  let resume =
    'Then someone who administers this workspace and each workspace the automation reads or writes can resume the automation.';
  let operation = notice.operation
    ? `the operation “${notice.operation.name}”`
    : undefined;
  switch (notice.reason) {
    case 'repeated-failures':
      return {
        happened: paused(notice.reason),
        fix: notice.credential
          ? credentialFix(notice)
          : 'The payer should fix what the runs fail on, check the fix with a Preview, and then resume the automation.',
      };
    case 'too-many-files':
      return {
        happened: `${paused(notice.reason)}${fullestFolder(notice)}`,
        fix: 'The payer should delete files the automation created, change the automation so that the automation creates fewer files, and then resume the automation.',
      };
    case 'payer-lost-access':
      return {
        happened: paused(notice.reason),
        fix: 'A realm administrator should resume the automation and become the new payer.',
      };
    case 'caps-raised':
      return {
        happened: paused(notice.reason),
        fix: 'The payer should resume the automation to agree to the new limits.',
      };
    case 'batched-ai-enabled':
      return {
        happened: paused(notice.reason),
        fix: 'The payer should resume the automation to agree to batched AI.',
      };
    case 'webhook-changed':
      return {
        happened: paused(notice.reason),
        fix: 'The payer should resume the automation to agree to the new webhook.',
      };
    case 'realms-changed':
      return {
        happened: paused(notice.reason),
        fix: 'The payer should resume the automation to agree to the workspaces the automation reads or writes.',
      };
    case 'realm-access-lost':
      return {
        happened: paused(notice.reason),
        fix: `A realm administrator of ${named} can make the payer a realm administrator of ${named} again, or someone who edits the automation can remove ${named} from the automation. ${resume}`,
      };
    case 'read-realm-archived':
      return {
        happened: paused(notice.reason),
        fix: `A realm administrator of ${named} can restore ${named}, or someone who edits the automation can remove ${named} from the automation. ${resume}`,
      };
    case 'read-realm-deleted':
      return {
        happened: paused(notice.reason),
        fix: `Someone who edits the automation can remove ${named} from the automation. ${resume}`,
      };
    case 'webhook-owner-lost-access':
      return {
        happened: paused(notice.reason),
        fix: 'A realm administrator should point the trigger at another webhook of the workspace, and then resume the automation.',
      };
    case 'invalid-declaration':
      return {
        happened: paused(notice.reason),
        fix: 'The payer should fix each problem on the automation, and then Boxel resumes the automation.',
      };
    case 'waiting-for-key-approval':
      return {
        happened: `Boxel has paused every run of ${name} until each key’s owner approves the automation.`,
        fix: 'Each key’s owner should approve the automation, and then Boxel runs the automation once the last approval lands.',
      };
    case 'binding-not-approved':
      return {
        happened: operation
          ? `Boxel didn’t start a run of ${name} because nobody approved ${operation} for the automation.`
          : `Boxel didn’t start a run of ${name} because nobody approved one of the automation’s operations for the automation.`,
        fix: 'The payer should approve the automation, and then Boxel runs the automation once the approval lands.',
      };
    case 'binding-needs-reapproval':
      return {
        happened: operation
          ? `Boxel didn’t start a run of ${name} because ${operation} now sends a different request than the one the payer approved.`
          : `Boxel didn’t start a run of ${name} because one of the automation’s operations now sends a different request than the one the payer approved.`,
        fix: 'The payer should review the change, and then approve the automation again.',
      };
    case 'share-suspended':
      return {
        happened: operation
          ? `Boxel didn’t start a run of ${name} because the workspace’s shared key that ${operation} uses is suspended.`
          : `Boxel didn’t start a run of ${name} because a shared key of the workspace that the automation uses is suspended.`,
        fix: 'A realm administrator should replace the shared key with another key, or resume the shared key when a realm administrator suspended the shared key.',
      };
    case 'key-approval-ended':
      return {
        happened: operation
          ? `Boxel didn’t start a run of ${name} because the approval of a key that ${operation} needs has ended.`
          : `Boxel didn’t start a run of ${name} because the approval of a key that the automation needs has ended.`,
        fix: 'The key’s owner should approve the automation again.',
      };
    case 'waiting-for-credits':
      return {
        happened: `A run of ${name} didn’t start because the payer’s available credits were below one run’s minimum balance. Available credits are the payer’s balance less what the payer’s automation runs in flight, unsettled batched AI and uncharged file traffic hold.`,
        fix: 'Boxel checks the payer’s available credits again each minute, and the automation runs again once they cover a run. The payer can add credits.',
      };
    case 'credential-rejected':
      return {
        happened: credentialHappened(notice, name),
        fix: credentialFix(notice),
      };
  }
}

function credentialHappened(notice: AutomationNotice, name: string): string {
  let credential = notice.credential;
  switch (credential?.kind) {
    case 'reconnect':
      return credential.cause === 'app-replaced'
        ? `A run of ${name} ended because a realm administrator replaced the workspace’s shared app after the payer connected the account.`
        : `A run of ${name} ended because the service refused the payer’s connection.`;
    case 'connect-again':
      return credential.cause === 'share-holds-no-app'
        ? `A run of ${name} ended because a realm administrator replaced the workspace’s shared app with a shared key that isn’t a sign-in app for the same service.`
        : `A run of ${name} ended because the app that the payer’s connection signed in through no longer exists.`;
    case 'fix-client':
      return `A run of ${name} ended because the app that the connection signs in through is broken.`;
    case 'fix-share':
      return `A run of ${name} ended because the service refused the workspace’s shared key.`;
    default:
      return `A run of ${name} ended because the service refused the payer’s connection.`;
  }
}

// Who fixes a rejected credential, and how.
function credentialFix(notice: AutomationNotice): string {
  let credential = notice.credential;
  switch (credential?.kind) {
    case 'reconnect':
      return credential.cause === 'app-replaced'
        ? 'The payer should reconnect the account through the workspace’s shared app.'
        : 'The payer should reconnect the account.';
    case 'connect-again':
      return credential.cause === 'share-holds-no-app'
        ? 'The payer should connect the account again through another sign-in app for the service, and then approve the automation for the new connection.'
        : 'The payer should connect the account again through an app that exists.';
    case 'fix-client':
      return 'The app’s owner should replace the app’s secret.';
    case 'fix-share':
      return 'A realm administrator should replace the shared key with another key, or resume the shared key when a realm administrator suspended the shared key.';
    default:
      return 'The payer should reconnect the account.';
  }
}

// Where a run in progress is: the milestone the script last reported, with
// the last task the script reported inside the milestone, the milestone a
// run waits for batched AI in or resumes in after batched AI, or, once the
// script is over, the commit.
export function runningText(automation: Automation): string | undefined {
  let waiting = runWaitingForBatchedAI(automation);
  if (waiting?.goingOn) {
    return waiting.milestone
      ? `Resuming in “${waiting.milestone}”`
      : 'Resuming';
  }
  if (waiting) {
    return waiting.milestone
      ? `Waiting for batched AI in “${waiting.milestone}”`
      : 'Waiting for batched AI';
  }
  let run = automation.attributes.currentRun;
  if (!run || run.waiting) {
    return undefined;
  }
  if (run.committing) {
    return 'Saving the script’s changes';
  }
  if (!run.milestone) {
    return 'Running, before the first milestone';
  }
  let task = run.task ? ` — ${run.task}` : '';
  return `Running “${run.milestone}”${task}`;
}

// What a row says under the automation's name when the automation's card
// doesn't load.
function glanceText(automation: Automation): string | undefined {
  let { attributes } = automation;
  let running = runningText(automation);
  if (running) {
    return running;
  }
  if (!attributes.switchedOn) {
    return 'Nobody has turned the automation on';
  }
  switch (attributes.state) {
    case 'paused':
      return pausedBecause(automation);
    case 'waiting-for-credits':
      return 'A run didn’t start because the payer’s available credits were below the run’s minimum balance; Boxel checks again each minute';
    case 'waiting-for-key-approval':
      return 'Boxel has paused every run until someone approves the automation’s use of each key';
    case 'done':
      return 'No runs left on any trigger';
    default:
      return attributes.nextRun ? undefined : 'No scheduled run';
  }
}

// The console's filters, by what the realm's list says of each automation.
type AutomationShow = 'all' | 'running' | 'attention' | 'paused' | 'failed';

function automationShows(
  show: AutomationShow,
  automation: Automation,
): boolean {
  let { attributes } = automation;
  switch (show) {
    case 'running':
      return Boolean(attributes.currentRun);
    case 'attention':
      return Boolean(attributes.notice?.forViewer);
    case 'paused':
      return attributes.switchedOn && attributes.state === 'paused';
    case 'failed':
      return attributes.lastResult === 'error';
    default:
      return true;
  }
}

// The console's orders. Ties keep the realm's own order, by name.
type AutomationSort = 'ran' | 'next' | 'changed';

const AUTOMATION_SORTS: {
  value: AutomationSort;
  label: string;
  phrase: string;
}[] = [
  {
    value: 'ran',
    label: 'Most recently run',
    phrase: 'most recently run first',
  },
  {
    value: 'next',
    label: 'Soonest next run',
    phrase: 'soonest next run first',
  },
  {
    value: 'changed',
    label: 'Most recently changed',
    phrase: 'most recently changed first',
  },
];

// When the automation's latest run started, or the last run finished, as
// epoch ms, for Most recently run.
function lastRunAt(automation: Automation): number {
  let { currentRun, lastFinishedAt } = automation.attributes;
  let at = Date.parse(currentRun?.startedAt ?? lastFinishedAt ?? '');
  return Number.isFinite(at) ? at : -Infinity;
}

// The next run as one instant, so automations in different time zones sort
// against each other; an automation with no run due sorts last.
function nextRunAt(automation: Automation): number {
  let { switchedOn, state, nextRun } = automation.attributes;
  let at = switchedOn && state === 'active' ? Date.parse(nextRun ?? '') : NaN;
  return Number.isFinite(at) ? at : Infinity;
}

function lastChangedAt(automation: Automation): number {
  let at = Date.parse(automation.attributes.lastChangedAt ?? '');
  return Number.isFinite(at) ? at : -Infinity;
}

function sortAutomations(
  automations: Automation[],
  sort: AutomationSort,
): Automation[] {
  let order = new Map(automations.map((a, i) => [a.id, i]));
  let tie = (a: Automation, b: Automation) =>
    order.get(a.id)! - order.get(b.id)!;
  let by: (a: Automation, b: Automation) => number =
    sort === 'next'
      ? (a, b) => nextRunAt(a) - nextRunAt(b)
      : sort === 'changed'
        ? (a, b) => lastChangedAt(b) - lastChangedAt(a)
        : (a, b) => lastRunAt(b) - lastRunAt(a);
  // Two infinities of the same sign subtract to NaN, which reads as a tie.
  return [...automations].sort((a, b) => by(a, b) || tie(a, b));
}

// The forms Show and Sort take as the section narrows, richest first, with
// each form's starting width in rem; the row measures the real widths.
const SHOW_FORMS: LayoutControlForm[] = [
  { name: 'chips', minWidth: 32 },
  { name: 'few', minWidth: 24 },
  { name: 'fewest', minWidth: 9 },
  { name: 'menu', minWidth: 0 },
];
const SORT_FORMS: LayoutControlForm[] = [
  { name: 'labeled', minWidth: 16.5 },
  { name: 'plain', minWidth: 13 },
  { name: 'icon', minWidth: 2.5 },
  { name: 'menu', minWidth: 0 },
];

// How many automations the console lists on a page.
const AUTOMATION_PAGE_SIZE = 10;

interface AutomationsFrameSignature {
  Args: { format: 'edit' | 'isolated' | undefined };
  Blocks: { action: []; default: [] };
}

// The section as one of the config card's field rows, or as one of its
// sections, around the same body, with the section's action (New automation)
// leading the body in a field row and beside the title in a section.
class AutomationsFrame extends GlimmerComponent<AutomationsFrameSignature> {
  <template>
    {{#if (eq @format 'edit')}}
      {{! The body is a list rather than one control, so the label is a span
          the body names itself by, and sits level with the body's first
          line. }}
      <Field
        class='field'
        @label='Automations'
        @icon={{CalendarClockIcon}}
        @orientation='horizontal'
        @labelTag='span'
        @reserveMessage={{false}}
        data-test-field='automations'
      >
        <:default as |_controlId _messageId labelId|>
          <div class='field-body' role='group' aria-labelledby={{labelId}}>
            <div class='field-action'>{{yield to='action'}}</div>
            {{yield}}
          </div>
        </:default>
      </Field>
    {{else}}
      <header class='header'>
        <h2 class='section-title'>Automations</h2>
        {{yield to='action'}}
      </header>
      {{yield}}
    {{/if}}
    <style scoped>
      /* The row lines up with the config card's other field rows, which
         the edit scaffold draws: their content starts one outline width past
         the label column, and their labels set in the body size. */
      .field {
        --pretui-field-label-offset: 0;
        --pretui-field-column-gap: var(--boxel-outline-width);
        --boxel-ui-label-font-size: var(--boxel-body-font-size);
        --boxel-ui-label-line-height: 1.1;
        --boxel-ui-label-letter-spacing: var(--boxel-lsp-xs);
      }
      .field-body {
        display: grid;
        gap: var(--boxel-sp-xs);
      }
      /* Whitespace-only text never counts as empty, so "holds no element"
         is the test for an action cell with no action in it. */
      .field-action:not(:has(*)) {
        display: none;
      }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--boxel-sp-xs);
      }
      .section-title {
        font-weight: 600;
        font-size: var(--boxel-font-size);
        margin: 0;
      }
    </style>
  </template>
}

interface RealmAutomationsSignature {
  Args: {
    // The realm's URL.
    realm: string | undefined;
    context: CardContext | undefined;
    // The stack's `createCard`, which makes a card in the store and opens it
    // in the stack the realm config is in. Without one, there's no New
    // automation button.
    createCard?: CreateCardFn;
    // The section as one of the config card's field rows (`edit`), or as one
    // of its sections (`isolated`, the default).
    format?: 'edit' | 'isolated';
    // Takes the automations with a notice for the viewer, in the list's
    // order, each time the section reads the list, so the view around the
    // section lists the notices itself from the section's own read. The
    // section then leaves out its own list of those notices, and marks each
    // such automation's row.
    onNotices?: (noticed: Automation[]) => void;
    // A request from the view around the section to reveal an automation:
    // the section scrolls the automation's row into view, moves the list's
    // focus to the row, and marks the row. Each request is a fresh object, so
    // asking twice for the same automation reveals the automation twice.
    revealRequest?: RevealRequest;
  };
}

export interface RevealRequest {
  // The automation card's id.
  automation: string;
}

// The realm config's Automations section, the automations console: each
// automation as the Automation card's fitted view, which shows its state,
// triggers, next run in the viewer's own time, last result, the milestone a
// running automation is in, its payer, and its limits against what it spent,
// with a button that makes a new automation. The section stays empty until
// the realm answers, and stays empty for a viewer who isn't a direct writer
// of the realm.
export default class RealmAutomations extends GlimmerComponent<RealmAutomationsSignature> {
  @tracked private visible = false;
  @tracked private automations: Automation[] = [];
  // The automations whose cards live in other workspaces and whose runs read
  // this realm (ADR 026 §1.6).
  @tracked private readers: AutomationReaderResource[] = [];
  // Whether the last read of those automations failed, so the section says
  // so rather than that no automation reads the realm.
  @tracked private readersFailed = false;
  @tracked private loadFailed = false;
  @tracked private createFailed = false;
  // The automations waiting for the viewer's key approval, grouped into one
  // approval with what changed since the viewer last approved them and the
  // code the approve page shows (ADR 039), rather than one notice each.
  @tracked private waiting: WaitingApprovals | undefined;
  // The automation an automation card opened the console on, which the
  // console marks until someone opens another automation from the list.
  @tracked private focused: string | undefined;
  // The automation to scroll into view, until the console has listed the
  // automation and scrolled the automation's row into view: the one an
  // automation card opened the console on, or the one a notice's Show asked
  // for.
  @tracked private toReveal: string | undefined;
  @tracked private show: AutomationShow = 'all';
  @tracked private sort: AutomationSort = 'ran';
  @tracked private page = 1;
  // The ids of the automations Show lists, in the order the reader last saw
  // them sorted. The list is read again on every run event, and Most
  // recently run moves an automation to the top when its run starts, so
  // once the reader pages past the first page the section keeps this order
  // until the reader changes Sort or Show or goes back to the first page.
  // Otherwise a row could move onto a page the reader already read, and
  // paging forward would skip it or show another row twice.
  @tracked private heldOrder: string[] = [];

  // The last reveal request the section took, so a re-render never takes
  // the same request again.
  private takenRevealRequest: RevealRequest | undefined;

  constructor(owner: Owner, args: RealmAutomationsSignature['Args']) {
    super(owner, args);
    this.toReveal = takeConsoleRequest(args.realm);
  }

  @provide(AutomationsConsoleContextName)
  get inConsole(): boolean {
    return true;
  }

  private get toolContext() {
    return this.args.context?.toolContext;
  }

  private follow = modifier((element, [realm]: [string | undefined]) => {
    if (!realm || !isLiveRender(element)) {
      return;
    }
    this.load.perform(realm);
    let unsubscribe = subscribeToRealm(realm, (event) => {
      if (
        event.eventName === 'job' ||
        event.eventName === 'automation' ||
        event.eventName === 'index'
      ) {
        this.load.perform(realm, { settle: true });
      }
    });
    return () => unsubscribe();
  });

  private load = restartableTask(
    async (realm: string, { settle = false }: { settle?: boolean } = {}) => {
      let toolContext = this.toolContext;
      if (!toolContext) {
        return;
      }
      if (settle) {
        // A run sends several events in quick succession (it starts, is
        // admitted, reaches each milestone), so a burst reads the list once.
        await timeout(250);
      }
      try {
        let fetchTool = new AuthedFetchTool(toolContext);
        let [result, readers] = await Promise.all([
          fetchTool.execute({
            url: `${realm}${AUTOMATION_LIST_PATH}`,
            acceptHeader: 'application/json',
          }),
          fetchTool.execute({
            url: `${realm}${AUTOMATION_READER_LIST_PATH}`,
            acceptHeader: 'application/json',
          }),
        ]);
        if (result.ok) {
          let document = result.body as AutomationListDocument;
          // The route lists nothing to a viewer who isn't a direct writer,
          // and says so, so that viewer sees no section.
          this.visible = document?.meta?.directWriter === true;
          this.automations = this.visible ? [...(document?.data ?? [])] : [];
          this.holdOrder();
          this.readers =
            this.visible && readers.ok
              ? [
                  ...((readers.body as AutomationReaderListDocument)?.data ??
                    []),
                ]
              : [];
          this.readersFailed = this.visible && !readers.ok;
          this.loadFailed = false;
          this.waiting = await this.readWaiting(realm);
          this.args.onNotices?.(this.forViewer);
        } else if (result.status === 401 || result.status === 403) {
          this.visible = false;
          this.automations = [];
          this.readers = [];
          this.loadFailed = false;
          this.args.onNotices?.(this.forViewer);
        } else {
          // A failed read says so with a way to try again, but only in a
          // section already showing: until the realm says the viewer is a
          // direct writer, the viewer sees no section at all.
          this.loadFailed = true;
        }
      } catch {
        this.loadFailed = true;
      }
    },
  );

  // The automations waiting for the viewer's key approval, when any listed
  // automation waits for a key approval at all. A failed read leaves each
  // automation's own notice to say it waits.
  private async readWaiting(realm: string) {
    let toolContext = this.toolContext;
    if (
      !toolContext ||
      !this.automations.some(
        (automation) =>
          automation.attributes.state === 'waiting-for-key-approval',
      )
    ) {
      return undefined;
    }
    try {
      let result = await new ListWaitingAutomationApprovalsTool(
        toolContext,
      ).execute({ realm });
      return result.visible && result.automations.length > 0
        ? {
            automations: result.automations.map(
              (a: { id: string; title?: string }) => ({
                id: a.id,
                title: a.title,
              }),
            ),
            changes: [...result.changes],
            code: result.code,
          }
        : undefined;
    } catch {
      return undefined;
    }
  }

  // Opens the approve page once for every automation waiting on the viewer.
  // The page alone records the approval; the section reads the automations
  // again from the events the approval sends.
  private reviewWaiting = task(async () => {
    let toolContext = this.toolContext;
    let waiting = this.waiting;
    if (!toolContext || !waiting) {
      return;
    }
    await new OpenSecureWindowTool(toolContext).execute({
      mode: 'approve',
      automations: waiting.automations.map((a) => a.id),
      reason: `Approve ${waiting.automations.length === 1 ? 'an automation' : `${waiting.automations.length} automations`} from Workspace settings`,
    });
  });

  private openWaitingApproval = () => {
    this.reviewWaiting.perform();
  };

  // Makes a new automation in the realm through the store, with no round
  // trip through the realm's index, and opens it in its edit view in the
  // realm config's own stack. The edit view fills the limits a new automation
  // starts with, and the person names it and writes its script and triggers
  // there.
  private createAutomation = task(async () => {
    let realm = this.args.realm;
    if (!realm || !this.args.createCard) {
      return;
    }
    this.createFailed = false;
    try {
      await this.args.createCard(AUTOMATION_TYPE, undefined, {
        realmURL: new URL(realm),
        cardModeAfterCreation: 'edit',
      });
    } catch {
      this.createFailed = true;
    }
  });

  private newAutomation = () => {
    this.createAutomation.perform();
  };

  private retryLoad = () => {
    if (this.args.realm) {
      this.load.perform(this.args.realm);
    }
  };

  private rowLabel = (automation: Automation) => automationTitle(automation);

  private get showOptions() {
    let count = (show: AutomationShow) =>
      this.automations.filter((a) => automationShows(show, a)).length;
    return [
      { value: 'all', label: 'All', count: this.automations.length },
      { value: 'running', label: 'Running now', count: count('running') },
      {
        value: 'attention',
        label: 'Needs attention',
        count: count('attention'),
      },
      { value: 'paused', label: 'Paused', count: count('paused') },
      { value: 'failed', label: 'Failed', count: count('failed') },
    ];
  }

  private get sortOptions() {
    return AUTOMATION_SORTS.map(({ value, label }) => ({ value, label }));
  }

  // Show and Sort as the row's ⋯ menu lists them once they fold into it.
  private get showChoices(): LayoutControlChoice[] {
    return this.showOptions.map(({ value, label, count }) => ({
      label: `${label} (${count})`,
      value,
      group: 'show',
      checked: this.show === value,
      onSelect: () => this.setShow(value),
    }));
  }

  private get sortChoices(): LayoutControlChoice[] {
    return AUTOMATION_SORTS.map(({ value, label }) => ({
      label,
      value,
      group: 'sort',
      checked: this.sort === value,
      onSelect: () => this.setSort(value),
    }));
  }

  // The automations Show lists, in the order the reader last saw them.
  private get matches(): Automation[] {
    let byId = new Map(this.automations.map((a) => [a.id, a]));
    return this.heldOrder.flatMap((id) => byId.get(id) ?? []);
  }

  // The ids of the automations Show lists, in the chosen order.
  private get sortedIds(): string[] {
    return sortAutomations(
      this.automations.filter((a) => automationShows(this.show, a)),
      this.sort,
    ).map((a) => a.id);
  }

  // Sorts the automations again, for a reader who changed Sort or Show or
  // went back to the first page.
  private resort() {
    this.heldOrder = this.sortedIds;
  }

  // After a read, keeps the order the reader saw on a later page: an
  // automation Show no longer lists drops out, and one it lists now for the
  // first time goes after the others. On the first page, or when the list
  // fits on one page, no row can move onto a page the reader already read,
  // so the list is sorted again instead, and the order the reader pages
  // forward from is the one the first page showed last.
  private holdOrder() {
    let sorted = this.sortedIds;
    if (sorted.length <= AUTOMATION_PAGE_SIZE || this.currentPage === 1) {
      this.heldOrder = sorted;
      return;
    }
    let listed = new Set(sorted);
    let kept = this.heldOrder.filter((id) => listed.has(id));
    let seen = new Set(kept);
    this.heldOrder = [...kept, ...sorted.filter((id) => !seen.has(id))];
  }

  private get pages(): number {
    return Math.max(1, Math.ceil(this.matches.length / AUTOMATION_PAGE_SIZE));
  }

  // The page showing: the one holding the automation to reveal, while there
  // is one, so the row the reveal scrolls to is listed.
  private get currentPage(): number {
    let index = this.toReveal
      ? this.matches.findIndex((a) => a.id === this.toReveal)
      : -1;
    if (index >= 0) {
      return Math.floor(index / AUTOMATION_PAGE_SIZE) + 1;
    }
    return Math.min(this.page, this.pages);
  }

  private get pageItems(): Automation[] {
    let start = (this.currentPage - 1) * AUTOMATION_PAGE_SIZE;
    return this.matches.slice(start, start + AUTOMATION_PAGE_SIZE);
  }

  private get paged(): boolean {
    return this.pages > 1;
  }

  // A filter that matches nothing offers Clear filter in its empty state
  // instead.
  private get filtering(): boolean {
    return this.show !== 'all' && this.matches.length > 0;
  }

  private get rangeLabel(): string {
    let n = this.matches.length;
    if (!n) {
      return '0 automations';
    }
    if (n === 1) {
      return '1 automation';
    }
    let start = (this.currentPage - 1) * AUTOMATION_PAGE_SIZE + 1;
    let end = Math.min(n, start + AUTOMATION_PAGE_SIZE - 1);
    let phrase = AUTOMATION_SORTS.find((s) => s.value === this.sort)!.phrase;
    return `${start}–${end} of ${n}, ${phrase}`;
  }

  private setShow = (value: string) => {
    this.show = (value || 'all') as AutomationShow;
    this.page = 1;
    this.resort();
  };

  private setSort = (value: string) => {
    this.sort = (value || 'ran') as AutomationSort;
    this.page = 1;
    this.resort();
  };

  private setPage = (page: number) => {
    this.page = page;
    if (page === 1) {
      this.resort();
    }
  };

  private clearFilter = () => {
    this.show = 'all';
    this.page = 1;
    this.resort();
  };

  // Shows every automation before revealing one, so no filter hides the
  // automation's row.
  private revealAutomation(automation: string) {
    if (
      !this.matches.some((a) => a.id === automation) &&
      this.automations.some((a) => a.id === automation)
    ) {
      this.show = 'all';
      this.resort();
    }
    this.toReveal = automation;
  }

  // A click on an automation, or Enter on its row, opens the automation's
  // card in its isolated view.
  private openAutomation = (automation: Automation) => {
    if (this.focused !== automation.id) {
      this.focused = undefined;
    }
    this.openCard.perform(automation.id);
  };

  private isFocused = (automation: Automation) =>
    this.focused === automation.id;

  // The listed automations with a notice for the viewer, in the list's order,
  // as the view around the section lists them at its top.
  private get forViewer(): Automation[] {
    return this.automations.filter(
      (automation) => automation.attributes.notice?.forViewer,
    );
  }

  // The notices the section lists itself. One waiting for the viewer's key
  // approval is in the grouped approval instead.
  private get noticed(): Automation[] {
    let grouped = new Set(this.waiting?.automations.map((a) => a.id) ?? []);
    return this.forViewer.filter(
      (automation) =>
        !(
          automation.attributes.notice?.reason === 'waiting-for-key-approval' &&
          grouped.has(automation.id)
        ),
    );
  }

  // Whether the section lists the notices for the viewer itself: only when
  // some automation needs the viewer and no view around the section takes
  // the notices.
  private get listsNotices(): boolean {
    return this.noticed.length > 0 && !this.args.onNotices;
  }

  // Whether the section says the realm has no automations: only once a read
  // answered with none, never in place of a failed read's error.
  private get listsEmptyState(): boolean {
    return !this.loadFailed && this.automations.length === 0;
  }

  // A notice's Show: scrolls the automation's row into view, moves the list's
  // focus to the row, and marks the row.
  private revealNoticed = (automation: string) => {
    this.revealAutomation(automation);
  };

  // Takes each reveal request from the view around the section once, after
  // the render that passed the request, so taking a request never updates
  // state that render read.
  private takeRevealRequest = modifier(
    (_element: HTMLElement, [request]: [RevealRequest | undefined]) => {
      if (!request || request === this.takenRevealRequest) {
        return;
      }
      this.takenRevealRequest = request;
      schedule('afterRender', () => {
        this.revealAutomation(request.automation);
      });
    },
  );

  // When this console opened for one of the listed automations, scrolls that
  // automation's row into view, moves the list's focus to the row, and marks
  // the row, once.
  private reveal = modifier(
    (element: HTMLElement, [id, toReveal]: [string, string | undefined]) => {
      if (toReveal !== id) {
        return;
      }
      // After the render that installed the modifier, so marking the row never
      // updates state that render read.
      let removed = false;
      schedule('afterRender', () => {
        if (removed || this.toReveal !== id) {
          return;
        }
        // The page that holds the row stays showing once the reveal ends.
        this.page = this.currentPage;
        this.toReveal = undefined;
        this.focused = id;
        element.scrollIntoView({ block: 'center' });
        (element.closest('li') as HTMLElement | null)?.focus({
          preventScroll: true,
        });
      });
      return () => {
        removed = true;
      };
    },
  );

  // The Open button of an automation in another workspace opens the
  // automation's card. Only a row whose workspace the viewer can read has one.
  private openReader = (reader: AutomationReaderResource) => {
    this.openCard.perform(reader.id);
  };

  private openCard = task(async (cardId: string) => {
    let toolContext = this.toolContext;
    if (!toolContext) {
      return;
    }
    await new ShowCardTool(toolContext).execute({ cardId, format: 'isolated' });
  });

  <template>
    <section
      class='realm-automations'
      data-test-realm-automations
      {{this.follow @realm}}
      {{this.takeRevealRequest @revealRequest}}
    >
      {{#if this.visible}}
        <AutomationsFrame @format={{@format}}>
          <:action>
            {{#if @createCard}}
              {{! Styled like the realm config's other section actions, such as
                  "Share one of my keys". }}
              <Button
                @tone='primary'
                @appearance='accent'
                @size='s'
                @icon={{PlusIcon}}
                @busy={{this.createAutomation.isRunning}}
                {{on 'click' this.newAutomation}}
                data-test-new-automation
              >
                New automation
              </Button>
            {{/if}}
          </:action>
          <:default>
            {{#if this.createFailed}}
              <Alert
                @tone='danger'
                @title='Boxel couldn’t make the automation'
                data-test-new-automation-error
              >
                <:default>Check your connection, then try again.</:default>
                <:action>
                  <Button
                    @size='s'
                    @busy={{this.createAutomation.isRunning}}
                    {{on 'click' this.newAutomation}}
                    data-test-new-automation-retry
                  >
                    Try again
                  </Button>
                </:action>
              </Alert>
            {{/if}}
            {{#if this.waiting}}
              <WaitingKeyApprovals
                @waiting={{this.waiting}}
                @busy={{this.reviewWaiting.isRunning}}
                @onReview={{this.openWaitingApproval}}
              />
            {{/if}}
            {{#if this.listsNotices}}
              <RealmAutomationNotices
                @noticed={{this.noticed}}
                @onShow={{this.revealNoticed}}
                data-test-realm-automations-notices
              />
            {{/if}}
            {{#if this.loadFailed}}
              <Alert
                @tone='danger'
                @title='Boxel couldn’t read the automations'
                data-test-realm-automations-error
              >
                <:default>Check your connection, then try again.</:default>
                <:action>
                  <Button
                    @size='s'
                    @busy={{this.load.isRunning}}
                    {{on 'click' this.retryLoad}}
                    data-test-realm-automations-retry
                  >
                    Try again
                  </Button>
                </:action>
              </Alert>
            {{/if}}
            {{! A failed re-read keeps the last rows listed under the error, so
                the rows agree with the notices a view lists from the
                same reads. }}
            {{#if this.automations.length}}
              {{! As the section narrows, Show keeps its first chips and the
                  chosen one behind +N, and Sort drops its visible label, then
                  shows only its icon, before either folds into the row's ⋯
                  menu. Sort folds first: the range line names the order, but
                  nothing else says what Show lists. }}
              <LayoutControl
                @label='Find automations'
                @overflowLabel='Show and sort'
                role='search'
                data-test-realm-automations-controls
                as |lc|
              >
                <lc.Slot
                  @id='show'
                  @label='Show'
                  @priority={{1}}
                  @forms={{SHOW_FORMS}}
                  @menuItems={{this.showChoices}}
                  as |form|
                >
                  <FilterChips
                    @options={{this.showOptions}}
                    @value={{this.show}}
                    @onValueChange={{this.setShow}}
                    @label='Show'
                    @display={{if (eq form 'chips') 'all' 'few'}}
                    @visibleCount={{if (eq form 'fewest') 1 3}}
                    data-test-realm-automations-show
                  />
                </lc.Slot>
                <lc.Slot
                  @id='sort'
                  @label='Sort'
                  @priority={{2}}
                  @align='end'
                  @forms={{SORT_FORMS}}
                  @menuItems={{this.sortChoices}}
                  as |form|
                >
                  {{#if (eq form 'labeled')}}
                    <label class='sort'>
                      <span class='sort-label'>Sort</span>
                      <Select
                        class='sort-select'
                        @options={{this.sortOptions}}
                        @value={{this.sort}}
                        @onValueChange={{this.setSort}}
                        data-test-realm-automations-sort
                      />
                    </label>
                  {{else if (eq form 'icon')}}
                    <Select
                      @display='icon'
                      @icon={{ArrowUpDownIcon}}
                      @label='Sort'
                      @options={{this.sortOptions}}
                      @value={{this.sort}}
                      @onValueChange={{this.setSort}}
                      data-test-realm-automations-sort
                    />
                  {{else}}
                    <Select
                      class='sort-select'
                      @label='Sort'
                      @options={{this.sortOptions}}
                      @value={{this.sort}}
                      @onValueChange={{this.setSort}}
                      data-test-realm-automations-sort
                    />
                  {{/if}}
                </lc.Slot>
              </LayoutControl>
              <div class='results-head'>
                <span class='range-line'>
                  <span
                    class='range'
                    role='status'
                    data-test-realm-automations-range
                  >{{this.rangeLabel}}</span>
                  {{#if this.filtering}}
                    <Button
                      @size='xs'
                      @appearance='plain'
                      {{on 'click' this.clearFilter}}
                      data-test-realm-automations-clear-filter
                    >
                      Clear filter
                    </Button>
                  {{/if}}
                </span>
                {{#if this.paged}}
                  <Pagination
                    @pages={{this.pages}}
                    @page={{this.currentPage}}
                    @onPageChange={{this.setPage}}
                    data-test-realm-automations-pagination
                  />
                {{/if}}
              </div>
            {{/if}}
            {{#if this.pageItems.length}}
              <List
                @items={{this.pageItems}}
                @label='Automations'
                @rowLabel={{this.rowLabel}}
                @divided={{false}}
                @onActivate={{this.openAutomation}}
                data-test-realm-automations-list
              >
                <:item as |automation|>
                  <AutomationSlot
                    @automation={{automation}}
                    @context={{@context}}
                    @focused={{this.isFocused automation}}
                    {{this.reveal automation.id this.toReveal}}
                  />
                </:item>
              </List>
            {{else if this.automations.length}}
              <EmptyState
                @title='No automations match the filter'
                @message='Clear the filter to list every automation in this workspace.'
                @size='s'
                data-test-realm-automations-no-match
              >
                <:action>
                  <Button
                    @size='s'
                    {{on 'click' this.clearFilter}}
                    data-test-realm-automations-no-match-clear
                  >
                    Clear filter
                  </Button>
                </:action>
              </EmptyState>
            {{else if this.listsEmptyState}}
              <EmptyState
                @title='No automations'
                @size='s'
                data-test-realm-automations-empty
              >
                This workspace has no automation cards. Make an automation with
                New automation, or ask the AI assistant to write an automation,
                and Boxel lists the automation here.
              </EmptyState>
            {{/if}}
            {{#unless this.loadFailed}}
              <section
                class='readers'
                aria-labelledby='realm-automation-readers-title'
                data-test-realm-automation-readers
              >
                <h3 id='realm-automation-readers-title' class='readers-title'>
                  Automations in other workspaces that read or write this
                  workspace
                </h3>
                {{#if this.readersFailed}}
                  <Alert
                    @tone='danger'
                    @title='Boxel couldn’t read the automations in other workspaces'
                    data-test-realm-automation-readers-error
                  >
                    <:default>Check your connection, then try again.</:default>
                    <:action>
                      <Button
                        @size='s'
                        @busy={{this.load.isRunning}}
                        {{on 'click' this.retryLoad}}
                        data-test-realm-automation-readers-retry
                      >
                        Try again
                      </Button>
                    </:action>
                  </Alert>
                {{else if this.readers.length}}
                  <p
                    class='readers-hint'
                    data-test-realm-automation-readers-hint
                  >
                    Each automation here lives in another workspace, and the
                    runs of each automation read the cards and files of this
                    workspace. The runs of an automation marked “Reads and
                    writes” also save cards and files in this workspace,
                    together, once each run ends. Boxel runs each automation
                    only while the payer of the automation is a realm
                    administrator of this workspace. To stop an automation from
                    reaching this workspace, remove the payer as a realm
                    administrator of this workspace.
                  </p>
                  <List
                    @items={{this.readers}}
                    @label='Automations in other workspaces that read or write this workspace'
                    @rowLabel={{readerTitle}}
                    @divided={{false}}
                    data-test-realm-automation-readers-list
                  >
                    <:item as |reader|>
                      <ReaderGlance
                        @reader={{reader}}
                        @onOpen={{this.openReader}}
                      />
                    </:item>
                  </List>
                {{else}}
                  <EmptyState
                    @title='No automations in other workspaces'
                    @size='s'
                    data-test-realm-automation-readers-empty
                  >
                    No automation in another workspace reads or writes this
                    workspace.
                  </EmptyState>
                {{/if}}
              </section>
            {{/unless}}
          </:default>
        </AutomationsFrame>
      {{/if}}
    </section>
    <style scoped>
      .realm-automations {
        display: grid;
        gap: var(--boxel-sp-xs);
      }
      .realm-automations:not(:has(*)) {
        display: none;
      }
      .sort {
        display: inline-flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      .sort-label {
        font-size: var(--boxel-eyebrow-font-size);
        font-weight: var(--boxel-eyebrow-font-weight);
        line-height: var(--boxel-eyebrow-line-height);
        letter-spacing: var(--boxel-eyebrow-letter-spacing);
        text-transform: uppercase;
        color: var(--muted-foreground);
      }
      .sort-select {
        inline-size: 13rem;
      }
      .results-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--boxel-sp-xs);
      }
      .range-line {
        display: inline-flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      .range {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
      }
      .readers {
        display: grid;
        gap: var(--boxel-sp-xs);
        margin-block-start: var(--boxel-sp);
      }
      .readers-title {
        font-weight: 600;
        font-size: var(--boxel-font-size-sm);
        margin: 0;
      }
      .readers-hint {
        margin: 0;
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

interface RealmAutomationNoticesSignature {
  Args: {
    // The automations with a notice for the viewer, in the list's order, as
    // the Automations section reads them.
    noticed: Automation[];
    // Reveals the automation, by the automation card's id, in the
    // Automations section.
    onShow: (automation: string) => void;
    // Whether the notices lead a view that holds the Automations section
    // further down, rather than sitting in the section: Show then names the
    // section it reveals the automation in, and the notices take the view's
    // side margins.
    leadsView?: boolean;
  };
  Element: HTMLElement;
}

// The realm's automation notices for the viewer: a call to action listing
// each automation that needs the viewer, with Show, which brings that
// automation into view and marks it in the Automations section. Renders
// nothing while no automation needs the viewer. The Automations section lists
// the notices itself, and the realm config's edit view (the view the
// dashboard's Realm Settings opens) lists them at its top instead, from the
// section's own read of the list, so the notices and the section's rows
// always agree.
export class RealmAutomationNotices extends GlimmerComponent<RealmAutomationNoticesSignature> {
  private happened = (automation: Automation) => {
    let notice = automation.attributes.notice;
    return notice
      ? automationNoticeText(notice, automationTitle(automation)).happened
      : undefined;
  };

  private showAutomation = (automation: Automation) => {
    this.args.onShow(automation.id);
  };

  <template>
    {{#if @noticed.length}}
      <Alert
        class={{if @leadsView 'leads-view'}}
        @tone='warning'
        @title={{if
          (eq @noticed.length 1)
          'An automation needs attention'
          (concat @noticed.length ' automations need attention')
        }}
        ...attributes
      >
        <ul class='notices'>
          {{#each @noticed as |automation|}}
            <li class='notice' data-test-automation-notice={{automation.id}}>
              <span>{{this.happened automation}}</span>
              <Button
                @size='s'
                @appearance='link'
                {{on 'click' (fn this.showAutomation automation)}}
                data-test-automation-notice-show={{automation.id}}
              >
                Show
                {{automationTitle automation}}
                {{#if @leadsView}}in Automations{{/if}}
              </Button>
            </li>
          {{/each}}
        </ul>
      </Alert>
    {{/if}}
    <style scoped>
      .leads-view {
        margin: var(--boxel-sp) var(--boxel-sp-lg) 0;
      }
      .notices {
        display: grid;
        gap: var(--boxel-sp-4xs);
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .notice {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        column-gap: var(--boxel-sp-xs);
      }
    </style>
  </template>
}

interface WaitingApprovals {
  automations: { id: string; title: string | undefined }[];
  // What changed since the viewer last approved them, as the short lines
  // every surface shows.
  changes: string[];
  code: string | undefined;
}

interface WaitingKeyApprovalsSignature {
  Args: { waiting: WaitingApprovals; busy: boolean; onReview: () => void };
}

// The automations waiting for the viewer's key approval, as one approval:
// how many, what changed, and one button that opens the approve page for all
// of them, which shows the same code.
class WaitingKeyApprovals extends GlimmerComponent<WaitingKeyApprovalsSignature> {
  private get count() {
    return this.args.waiting.automations.length;
  }

  private get title() {
    return this.count === 1
      ? 'An automation waits for your key approval'
      : `${this.count} automations wait for your key approval`;
  }

  private get names() {
    return this.args.waiting.automations.map((a) => a.title ?? a.id).join(', ');
  }

  <template>
    <Alert
      @tone='warning'
      @title={{this.title}}
      data-test-waiting-key-approvals
    >
      <:default>
        <div class='waiting'>
          <p
            class='names'
            data-test-waiting-key-approvals-names
          >{{this.names}}</p>
          {{#if @waiting.changes.length}}
            <ul class='changes' aria-label='What changed since you approved'>
              {{#each @waiting.changes as |line|}}
                <li data-test-waiting-key-approvals-change>{{line}}</li>
              {{/each}}
            </ul>
          {{/if}}
          {{#if @waiting.code}}
            <p class='code' data-test-waiting-key-approvals-code>
              Approve only if the Boxel popup shows code
              <code>{{@waiting.code}}</code>. A different code means the popup
              asks about something else.
            </p>
          {{/if}}
        </div>
      </:default>
      <:action>
        <Button
          @size='s'
          @busy={{@busy}}
          {{on 'click' @onReview}}
          data-test-waiting-key-approvals-review
        >
          {{if
            (eq this.count 1)
            'Review and approve…'
            (concat 'Review and approve ' this.count '…')
          }}
        </Button>
      </:action>
    </Alert>
    <style scoped>
      .waiting {
        display: grid;
        gap: var(--boxel-sp-4xs);
      }
      .names,
      .code {
        margin: 0;
      }
      .changes {
        margin: 0;
        padding-inline-start: var(--boxel-sp);
      }
      .code code {
        font-family: var(--font-mono);
      }
    </style>
  </template>
}

interface AutomationGlanceSignature {
  Args: { automation: Automation };
}

// One automation whose card doesn't load: name, state, and one line on what
// happens next.
class AutomationGlance extends GlimmerComponent<AutomationGlanceSignature> {
  private get look() {
    return automationStateLook(this.args.automation);
  }

  private get glance() {
    return glanceText(this.args.automation);
  }

  // The open batches of an automation whose runs go on, with no run
  // running, when the earliest deadline comes before the next run: the
  // automation's run waits on batched AI until then. Past the deadline, the
  // run waits for the tick to start its next pass. A run whose next pass is
  // queued waits on no batch, so the glance says where the run resumes.
  private get waitingBatches() {
    let { attributes } = this.args.automation;
    let batches =
      (!attributes.currentRun ||
        (attributes.currentRun.waiting && !attributes.currentRun.goingOn)) &&
      runsGoOn(this.args.automation)
        ? attributes.openBatches
        : null;
    if (!batches) {
      return undefined;
    }
    let deadline = Date.parse(batches.nextDeadline);
    if (attributes.nextRun && Date.parse(attributes.nextRun) < deadline) {
      return undefined;
    }
    return { ...batches, due: deadline > now() };
  }

  // The milestone the run waiting for batched AI waits in, which the
  // waiting-batch line names beside the deadline.
  private get waitingIn() {
    return runWaitingForBatchedAI(this.args.automation)?.milestone ?? undefined;
  }

  private get nextRun() {
    let { attributes } = this.args.automation;
    return !attributes.currentRun &&
      attributes.switchedOn &&
      attributes.state === 'active'
      ? (attributes.nextRun ?? undefined)
      : undefined;
  }

  <template>
    <Item
      @title={{automationTitle @automation}}
      @wrap={{true}}
      data-test-realm-automation={{@automation.id}}
    >
      <:description>
        {{#if this.waitingBatches}}
          <span data-test-realm-automation-waiting-batch>
            {{#if this.waitingBatches.due}}
              Waiting for batched AI{{#if this.waitingIn}}
                in “{{this.waitingIn}}”{{/if}}, due
              <FormatDate
                @date={{this.waitingBatches.nextDeadline}}
                @dateStyle='medium'
                @timeStyle='short'
              />
            {{else}}
              Waiting for the run to go on after batched AI
            {{/if}}
          </span>
        {{else if this.nextRun}}
          Next run
          <FormatDate
            @date={{this.nextRun}}
            @dateStyle='medium'
            @timeStyle='short'
            data-test-realm-automation-next-run
          />
        {{else}}
          <span data-test-realm-automation-glance>{{this.glance}}</span>
        {{/if}}
      </:description>
      <:trailing>
        {{#if @automation.attributes.notice.forViewer}}
          <Chip @tone='attention' data-test-realm-automation-needs-attention>
            Needs attention
          </Chip>
        {{/if}}
        <Chip
          @tone={{this.look.tone}}
          @dot={{this.look.dot}}
          data-test-realm-automation-state={{this.look.label}}
        >
          {{#unless this.look.dot}}
            <Spinner @size='xs' aria-hidden='true' />
          {{/unless}}
          {{this.look.label}}
        </Chip>
      </:trailing>
    </Item>
  </template>
}

interface AutomationSlotSignature {
  Args: {
    automation: Automation;
    context: CardContext | undefined;
    // Whether an automation card opened the console on this automation.
    focused?: boolean;
  };
  Element: HTMLDivElement;
}

// One automation as the Automation card's own fitted view. A card that
// doesn't load (a switched-on automation whose card the index lacks, say)
// shows a one-line summary from the realm's list instead.
class AutomationSlot extends GlimmerComponent<AutomationSlotSignature> {
  private cardResource = this.args.context?.getCard(
    this,
    () => this.args.automation.id,
  );

  private get card() {
    return this.cardResource?.card;
  }

  <template>
    <div
      class={{cn 'slot' slot--marked=@focused}}
      data-test-automation-slot={{@automation.id}}
      aria-current={{if @focused 'true'}}
      data-test-automation-slot-focused={{if @focused 'true'}}
      ...attributes
    >
      {{#if this.card}}
        {{#let (getComponent this.card) as |Card|}}
          <Card
            class='fitted'
            @format='fitted'
            @displayContainer={{true}}
            data-test-automation-slot-fitted
          />
        {{/let}}
      {{else}}
        <AutomationGlance @automation={{@automation}} />
      {{/if}}
    </div>
    <style scoped>
      .slot {
        container-type: inline-size;
        border-radius: var(--radius);
      }
      /* The automation an automation card opened the console on, in the
         theme's selected tint, so the row stands out among the others and
         never reads as the list's keyboard focus. */
      .slot--marked,
      .slot--marked .fitted {
        background-color: var(--selected);
      }
      /* The section's slot: as wide as the section, and tall enough for the
         card's state, first trigger, milestones, payer, spend and limits. */
      .fitted {
        inline-size: 100%;
        block-size: 6.5625rem;
      }
    </style>
  </template>
}

// An automation in another workspace that reads this realm, named by the
// title its payer switched it on or last resumed it with, which the server
// records: the card lives in a workspace the viewer may not read. Without a
// title, the card's file name names it, unless the file name is the id Boxel
// gave a new card, which names nothing.
function readerTitle(reader: AutomationReaderResource): string {
  if (reader.attributes.title) {
    return reader.attributes.title;
  }
  let path = new URL(reader.id).pathname.replace(/\/$/, '');
  let name = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1)).replace(
    /\.json$/,
    '',
  );
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    name,
  )
    ? 'Untitled automation'
    : name;
}

// The state of an automation in another workspace, as a chip.
function readerStateLook(reader: AutomationReaderResource): StateLook {
  switch (reader.attributes.state) {
    case 'paused':
      return { label: 'Paused', tone: 'warning', dot: true };
    case 'waiting-for-credits':
      return { label: 'Waiting for credits', tone: 'warning', dot: true };
    case 'waiting-for-key-approval':
      return { label: 'Waiting for key approval', tone: 'warning', dot: true };
    case 'done':
      return { label: 'Done', tone: 'neutral', dot: true };
    default:
      return { label: 'On', tone: 'success', dot: true };
  }
}

interface ReaderGlanceSignature {
  Args: {
    reader: AutomationReaderResource;
    onOpen: (reader: AutomationReaderResource) => void;
  };
}

// One automation in another workspace that reads this realm: the
// automation's name, the workspace that holds the automation card, who pays,
// the automation's state, and an Open button when the viewer can read the
// workspace that holds the card.
class ReaderGlance extends GlimmerComponent<ReaderGlanceSignature> {
  private get look() {
    return readerStateLook(this.args.reader);
  }

  private get payer() {
    let { attributes } = this.args.reader;
    if (attributes.viewerIsPayer) {
      return 'You pay for the runs';
    }
    return attributes.payer
      ? `${attributes.payer} pays for the runs`
      : undefined;
  }

  private get paused() {
    let { attributes } = this.args.reader;
    return attributes.state === 'paused'
      ? readerPausedReason(attributes.pauseReason, attributes.pausedRealms)
      : undefined;
  }

  private get openLabel() {
    return `Open ${readerTitle(this.args.reader)}`;
  }

  private get access() {
    return this.args.reader.attributes.access === 'write'
      ? 'Reads and writes'
      : 'Reads';
  }

  <template>
    <Item
      @title={{readerTitle @reader}}
      @wrap={{true}}
      data-test-realm-automation-reader={{@reader.id}}
    >
      <:description>
        <span data-test-realm-automation-reader-realm>
          Lives in
          {{@reader.attributes.realm}}
        </span>
        <span data-test-realm-automation-reader-access={{this.access}}>
          ·
          {{this.access}}
        </span>
        {{#if this.payer}}
          <span data-test-realm-automation-reader-payer>
            ·
            {{this.payer}}
          </span>
        {{/if}}
        {{#if this.paused}}
          <span data-test-realm-automation-reader-paused>
            ·
            {{this.paused}}
          </span>
        {{/if}}
      </:description>
      <:trailing>
        <Chip
          @tone={{this.look.tone}}
          @dot={{this.look.dot}}
          data-test-realm-automation-reader-state={{this.look.label}}
        >
          {{this.look.label}}
        </Chip>
        {{#if @reader.attributes.viewerCanRead}}
          <Button
            @size='s'
            @variant='secondary'
            aria-label={{this.openLabel}}
            {{on 'click' (fn @onOpen @reader)}}
            data-test-realm-automation-reader-open
          >
            Open
          </Button>
        {{/if}}
      </:trailing>
    </Item>
  </template>
}

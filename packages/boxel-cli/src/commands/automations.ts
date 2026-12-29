import type { Command } from 'commander';

import { DIM, FG_GREEN, FG_YELLOW, RESET } from '../lib/colors.ts';
import { realmArgument } from '../lib/key-bindings.ts';
import { realmServerRequest } from '../lib/secure-session.ts';
import { finishInSecureWindow, windowTimeout } from './keys/approve.ts';
import {
  context,
  emit,
  ordinaryToken,
  runKeysCommand,
  say,
  type Context,
  type KeysCommandDeps,
} from './keys/manage.ts';

// The automations of a workspace that wait for key approvals the user can
// give, and what changed in them since the user last approved them, as the
// realm server summarizes it for every surface that asks (ADR 039): the same
// lines, and the same code the approve page shows beside its Approve button.
// An agent runs `changes` to explain the change in its own words and quote
// the code, then `approve` to open the approve page once for all of them.

export interface WaitingAutomation {
  id: string;
  title: string | null;
  version: string;
  changes: { first: boolean; script: boolean; params: string[] };
}

export interface WaitingApprovals {
  realm: string;
  automations: WaitingAutomation[];
  changes: { lines: string[]; code: string; digest: string } | null;
  operations: {
    card: string | null;
    label: string;
    method: string;
    path: string;
    status: string;
  }[];
  // Operations past the most one confirmation takes, asked for again once
  // these are approved.
  remaining: number;
}

async function waitingApprovals(
  ctx: Context,
  realm: string,
): Promise<WaitingApprovals> {
  let json = await realmServerRequest(
    ctx.realmServerUrl,
    `_key-bindings/waiting?${new URLSearchParams({ realm: realmArgument(realm) })}`,
    { token: await ordinaryToken(ctx) },
  );
  return json.data.attributes as WaitingApprovals;
}

function nameOf(automation: WaitingAutomation): string {
  return automation.title ?? automation.id;
}

// The automations that wait, what changed in them and the code: what a person
// compares with the approve page, so `approve` prints it before opening it.
function waitingText(waiting: WaitingApprovals): string {
  let count = waiting.automations.length;
  if (count === 0) {
    return 'No automation in this workspace waits for your approval.';
  }
  let lines = [
    `${count} ${count === 1 ? 'automation waits' : 'automations wait'} for your approval · code ${waiting.changes?.code ?? ''}`,
    ...waiting.automations.map((automation) => `  ${nameOf(automation)}`),
  ];
  if (waiting.changes?.lines.length) {
    lines.push(
      'Changed since your last approval:',
      ...waiting.changes.lines.map((line) => `  • ${line}`),
    );
  }
  lines.push(
    `${DIM}One approval on the Boxel page covers all ${waiting.operations.length} ${waiting.operations.length === 1 ? 'call' : 'calls'} with your key.${RESET}`,
  );
  if (waiting.remaining > 0) {
    lines.push(
      `${DIM}Boxel asks for ${waiting.remaining} more ${waiting.remaining === 1 ? 'operation' : 'operations'} after this approval.${RESET}`,
    );
  }
  return lines.join('\n');
}

export async function automationsChanges(
  options: { realm: string; json?: boolean } & KeysCommandDeps,
): Promise<WaitingApprovals> {
  let ctx = context(options.json, options);
  let waiting = await waitingApprovals(ctx, options.realm);
  emit(ctx, waiting, () => console.log(waitingText(waiting)));
  return waiting;
}

export interface AutomationsApproveResult {
  approved: string[];
  stillWaiting: string[];
  code: string | null;
}

// Opens the approve page once for every automation of the workspace that
// waits for the user's approval. The page shows the same summary and code
// `changes` printed; what it approved is read back from the realm server.
export async function automationsApprove(
  options: {
    realm: string;
    timeout?: string;
    json?: boolean;
  } & KeysCommandDeps,
): Promise<AutomationsApproveResult> {
  let ctx = context(options.json, options);
  let timeoutMs = windowTimeout(options.timeout);
  let before = await waitingApprovals(ctx, options.realm);
  if (before.automations.length === 0 || !before.changes) {
    let result = { approved: [], stillWaiting: [], code: null };
    emit(ctx, result, () =>
      console.log('No automation in this workspace waits for your approval.'),
    );
    return result;
  }
  let code = before.changes.code;
  say(ctx, waitingText(before));
  say(
    ctx,
    `Approve only if the Boxel page shows these changes and code ${code}. A different code means the page asks about something else.`,
  );
  let outcome = await finishInSecureWindow(ctx, {
    page: 'approve',
    fragment: {
      automations: before.automations
        .map((a) => encodeURIComponent(a.id))
        .join(','),
      reason: `Approve ${before.automations.length} ${before.automations.length === 1 ? 'automation' : 'automations'} from the Boxel CLI`,
    },
    what: `${before.automations.length} ${before.automations.length === 1 ? "automation's" : "automations'"} key approvals`,
    timeoutMs,
  });
  let after = await waitingApprovals(ctx, options.realm);
  let still = new Set(after.automations.map((a) => a.id));
  let approved = before.automations.filter((a) => !still.has(a.id));
  if (approved.length === 0) {
    throw new Error(
      outcome === 'cancelled'
        ? `Not approved: you closed the Boxel page. The ${before.automations.length === 1 ? 'automation keeps' : `${before.automations.length} automations keep`} waiting`
        : 'The Boxel page closed without approving the automations',
    );
  }
  let result: AutomationsApproveResult = {
    approved: approved.map((a) => a.id),
    stillWaiting: after.automations.map((a) => a.id),
    code,
  };
  emit(ctx, result, () => {
    console.log(
      `${FG_GREEN}Approved on the Boxel page: ${approved.length} ${approved.length === 1 ? 'automation' : 'automations'}, code ${code}.${RESET}`,
    );
    if (after.automations.length > 0) {
      console.log(
        `${FG_YELLOW}${after.automations.length} still ${after.automations.length === 1 ? 'waits' : 'wait'} for your approval: ${after.automations.map(nameOf).join(', ')}. Run \`boxel automations approve\` again to approve the rest.${RESET}`,
      );
    }
  });
  return result;
}

export function registerAutomationsCommand(program: Command): void {
  let automations = program
    .command('automations')
    .description(
      "A workspace's automations that wait for your approval to send your keys or shares",
    );

  automations
    .command('changes')
    .description(
      'List the automations in a workspace that wait for your approval, what changed since you approved them, and the code the Boxel page will show',
    )
    .requiredOption('--realm <url>', 'The workspace')
    .option('--json', 'Output JSON')
    .action((options: Parameters<typeof automationsChanges>[0]) =>
      runKeysCommand(options.json, () => automationsChanges(options)),
    );

  automations
    .command('approve')
    .description(
      'Approve every automation in a workspace that waits for your approval, in one confirmation on a Boxel page in your browser',
    )
    .requiredOption('--realm <url>', 'The workspace')
    .option(
      '--timeout <seconds>',
      'How long to wait for the Boxel page in your browser',
    )
    .option('--json', 'Output JSON')
    .action((options: Parameters<typeof automationsApprove>[0]) =>
      runKeysCommand(options.json, () => automationsApprove(options)),
    );
}

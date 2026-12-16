// What changed in an automation since its key's owner last approved it
// (ADR 039), as every surface that asks for an approval shows it: the
// assistant in the chat or the CLI, the realm config's Automations section,
// and the secure window's key page and approve page. The realm server
// computes it once, from the version each approval recorded and the version
// the automation has now, so every surface shows the same words.
//
// `codeOf` turns a summary into a short code, such as `K7-4QF`. The assistant
// quotes the code where it explains the change, and the approve page shows
// it beside the Approve button: the same code in both places ties what the
// assistant said to what the page showed, and a different one tells the
// person to close the page. The code only lets a person compare the two. The
// confirmation names the summary's digest, which the realm server checks
// against the summary it computes when the confirmation lands.

import { Sha256 } from '@aws-crypto/sha256-js';

import {
  AUTOMATION_CAP_NAMES,
  CAP_LABELS,
  type AutomationCaps,
} from './automation-declaration.ts';
import type { AutomationVersion } from './automation-key-approval.ts';

export interface RaisedCap {
  cap: keyof AutomationCaps;
  // The approved ceiling, and the cap now; null is no limit.
  from: number | null;
  to: number | null;
}

// Each list is sorted, and empty when nothing of its kind changed. `first`
// is true when the key's owner never approved the automation, and then only
// `operations.added` (every operation) and the caps are filled.
export interface AutomationVersionChanges {
  first: boolean;
  payer: boolean;
  operations: { added: string[]; removed: string[] };
  webhooks: { added: string[]; removed: string[] };
  raisedCaps: RaisedCap[];
  // Changes that need no approval on their own: the script and the params
  // (by name). An approval asked for something else shows them too.
  script: boolean;
  params: string[];
}

// The changes from `approved`, the version an approval recorded (undefined
// when there is none), to `current`.
export function versionChanges(
  approved: AutomationVersion | undefined,
  current: AutomationVersion,
): AutomationVersionChanges {
  if (!approved) {
    return {
      first: true,
      payer: false,
      operations: { added: [...current.operations].sort(), removed: [] },
      webhooks: { added: [], removed: [] },
      raisedCaps: [],
      script: false,
      params: [],
    };
  }
  let params = [
    ...new Set([
      ...Object.keys(approved.params ?? {}),
      ...Object.keys(current.params),
    ]),
  ]
    .filter((name) => approved.params?.[name] !== current.params[name])
    .sort();
  return {
    first: false,
    payer: approved.payer !== current.payer,
    operations: difference(approved.operations, current.operations),
    webhooks: difference(
      webhooksOf(approved.triggers ?? []),
      webhooksOf(current.triggers),
    ),
    raisedCaps: AUTOMATION_CAP_NAMES.flatMap((cap) => {
      let from = approved.caps?.[cap];
      let to = current.caps[cap];
      // A ceiling the approval didn't record bounds nothing.
      if (from === undefined || from === null) {
        return [];
      }
      return to === null || to > from ? [{ cap, from, to }] : [];
    }),
    script: approved.scriptHash !== current.scriptHash,
    params,
  };
}

// Whether the changes ask the key's owner again: anything but the script
// and the params.
export function asksAgain(changes: AutomationVersionChanges): boolean {
  return (
    changes.first ||
    changes.payer ||
    changes.operations.added.length > 0 ||
    changes.operations.removed.length > 0 ||
    changes.webhooks.added.length > 0 ||
    changes.webhooks.removed.length > 0 ||
    changes.raisedCaps.length > 0
  );
}

// The digest of a summary, which a confirmation names: the SHA-256 of the
// summary's JSON, with its lists already sorted.
export async function changesDigest(summary: unknown): Promise<string> {
  let hash = new Sha256();
  hash.update(new TextEncoder().encode(JSON.stringify(summary)));
  return Array.from(await hash.digest())
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

// The letters a code uses: no 0/O or 1/I/L, which read alike.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

// A short code a person can compare at a glance, from a digest: two
// characters, a dash, three characters, such as `K7-4QF`.
export function codeOf(digest: string): string {
  let chars = [];
  for (let i = 0; i < 5; i++) {
    let byte = parseInt(digest.slice(i * 2, i * 2 + 2), 16);
    chars.push(CODE_ALPHABET[byte % CODE_ALPHABET.length]);
  }
  return `${chars.slice(0, 2).join('')}-${chars.slice(2).join('')}`;
}

function difference(
  before: readonly string[],
  after: readonly string[],
): { added: string[]; removed: string[] } {
  let was = new Set(before);
  let is = new Set(after);
  return {
    added: [...is].filter((x) => !was.has(x)).sort(),
    removed: [...was].filter((x) => !is.has(x)).sort(),
  };
}

function webhooksOf(triggers: AutomationVersion['triggers']): string[] {
  return triggers.flatMap(({ webhookPath }) =>
    typeof webhookPath === 'string' ? [webhookPath] : [],
  );
}

// Changes as one summary across several automations: how many changed each
// way that counts per automation, and each other change once.
export interface ChangesSummary {
  first: number;
  payer: number;
  operations: { added: string[]; removed: string[] };
  webhooks: { added: string[]; removed: string[] };
  raisedCaps: RaisedCap[];
  script: number;
  params: string[];
}

// The summary as the short lines every surface shows, the ones that ask for
// approval first. An operation is named by its card type and name, as
// `<module>#<name>/<operation>` ends.
export function changeLines(summary: ChangesSummary, total: number): string[] {
  let lines: string[] = [];
  let some = (n: number) =>
    n === total
      ? total === 1
        ? ''
        : ` (all ${total})`
      : ` (${n} of ${total})`;
  if (summary.first > 0) {
    lines.push(`First approval${some(summary.first)}`);
  }
  if (summary.payer > 0) {
    lines.push(`Someone else pays now${some(summary.payer)}`);
  }
  for (let op of summary.operations.added) {
    lines.push(`New call: ${operationName(op)}`);
  }
  for (let op of summary.operations.removed) {
    lines.push(`No longer calls ${operationName(op)}`);
  }
  for (let hook of summary.webhooks.added) {
    lines.push(`New webhook trigger: ${hook}`);
  }
  for (let hook of summary.webhooks.removed) {
    lines.push(`No longer starts from webhook ${hook}`);
  }
  for (let { cap, from, to } of summary.raisedCaps) {
    lines.push(
      `${CAP_LABELS[cap]}: ${to === null ? 'no limit' : to} (was ${from})`,
    );
  }
  if (summary.script > 0) {
    lines.push(`The script changed${some(summary.script)}`);
  }
  if (summary.params.length > 0) {
    lines.push(`The params changed: ${summary.params.join(', ')}`);
  }
  return lines;
}

function operationName(key: string): string {
  let hash = key.lastIndexOf('#');
  return (hash >= 0 ? key.slice(hash + 1) : key).replace('/', ' ');
}

// One automation's changes as a summary of one.
export function summaryOf(changes: AutomationVersionChanges): ChangesSummary {
  return {
    ...changes,
    first: changes.first ? 1 : 0,
    payer: changes.payer ? 1 : 0,
    script: changes.script ? 1 : 0,
  };
}

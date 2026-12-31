// `boxel_edit_file`: exact-text edits to one file in a workspace (T13). It
// reads the file, refuses it if its version isn't the one the model read
// (`etag`), applies the edits in order, all or none, lints a module with
// autofix (W7, `lint-step.ts`), and saves it through the write core
// (`saveThenCheck`, ADR 070 §1.1) with `RealmAccess.writeSource`, which then
// checks the write within its budget.
//
// The save sends the version as `ifMatch`, and the realm refuses the write as
// `version-conflict` when the file has moved since (ADR 057 §1.2).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  McpCallReport,
  McpCaller,
  McpTool,
  Limits,
  ToolContext,
} from '../types.ts';
import {
  isRealmRefusal,
  type RealmRefusal,
  type SourceFile,
} from '../realm-access.ts';
import { boundedResult } from '../limits.ts';
import { toolResult, refusedResult } from '../tool-results.ts';
import {
  ANSWER_MARGIN_MS,
  RETRY_NEXT,
  saveThenCheck,
  writeTargets,
  writeTimedOut,
} from '../write-core.ts';
import { LINT_DEADLINE_MS, lintStep, lintAnswer } from '../lint-step.ts';

export const EDIT_FILE_TOOL_NAME = 'boxel_edit_file';

// The most edits one call makes to its file.
export const MAX_EDITS = 50;

export interface Edit {
  oldText: string;
  newText: string;
}

interface EditInput {
  workspace: string;
  path: string;
  etag: string;
  edits: Edit[];
}

export const editFileTool: McpTool = {
  scope: 'boxel:write',
  replaces: ['fs.replace'],
  differs:
    'Takes every edit to one file in one call, as `edits: [{ oldText, newText }]` applied in order, all or none, with the `etag` `fetch` gave: a file that changed since is refused `version-conflict`. ' +
    'Each `oldText` must appear exactly once in the file. ' +
    "A module is linted with autofix first, and errors autofix can't fix save nothing.",
  definition: {
    name: EDIT_FILE_TOOL_NAME,
    title: 'Edit a file',
    description: [
      'Exact-text edits to one file in a workspace, such as a card definition (.gts) or a card (.json).',
      'Rules:',
      '- Put every edit to one file in one call. The edits apply in order, each to the text the one before left, and all or none.',
      '- Each `oldText` must appear exactly once in the file: copy it from a fresh read, with enough lines around it to be unique.',
      '- An edit that leaves a `.json` file unparseable is refused `invalid-input`.',
      "- `etag` is the file's version: `fetch`'s `metadata.etag`, `saved[].etag` from this tool's last edit of the file, or `fixed[].etag` from `boxel_create_files`, not `boxel_read_card`'s, which versions the card as indexed. A file that changed since is refused `version-conflict`: read it again.",
      "- A file longer than one `fetch` is edited the same way: read on with `fetch`'s `metadata.nextOffset` to the text you change. Every page's `etag` is the whole file's.",
      "- A module (.gts, .ts, .js, .gjs) is linted with autofix first. Errors autofix can't fix are refused as `lint-errors`, each with its line's text (`source`) as autofix left it, and nothing is saved. When autofix changed your text, `lintFixed.content` is the text saved.",
      '- Card definition syntax Boxel does not support is saved all the same, and listed in `definitionSyntax`: fix what you wrote in at most three rounds, and tell the user about the rest. A module lint skipped is saved and named in `notLinted`, with why. One it checked without the modules it imports is named in `importsNotChecked`.',
      '- The answer says what was `saved`, with its new `etag`, apart from `checks`: how indexing went, including cards that use the file. Follow `next`; fix `errors` at most three rounds, then show the user.',
      '- Safe to retry: a retry after the edit was saved is refused `version-conflict`. Read the file before editing it again.',
      'Create a file with another tool; this one edits files that exist. Read `boxel_docs` topic `boxel-mcp` before the first write.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          minLength: 1,
          description:
            'The URL of the workspace, as `boxel_list_workspaces` gives it.',
        },
        path: {
          type: 'string',
          minLength: 1,
          description:
            "The file's path in the workspace, such as `person.gts` or `Person/ada.json`.",
        },
        etag: {
          type: 'string',
          minLength: 1,
          description:
            "The file's version, as `fetch` gives it in `metadata.etag` or `boxel_create_files` in `fixed[].etag`.",
        },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_EDITS,
          items: {
            type: 'object',
            properties: {
              oldText: {
                type: 'string',
                minLength: 1,
                description: 'Text that appears exactly once in the file.',
              },
              newText: {
                type: 'string',
                description: 'The text to put in its place.',
              },
            },
            required: ['oldText', 'newText'],
            additionalProperties: false,
          },
          description: 'The edits, applied in order.',
        },
      },
      required: ['workspace', 'path', 'etag', 'edits'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Edit a file',
      readOnlyHint: false,
      // It replaces the file's text.
      destructiveHint: true,
      // A repeat of a saved edit is refused, so it changes nothing more.
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, context) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    return await editFile(input, caller, report, context);
  },
  timedOut: writeTimedOut,
};

async function editFile<C extends McpCaller>(
  { workspace, path, etag, edits }: EditInput,
  caller: C,
  report: McpCallReport,
  context: ToolContext<C>,
): Promise<CallToolResult> {
  let { realmAccess, limits } = context;
  // The path is checked before the file is read, so nothing is sent for a
  // path no write names.
  let targets = writeTargets(workspace, [{ path }]);
  if (isRealmRefusal(targets)) {
    return refusedResult(targets, report);
  }
  let url = targets.urls[0];
  let read = await readWhole(context, caller, url, path);
  if (isRealmRefusal(read)) {
    return refusedResult(read, report);
  }
  if (read.url !== url) {
    // The realm resolves a name with no extension to the file it names, but
    // a write goes to the path it is given: the edit names the file itself.
    let resolved = read.url.startsWith(targets.workspace)
      ? read.url.slice(targets.workspace.length)
      : read.url;
    return refusedResult(
      {
        refused: 'invalid-input',
        message: `${path} is not a file; it resolves to ${resolved}.`,
        next: `Call the tool again with path ${JSON.stringify(resolved)}. Nothing was saved.`,
      },
      report,
    );
  }
  if (read.version !== etag) {
    return refusedResult(staleRefusal(path), report);
  }
  let edited = applyEdits(read.content, edits);
  if (isRealmRefusal(edited)) {
    return refusedResult(edited, report);
  }
  let broken = brokenJson(path, read.content, edited);
  if (broken) {
    return refusedResult(broken, report);
  }
  // The lint never runs past the time the call has left to answer in.
  let linted = await lintStep(
    context,
    caller,
    { workspace: targets.workspace, path, content: edited },
    Math.min(
      LINT_DEADLINE_MS,
      context.deadline - Date.now() - ANSWER_MARGIN_MS,
    ),
  );
  if ('refused' in linted) {
    return refusedResult(linted, report);
  }
  let { content, fixed } = linted;
  let result = await saveThenCheck(context, caller, report, {
    workspace: targets.workspace,
    kind: 'source',
    files: [{ path, bytes: Buffer.byteLength(content, 'utf8') }],
    async save(writeId, [target]) {
      if (Date.now() >= context.deadline) {
        // The call has been answered as having written nothing, so it
        // writes nothing.
        return {
          refused: 'unavailable',
          message: 'The call ran out of time before anything was written.',
          next: 'Nothing was written; call the tool again.',
        };
      }
      let written = await realmAccess.writeSource(
        { url: target, content, ifMatch: etag, writeId },
        caller,
      );
      if (isRealmRefusal(written)) {
        return written;
      }
      return {
        saved: [
          {
            path,
            ...(written.version !== undefined ? { etag: written.version } : {}),
          },
        ],
        workspace: targets.workspace,
        ...lintAnswer([linted], limits, report),
      };
    },
  });
  return fixed ? withLintFixed(result, content, report, limits) : result;
}

// The whole file, as text, with its version: an edit needs both. The read
// takes up to the workspace's size limit for a text file, past what a result
// holds, since the file's text is never answered. A binary file, one with no
// version, and one longer than that limit, which no edit could save, are
// refused.
async function readWhole<C extends McpCaller>(
  { realmAccess, limits }: ToolContext<C>,
  caller: C,
  url: string,
  path: string,
): Promise<SourceFile | RealmRefusal> {
  let maxBytes = limits.writeBytes.file;
  let read = await realmAccess.readFile({ url, maxBytes }, caller);
  if (isRealmRefusal(read)) {
    return read.refused === 'not-found'
      ? {
          ...read,
          next: 'Check the path with `boxel_list_files`. This tool edits only files that exist.',
        }
      : read;
  }
  if (read.encoding === 'base64') {
    return {
      refused: 'invalid-input',
      message: `${path} is a binary file; this tool edits text.`,
    };
  }
  if (read.truncated) {
    return {
      refused: 'invalid-input',
      message: `${path} is longer than this tool can read whole to edit, so it can't be edited here.`,
      next: 'Edit it in the Boxel app.',
    };
  }
  if (read.version === undefined) {
    // A module the realm builds for each read, such as a stylesheet's.
    return {
      refused: 'invalid-input',
      message: `${path} has no version to edit from, so this tool can't edit it.`,
    };
  }
  return read;
}

// A `.json` file the edits leave unparseable, where it parsed before. The
// index treats JSON it can't parse as no card, writing no error a check
// would report, so the card would drop out of search with the write answered
// as checked. A file that was already broken stays editable in steps.
function brokenJson(
  path: string,
  before: string,
  after: string,
): RealmRefusal | undefined {
  if (!path.toLowerCase().endsWith('.json') || !parses(before)) {
    return undefined;
  }
  try {
    JSON.parse(after);
    return undefined;
  } catch (error) {
    return {
      refused: 'invalid-input',
      message: `The edits leave ${path} as invalid JSON: ${(error as Error).message}`,
      next: 'Fix the edits, then call the tool again. Nothing was saved.',
    };
  }
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function staleRefusal(path: string): RealmRefusal {
  return {
    refused: 'version-conflict',
    message: `${path} has changed since the version you read.`,
    next: RETRY_NEXT['version-conflict'],
  };
}

// The edits applied in order, each to the text the one before left, or the
// refusal of the first whose `oldText` isn't there exactly once. The text is
// spliced in, so `$` in `newText` is taken as it is.
export function applyEdits(
  text: string,
  edits: readonly Edit[],
): string | RealmRefusal {
  for (let [index, { oldText, newText }] of edits.entries()) {
    let at = text.indexOf(oldText);
    let matches = 0;
    for (
      let found = at;
      found !== -1;
      found = text.indexOf(oldText, found + 1)
    ) {
      matches++;
    }
    if (matches !== 1) {
      return {
        refused: 'invalid-input',
        message:
          matches === 0
            ? `edits[${index}].oldText is not in the file${index > 0 ? ' after the edits before it' : ''}.`
            : `edits[${index}].oldText appears ${matches} times; it must appear exactly once.`,
        next:
          matches === 0
            ? 'Read the file again and copy `oldText` from it exactly. Nothing was saved.'
            : 'Add lines around `oldText` until it is unique. Nothing was saved.',
      };
    }
    text = text.slice(0, at) + newText + text.slice(at + oldText.length);
  }
  return text;
}

// The answer, with the text autofix saved where it fits in the result's
// size limit, and otherwise only that autofix changed it, with its findings
// cut again to make room for saying so: the write committed, so its answer
// never grows past the limit and loses `saved` and `writeId`.
function withLintFixed(
  result: CallToolResult,
  content: string,
  report: McpCallReport,
  limits: Pick<Limits, 'resultBytes'>,
): CallToolResult {
  let answer = result.structuredContent;
  if (result.isError || !answer || !('writeId' in answer)) {
    return result;
  }
  let full = { ...answer, lintFixed: { content } };
  if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= limits.resultBytes) {
    return toolResult(full);
  }
  let { errors, truncated: _truncated, ...rest } = answer;
  let short = {
    ...rest,
    lintFixed: true,
    next: `${answer.next} Autofix changed your text; read the file to see it.`,
  };
  if (!Array.isArray(errors)) {
    return toolResult(short);
  }
  let bounded = boundedResult({ ...short, errors }, 'errors', report, limits);
  if (answer.truncated !== true) {
    return bounded;
  }
  // The findings were already cut to fit, so they are still cut.
  report.truncated = true;
  return toolResult({ ...bounded.structuredContent, truncated: true });
}

function inputOf(args: Record<string, unknown>): EditInput | RealmRefusal {
  let { workspace, path, etag, edits, ...rest } = args;
  let invalid = (message: string): RealmRefusal => ({
    refused: 'invalid-input',
    message,
  });
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
  }
  if (typeof workspace !== 'string' || workspace === '') {
    return invalid('workspace must be the URL of the workspace.');
  }
  if (typeof path !== 'string' || path === '') {
    return invalid("path must be the file's path in the workspace.");
  }
  if (typeof etag !== 'string' || etag === '') {
    return invalid('etag must be the version of the file you read.');
  }
  if (
    !Array.isArray(edits) ||
    edits.length === 0 ||
    edits.length > MAX_EDITS ||
    !edits.every(
      (edit) =>
        typeof edit === 'object' &&
        edit !== null &&
        Object.keys(edit).every(
          (key) => key === 'oldText' || key === 'newText',
        ) &&
        typeof edit.oldText === 'string' &&
        edit.oldText !== '' &&
        typeof edit.newText === 'string',
    )
  ) {
    return invalid(
      `edits must be from 1 to ${MAX_EDITS} edits, each { oldText, newText } with a non-empty oldText.`,
    );
  }
  return { workspace, path, etag, edits: edits as Edit[] };
}

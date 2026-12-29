// `boxel_create_files`: new files in one workspace, written in one call. A
// thin wrapper over `RealmAccess.lint` and `RealmAccess.atomicWrite` (ADR 057
// §1.1): the code files are linted first (`lintBeforeSave`), then every file
// is sent as one `add` batch, all or nothing, through the write core
// (`saveThenCheck`, ADR 070 §1.1), which checks the write within its budget
// and answers what was saved apart from how its check went. Each `.json` is
// read back while the write is checked, since the realm stores a card
// document as it formats it, and the files saved with other text than was
// sent come back in `fixed`.
//
// A retry is safe (ADR 070 §1.7): `add` refuses a path that holds other
// content, so a retry whose first attempt landed writes nothing again, and
// one that sends what the path already holds changes nothing.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  McpCallReport,
  McpCaller,
  McpTool,
  ToolContext,
} from '../types.ts';
import { isRealmRefusal, type RealmRefusal } from '../realm-access.ts';
import { refusedResult, type ToolRefusal } from '../tool-results.ts';
import {
  LINT_DEADLINE_MS,
  MAX_LINT_ERRORS,
  isLinted,
  lintStep,
  lintAnswer,
  type Linted,
} from '../lint-step.ts';
import { isHttpURL } from '../paths.ts';
import { readBytesWithin } from '../limits.ts';
import {
  ANSWER_MARGIN_MS,
  WRITE_CHECK_BUDGET_MS,
  checkBeforeSending,
  saveThenCheck,
  writeTimedOut,
} from '../write-core.ts';

export const CREATE_FILES_TOOL_NAME = 'boxel_create_files';

// The most files one call writes.
export const MAX_CREATED_FILES = 20;

// What the model is told when a file is at a path already.
export const EXISTING_PATH_NEXT =
  'If you were retrying, your earlier attempt saved these files; read them ' +
  "and don't write them again. To change a file that exists, use " +
  '`boxel_edit_file`.';

// Added to `next` when the answer has no room for the content of some files
// that may have been saved with other text than was sent.
export const FIXED_UNSHOWN_NEXT =
  ' The files listed in `fixed` by path alone (and any past `fixedCount`, ' +
  'where the list is cut) may have been saved with other text than you ' +
  'sent; read them before editing.';

export const createFilesTool: McpTool = {
  scope: 'boxel:write',
  replaces: ['fs.writeText'],
  differs:
    `Creates up to ${MAX_CREATED_FILES} new files in one call, all or nothing, where a script calls \`realm.fs.writeText\` once a file. ` +
    'Like the runner, it refuses a path that holds a file: change an existing file with `boxel_edit_file`. ' +
    "Code files are linted and autofixed before saving, and an error autofix can't repair saves nothing. " +
    'The answer says what was `saved` apart from `checks`, how indexing went.',
  definition: {
    name: CREATE_FILES_TOOL_NAME,
    title: 'Create files',
    description:
      'Create new files in one workspace: card definitions (`.gts`), card ' +
      'instances (`.json`) and any other text file. Send every file of a ' +
      'change in one call, up to ' +
      `${MAX_CREATED_FILES}; never one call per file. Use it for \`.gts\` ` +
      'and other files, or when a new card type and its cards must be saved ' +
      'together; create cards of types that exist with ' +
      '`boxel_create_cards`. Read `boxel_docs` ' +
      'topic `boxel-mcp` before the first write, and topic `boxel` before ' +
      'writing a `.gts` file. `.gts`, ' +
      '`.ts`, `.js` and `.gjs` files are linted and autofixed first: an ' +
      "error autofix can't repair refuses the whole call and saves nothing. " +
      'Files saved with other text than you sent come back in `fixed` with ' +
      'the text saved and its `etag`, so edit them with `boxel_edit_file` ' +
      'from that: code autofix changed, and card `.json` the realm stored ' +
      'as it formats cards. A file in `fixed` without `content` or `etag` ' +
      "may differ in a way the answer can't show: read it before editing " +
      'it. Card definition syntax Boxel does not support is saved all the ' +
      'same, and listed in `definitionSyntax`: fix what you wrote in at ' +
      'most three rounds, and tell the user about the rest. A file lint ' +
      'skipped is saved and named in `notLinted`, with why, and one it ' +
      'checked without the modules it imports in `importsNotChecked`. The files ' +
      'are saved all or nothing, then checked: the answer says what was ' +
      '`saved`, whether indexing found errors in `checks`, the `writeId` ' +
      'for `boxel_check`, and what to do in `next`. Rules: only for files ' +
      "that don't exist; a path that holds a file is refused, so change an " +
      'existing file with `boxel_edit_file`. Never write again while a ' +
      'write is `pending`; fix `errors` at most three rounds, then show the ' +
      'user. Safe to retry: an earlier attempt that landed makes a retry ' +
      'refused as `already-exists`, or changes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          minLength: 1,
          description:
            'The URL of the workspace, as `boxel_list_workspaces` gives it.',
        },
        files: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_CREATED_FILES,
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                minLength: 1,
                description:
                  "The file's path in the workspace, such as `person.gts` or `Person/ada.json`.",
              },
              content: {
                type: 'string',
                description: "The file's text.",
              },
            },
            required: ['path', 'content'],
            additionalProperties: false,
          },
          description: 'The files to create.',
        },
      },
      required: ['workspace', 'files'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Create files',
      readOnlyHint: false,
      // It never replaces or removes what a workspace holds.
      destructiveHint: false,
      // The same call again changes nothing: autofix leaves the same text,
      // and an `add` of what a path holds already succeeds without writing,
      // while other content there is refused (ADR 070 §1.7). That includes
      // a card `.json` the realm stored reformatted, which an `add` compares
      // byte for byte; the refusal's `next` says the earlier attempt landed.
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, context) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    let { realmAccess } = context;
    // Paths and sizes as sent, so nothing is linted for a write the core
    // would refuse (ADR 070 §1.6). The core checks them again as linted.
    let sendable = checkBeforeSending(
      { workspace: input.workspace, kind: 'source', files: sized(input.files) },
      context.limits,
    );
    if (isRealmRefusal(sendable)) {
      return refusedResult(sendable, report);
    }
    let linted = await lintAll(context, caller, input.workspace, input.files);
    if ('refused' in linted) {
      return refusedResult(linted, report);
    }
    let files = linted.map(({ path, content }) => ({ path, content }));
    // Read back: every `.json`, which the realm may store as it formats a
    // card, and every file autofix changed, for the version an edit names.
    let toRead = files.map(
      ({ path }, index) => path.endsWith('.json') || linted[index]!.fixed,
    );
    let stored: Promise<(StoredFile | undefined)[]> | undefined;
    return await saveThenCheck(context, caller, report, {
      workspace: input.workspace,
      kind: 'source',
      files: sized(files),
      async save(writeId, urls) {
        let saved = await realmAccess.atomicWrite(
          {
            realm: input.workspace,
            operations: files.map(({ content }, index) => ({
              op: 'add',
              href: urls[index]!,
              data: { type: 'source', attributes: { content } },
            })),
            writeId,
          },
          caller,
        );
        if (isRealmRefusal(saved)) {
          return saved.refused === 'already-exists'
            ? { ...saved, next: EXISTING_PATH_NEXT }
            : saved;
        }
        // Read while the write is checked. A read slower than the check holds
        // the answer, at most for the check's budget.
        stored = readStored(context, caller, urls, toRead);
        return {
          saved: files.map(({ path }) => ({ path })),
          workspace: sendable.workspace,
          ...lintAnswer(linted, context.limits, report),
        };
      },
      // The files saved with other text than the model sent, as saved and
      // with their version, so its next edit starts from what the workspace
      // holds (W7): those autofix changed, and card documents the realm
      // stored as it formats them. A file read back that couldn't be read
      // whole is named by its path, with the text autofix left where it
      // changed it.
      async extra() {
        let read = (await stored) ?? [];
        let fixed = files.flatMap(({ path, content }, index): FixedFile[] => {
          let asStored = read[index];
          if (asStored === 'unread') {
            return [linted[index]!.fixed ? { path, content } : { path }];
          }
          if (!asStored || asStored.content === input.files[index]!.content) {
            return [];
          }
          return [
            {
              path,
              content: asStored.content,
              ...(asStored.etag !== undefined ? { etag: asStored.etag } : {}),
            },
          ];
        });
        return fixed.length > 0
          ? {
              fields: { fixed },
              ifTooLarge: {
                list: 'fixed',
                items: fixed.map(({ path }) => ({ path })),
                next: FIXED_UNSHOWN_NEXT,
              },
            }
          : undefined;
      },
    });
  },
  timedOut(report: McpCallReport): CallToolResult {
    return writeTimedOut(report);
  },
};

// Every file through the lint step `boxel_edit_file` uses, at once and
// within one deadline, which never runs past the time the call has left to
// answer in: each file as autofix left it, or one refusal with nothing
// saved. A refusal that isn't about the code (the caller's access, a rate
// limit, a lint that didn't finish) goes first, since fixing errors doesn't
// get past it; otherwise every file's errors are named in one `lint-errors`.
async function lintAll<C extends McpCaller>(
  context: ToolContext<C>,
  caller: C,
  workspace: string,
  files: readonly WrittenFile[],
): Promise<(WrittenFile & Linted)[] | ToolRefusal | RealmRefusal> {
  let deadlineMs = Math.min(
    LINT_DEADLINE_MS,
    context.deadline - Date.now() - ANSWER_MARGIN_MS,
  );
  let results = await Promise.all(
    files.map((file) =>
      lintStep(context, caller, { workspace, ...file }, deadlineMs),
    ),
  );
  let refusals = results.filter(
    (result): result is ToolRefusal | RealmRefusal => 'refused' in result,
  );
  let blocking = refusals.find(({ refused }) => refused !== 'lint-errors');
  if (blocking) {
    return blocking.refused === 'lint-unavailable' &&
      files.filter(({ path }) => isLinted(path)).length > 1
      ? {
          ...blocking,
          // The other lints keep running on the realm's queue, so an
          // immediate retry queues behind them.
          next: 'Nothing was saved. Wait a minute, then call the tool again.',
        }
      : blocking;
  }
  if (refusals.length > 0) {
    let failing = files
      .filter((_, index) => 'refused' in results[index]!)
      .map(({ path }) => path);
    let errors = refusals
      .filter((refusal): refusal is ToolRefusal => 'errors' in refusal)
      .flatMap(({ errors }) => errors ?? []);
    let named = errors.slice(0, MAX_LINT_ERRORS);
    return {
      refused: 'lint-errors',
      message: `Nothing was saved: lint found errors autofix can't fix in ${failing.join(', ')}${named.length < errors.length ? `; the first ${named.length} are listed` : ''}.`,
      next: 'Find each error by its `path` and `source` line in your text and fix it, then send all the files again.',
      errors: named,
    };
  }
  return results.map((result, index) => ({
    path: files[index]!.path,
    ...(result as Linted),
  }));
}

// The files `toRead` marks as the realm stored them, with their version,
// one read per file, in the order `urls` names them. A read that fails,
// doesn't answer within the check's budget, or doesn't take the whole file
// as text answers `unread`; a file not marked answers `undefined`.
async function readStored<C extends McpCaller>(
  { realmAccess, limits, deadline }: ToolContext<C>,
  caller: C,
  urls: readonly string[],
  toRead: readonly boolean[],
): Promise<(StoredFile | undefined)[]> {
  let maxBytes = readBytesWithin(limits.resultBytes);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(
      () => resolve(undefined),
      Math.max(
        0,
        Math.min(
          WRITE_CHECK_BUDGET_MS.source,
          deadline - Date.now() - ANSWER_MARGIN_MS,
        ),
      ),
    );
  });
  try {
    return await Promise.all(
      urls.map(async (url, index): Promise<StoredFile | undefined> => {
        if (!toRead[index]) {
          return undefined;
        }
        let read = await Promise.race([
          realmAccess
            .readFile({ url, maxBytes }, caller)
            .catch(() => undefined),
          timedOut,
        ]);
        if (
          read === undefined ||
          isRealmRefusal(read) ||
          read.truncated ||
          read.encoding === 'base64'
        ) {
          return 'unread';
        }
        return { content: read.content, etag: read.version };
      }),
    );
  } finally {
    clearTimeout(timer);
  }
}

interface WrittenFile {
  path: string;
  content: string;
}

// A file in `fixed`: its text as saved and its version, which
// `boxel_edit_file` takes as `etag`, or only its path where the answer can't
// show them.
interface FixedFile {
  path: string;
  content?: string;
  etag?: string;
}

// A file read back: its text and version as stored, or `unread`.
type StoredFile = { content: string; etag?: string } | 'unread';

function sized(files: readonly WrittenFile[]) {
  return files.map(({ path, content }) => ({
    path,
    bytes: Buffer.byteLength(content, 'utf8'),
  }));
}

function inputOf(
  args: Record<string, unknown>,
): { workspace: string; files: WrittenFile[] } | RealmRefusal {
  let { workspace, files, ...rest } = args;
  let invalid = (message: string): RealmRefusal => ({
    refused: 'invalid-input',
    message,
  });
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
  }
  // Checked before anything is linted, as the write core checks it.
  if (typeof workspace !== 'string' || !isHttpURL(workspace)) {
    return invalid(
      'workspace must be the URL of a workspace, as `boxel_list_workspaces` gives it.',
    );
  }
  if (
    !Array.isArray(files) ||
    files.length === 0 ||
    files.length > MAX_CREATED_FILES
  ) {
    return invalid(
      `files must be from 1 to ${MAX_CREATED_FILES} files; send more in another call.`,
    );
  }
  let given: WrittenFile[] = [];
  for (let file of files as unknown[]) {
    if (
      typeof file !== 'object' ||
      file === null ||
      typeof (file as WrittenFile).path !== 'string' ||
      typeof (file as WrittenFile).content !== 'string' ||
      Object.keys(file).some((key) => key !== 'path' && key !== 'content')
    ) {
      return invalid('Each file must be `{ path, content }`, both strings.');
    }
    let { path, content } = file as WrittenFile;
    if (given.some((other) => other.path === path)) {
      return invalid(`${JSON.stringify(path)} is named more than once.`);
    }
    given.push({ path, content });
  }
  return { workspace, files: given };
}

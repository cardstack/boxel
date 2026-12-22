// `boxel_create_files`: new files in one workspace, written in one call. A
// thin wrapper over `RealmAccess.lint` and `RealmAccess.atomicWrite` (ADR 057
// §1.1): the code files are linted first (`lintBeforeSave`), then every file
// is sent as one `add` batch, all or nothing, through the write core
// (`saveThenCheck`, ADR 070 §1.1), which checks the write within its budget
// and answers what was saved apart from how its check went.
//
// A retry is safe (ADR 070 §1.7): `add` refuses a path that holds other
// content, so a retry whose first attempt landed writes nothing again, and
// one that sends what the path already holds changes nothing.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Limits, McpCallReport, McpTool } from '../types.ts';
import {
  isRealmRefusal,
  type JsonApiResource,
  type RealmRefusal,
} from '../realm-access.ts';
import { boundedResult, resultTextBytes } from '../limits.ts';
import { refusedResult, toolResult } from '../tool-results.ts';
import { lintBeforeSave, type LintedFile } from '../lint-before-save.ts';
import { isHttpURL } from '../paths.ts';
import { saveThenCheck, writeTimedOut } from '../write-core.ts';

export const CREATE_FILES_TOOL_NAME = 'boxel_create_files';

// The most files one call writes.
export const MAX_CREATED_FILES = 20;

// What the model is told when a file is at a path already.
export const EXISTING_PATH_NEXT =
  'If you were retrying, your earlier attempt saved these files; read them ' +
  "and don't write them again. To change a file that exists, use " +
  '`boxel_edit_file`.';

// Added to `next` when autofix changed files whose content the answer has no
// room for.
export const FIXED_UNSHOWN_NEXT =
  ' Autofix changed the files listed in `fixed`; read them before editing.';

export const createFilesTool: McpTool = {
  scope: 'boxel:write',
  definition: {
    name: CREATE_FILES_TOOL_NAME,
    title: 'Create files',
    description:
      'Create new files in one workspace: card definitions (`.gts`), card ' +
      'instances (`.json`) and any other text file. Send every file of a ' +
      'change in one call, up to ' +
      `${MAX_CREATED_FILES}; never one call per file. Read \`boxel_docs\` ` +
      'topic `boxel-mcp` before the first write, and topic `boxel` before ' +
      'writing a `.gts` file. `.gts`, ' +
      '`.ts`, `.js` and `.gjs` files are linted and autofixed first: an ' +
      "error autofix can't repair refuses the whole call and saves nothing, " +
      'and files autofix changed come back in `fixed` as saved. The files ' +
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
      // A retry is refused or changes nothing, but a client told it is
      // idempotent may send it again freely (ADR 070 §1.7).
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, context) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    let { realmAccess, limits } = context;
    let linted = await lintBeforeSave(
      realmAccess,
      caller,
      input.workspace,
      input.files,
    );
    if (isRealmRefusal(linted)) {
      return refusedResult(linted, report);
    }
    let { files, fixed } = linted;
    let result = await saveThenCheck(context, caller, report, {
      workspace: input.workspace,
      kind: 'source',
      files: files.map(({ path, content }) => ({
        path,
        bytes: Buffer.byteLength(content, 'utf8'),
      })),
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
        return files.map(({ path }) => ({ path }));
      },
    });
    return withFixed(
      result,
      files.filter(({ path }) => fixed.includes(path)),
      report,
      limits,
    );
  },
  timedOut(report: McpCallReport): CallToolResult {
    return writeTimedOut(report);
  },
};

// A saved write's answer with the files autofix changed, as saved, so the
// model's next edit starts from what the workspace holds (W7). The errors
// the check found matter more than content the model can read back: where
// the contents and every error don't fit the size limit together, `fixed`
// names only the paths, and the errors are cut to fit after them.
function withFixed(
  result: CallToolResult,
  fixed: LintedFile[],
  report: McpCallReport,
  limits: Limits,
): CallToolResult {
  let answer = result.structuredContent;
  if (fixed.length === 0 || !answer || !Array.isArray(answer.saved)) {
    return result;
  }
  let { errors, truncated, next, ...rest } = answer as Record<
    string,
    unknown
  > & { errors?: JsonApiResource[]; truncated?: boolean; next: string };
  let withContents = {
    ...rest,
    next,
    fixed,
    ...(errors ? { errors } : {}),
    ...(truncated ? { truncated } : {}),
  };
  if (resultTextBytes(toolResult(withContents)) <= limits.resultBytes) {
    return toolResult(withContents);
  }
  let pathsOnly = {
    ...rest,
    next: next + FIXED_UNSHOWN_NEXT,
    fixed: fixed.map(({ path }) => ({ path })),
  };
  if (!errors) {
    return toolResult(pathsOnly);
  }
  let bounded = boundedResult(
    { ...pathsOnly, errors },
    'errors',
    report,
    limits,
  );
  if (truncated) {
    // Errors the core already cut stay cut.
    report.truncated = true;
    let value = { ...bounded.structuredContent, truncated: true };
    return toolResult(value);
  }
  return bounded;
}

function inputOf(
  args: Record<string, unknown>,
): { workspace: string; files: LintedFile[] } | RealmRefusal {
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
  let given: LintedFile[] = [];
  for (let file of files as unknown[]) {
    if (
      typeof file !== 'object' ||
      file === null ||
      typeof (file as LintedFile).path !== 'string' ||
      typeof (file as LintedFile).content !== 'string' ||
      Object.keys(file).some((key) => key !== 'path' && key !== 'content')
    ) {
      return invalid('Each file must be `{ path, content }`, both strings.');
    }
    let { path, content } = file as LintedFile;
    if (given.some((other) => other.path === path)) {
      return invalid(`${JSON.stringify(path)} is named more than once.`);
    }
    given.push({ path, content });
  }
  return { workspace, files: given };
}

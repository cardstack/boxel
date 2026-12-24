// `boxel_list_files`: the files and folders in one folder of a workspace. A
// thin wrapper over `RealmAccess.listDirectory` (ADR 057 §1.1): the realm
// decides who may list its file tree and whether the folder is there, and the
// tool passes its answer, or its refusal, on (ADR 057 §1.2). A caller the
// realm admits only through its policy is refused: the realm keeps its file
// tree to its ACL.
//
// What the tool decides itself is the shape of its input and of its answer.
// It names each entry by its path in the workspace, so a folder's path can be
// passed back as `folder`; it answers a folder a page at a time; and it never
// lists or enters a `.history/` folder, whatever the realm holds, as ADR 057
// §1.6 says. The realm hides `.git/` itself, so the tool leaves that to it.
//
// The realm pages the listing: the tool asks for one page, without the file
// dates it doesn't answer, and with the hidden folders left out before the
// realm counts the folder, so every page but the last holds a full page and
// `total` counts only what the tool lists. The tool still leaves out a hidden
// folder the realm answers.

import type { McpTool } from '../types.ts';
import { isRealmRefusal, type RealmRefusal } from '../realm-access.ts';
import { boundedResult } from '../limits.ts';
import { refusedResult } from '../tool-results.ts';

export const LIST_FILES_TOOL_NAME = 'boxel_list_files';

// The folders the connector never lists or enters (ADR 057 §1.6).
const HIDDEN_FOLDERS: readonly string[] = ['.history'];

// The entries a page holds: the most ADR 057 §1.5 lets a tool's page hold.
export const LIST_FILES_PAGE_SIZE = 100;

const TITLE = 'List files';

// One entry of a folder: its name, its path in the workspace (a folder's ends
// in `/`), and whether it is a file or a folder.
export interface FileEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory';
}

export const listFilesTool: McpTool = {
  scope: 'boxel:read',
  definition: {
    name: LIST_FILES_TOOL_NAME,
    title: TITLE,
    description: [
      'Lists the files and folders in one folder of a workspace, to see what the workspace holds.',
      'Rules:',
      '- `workspace` is the workspace URL `boxel_list_workspaces` gives. `folder` is a path inside it, such as `Person/` or `notes/2026`; left out, the workspace root is listed.',
      "- Each entry has its `name`, its `path` in the workspace and its `kind`: `file` or `directory`. A folder's path ends in `/`: pass it as `folder` to list that folder. Folders are not listed recursively.",
      "- A card is stored as `<path>.json`; its URL is the workspace URL followed by its path without `.json`. A card's definition is a `.gts` module.",
      "- Refused `not-found`: the folder is not there, or you may not list this workspace's files. Refused `forbidden`: you may not list this workspace's files. A workspace that shares only some of its cards with you keeps its files to itself.",
      `- A page holds ${LIST_FILES_PAGE_SIZE} entries. \`total\` is how many the folder holds: when it is more, call again with \`page\` + 1. Pages start at 0.`,
      "- `truncated` is true when the page was cut short to fit the result's size limit, and `cut` lists the paths left out.",
      '- Safe to call again: it changes nothing.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description:
            "The workspace's URL, as `boxel_list_workspaces` gives it.",
        },
        folder: {
          type: 'string',
          description:
            'A folder path inside the workspace, such as `Person/`. Left out, the workspace root.',
        },
        page: {
          type: 'integer',
          minimum: 0,
          description: `Which page of the folder: ${LIST_FILES_PAGE_SIZE} entries each, from 0. Left out, 0.`,
        },
      },
      required: ['workspace'],
      additionalProperties: false,
    },
    annotations: {
      title: TITLE,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, { realmAccess, limits }) {
    let target = folderOf(args);
    if ('refused' in target) {
      return refusedResult(target, report);
    }
    let outcome = await realmAccess.listDirectory(
      {
        url: target.url,
        page: { number: target.page, size: LIST_FILES_PAGE_SIZE },
        omitDates: true,
        omitNames: HIDDEN_FOLDERS,
      },
      caller,
    );
    if (isRealmRefusal(outcome)) {
      return refusedResult(outcome, report);
    }
    let { data, meta } = outcome;
    let listed = data && !Array.isArray(data) ? data : undefined;
    // The folder the realm says it listed is checked too, so no reading of
    // the URL the realm makes that the check above missed lists one.
    if (
      typeof listed?.id === 'string' &&
      URL.canParse(listed.id) &&
      namesHiddenFolder(new URL(listed.id))
    ) {
      return refusedResult(
        hiddenRefusal('the folder `workspace` and `folder` name'),
        report,
      );
    }
    let entries = entriesOf(listed?.relationships, target.path);
    // A listing without a total is the whole folder, which the tool pages
    // itself, so a page never holds more than a page's entries.
    let total = meta?.total;
    let start = target.page * LIST_FILES_PAGE_SIZE;
    return boundedResult<'entries', FileEntry>(
      {
        url: typeof listed?.id === 'string' ? listed.id : target.url,
        entries:
          typeof total === 'number'
            ? entries
            : entries.slice(start, start + LIST_FILES_PAGE_SIZE),
        total: typeof total === 'number' ? total : entries.length,
        page: target.page,
      },
      'entries',
      report,
      limits,
      { cutAs: (entry) => entry.path },
    );
  },
};

// The folder the call names: its URL, its path in the workspace (empty for
// the root, otherwise ending in `/`), and the page asked for. Or the refusal
// of arguments that aren't shaped as the tool takes them.
function folderOf(
  args: Record<string, unknown>,
): { url: string; path: string; page: number } | RealmRefusal {
  let { workspace, folder = '', page = 0 } = args;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 0) {
    return invalid('`page` must be a whole number from 0');
  }
  if (typeof workspace !== 'string' || !isHttpURL(workspace)) {
    return invalid(
      '`workspace` must be a workspace URL, as `boxel_list_workspaces` gives it',
    );
  }
  let root = new URL(workspace);
  if (hasHiddenSegment(decodedSegments(root.pathname))) {
    return hiddenRefusal('`workspace`');
  }
  if (typeof folder !== 'string') {
    return invalid('`folder` must be a path inside the workspace');
  }
  if (folder.includes('://')) {
    return invalid(
      '`folder` is a path inside the workspace, such as `Person/`, not a URL',
    );
  }
  let segments = folder.split('/').filter((segment) => segment !== '');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return invalid('`folder` must not have a `.` or `..` segment');
  }
  if (hasHiddenSegment(segments)) {
    return hiddenRefusal('`folder`');
  }
  root.search = '';
  root.hash = '';
  if (!root.pathname.endsWith('/')) {
    root.pathname = `${root.pathname}/`;
  }
  let path = segments.map((segment) => `${segment}/`).join('');
  // Each segment is escaped as the realm unescapes a path (`decodeURI`), so
  // a name with `&`, `+` or `,` reaches the folder it names: only what would
  // end the path, `?` and `#`, is escaped as a component. The leading `./`
  // keeps a first segment with a colon from reading as a URL scheme.
  let url = new URL(
    `./${segments.map((segment) => `${encodePathSegment(segment)}/`).join('')}`,
    root,
  );
  if (namesHiddenFolder(url)) {
    return hiddenRefusal('the folder `workspace` and `folder` name');
  }
  return { url: url.href, path, page };
}

// Whether the realm could read the URL as a path with a hidden folder in it.
// The realm reads a URL's path by decoding it and parsing it again, which
// turns `\` into `/`, drops tabs and newlines, and resolves the dot segments
// that decoding exposes (`RealmPaths.local`), and a listing does that more
// than once on its way to the folder. So `notes\..\.history`, `.his%09tory`
// and `%252Ehistory` all name `.history/` once read. The URL is read that way
// until a reading changes nothing, and every reading is checked.
function namesHiddenFolder(url: URL): boolean {
  let reading = url;
  for (let readings = 0; readings < 8; readings++) {
    if (hasHiddenSegment(decodedSegments(reading.pathname))) {
      return true;
    }
    let next: URL;
    try {
      next = new URL(reading.origin + decodeURI(reading.pathname));
    } catch {
      return false;
    }
    if (next.href === reading.href) {
      return false;
    }
    reading = next;
  }
  // A path that still decodes after this many readings is refused: no
  // folder the tool lists is spelled that way.
  return true;
}

// The folder's entries as the listing names them, each keyed by its name, a
// folder's with a trailing `/`, in the order the realm lists them. An entry
// in a hidden folder's name is left out.
function entriesOf(
  relationships: Record<string, unknown> | undefined,
  folderPath: string,
): FileEntry[] {
  let entries: FileEntry[] = [];
  for (let [key, relationship] of Object.entries(relationships ?? {})) {
    let kind = (relationship as { meta?: { kind?: unknown } } | undefined)?.meta
      ?.kind;
    let isDirectory = kind === 'directory' || key.endsWith('/');
    let name = isDirectory && key.endsWith('/') ? key.slice(0, -1) : key;
    if (name === '' || HIDDEN_FOLDERS.includes(name)) {
      continue;
    }
    entries.push({
      name,
      path: `${folderPath}${name}${isDirectory ? '/' : ''}`,
      kind: isDirectory ? 'directory' : 'file',
    });
  }
  return entries;
}

function encodePathSegment(segment: string): string {
  return encodeURI(segment).replace(/[?#]/g, (character) =>
    encodeURIComponent(character),
  );
}

function decodedSegments(pathname: string): string[] {
  return pathname.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
}

function hasHiddenSegment(segments: readonly string[]): boolean {
  return segments.some((segment) => HIDDEN_FOLDERS.includes(segment));
}

function hiddenRefusal(argument: string): RealmRefusal {
  return invalid(
    `${argument} must not be inside ${HIDDEN_FOLDERS.map((name) => `\`${name}/\``).join(' or ')}: the connector never lists or enters one`,
  );
}

function isHttpURL(text: string): boolean {
  if (!URL.canParse(text)) {
    return false;
  }
  let { protocol } = new URL(text);
  return protocol === 'http:' || protocol === 'https:';
}

function invalid(message: string): RealmRefusal {
  return { refused: 'invalid-input', message };
}

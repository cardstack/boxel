// `boxel_create_workspace`: a new workspace owned by the signed-in user, on
// their workspace list. A thin wrapper over `RealmAccess.createWorkspace`
// (ADR 057 §1.1), with the endpoint made from what the caller gave the same
// way every time and never suffixed, so a retry whose first attempt landed is
// refused `already-exists` rather than making a second workspace (ADR 070
// §1.7).
//
// Making a workspace writes nothing in one that a writeId could name: the
// realm server takes no client request id for it, and no index pass carries
// one. So the tool mints no writeId and checks nothing, and words its
// refusals and an unknown outcome as the write core does (ADR 070 §1.1).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpTool } from '../types.ts';
import { isRealmRefusal, type RealmRefusal } from '../realm-access.ts';
import { refusedResult, toolResult } from '../tool-results.ts';
import { refusalWithNext } from '../write-core.ts';

export const CREATE_WORKSPACE_TOOL_NAME = 'boxel_create_workspace';

// What the model is told when the workspace may or may not have been made. A
// workspace joins the list only once its first index finishes, so one made by
// a call that failed or ran out of time can be missing from it; calling again
// is safe, and its `already-exists` path puts that workspace on the list.
export const CREATE_UNKNOWN_NEXT =
  'The workspace may have been created. Call `boxel_list_workspaces`; if it ' +
  "isn't there, call this tool again with the same `name` and `endpoint`, " +
  'which is safe and puts a workspace already made on the list.';

// What the model is told when the endpoint is taken: by a retry whose first
// attempt landed, or by another workspace of the user's.
export const CREATE_EXISTS_NEXT =
  'A workspace already has this endpoint. If you were retrying, your earlier ' +
  'call created it: find it with `boxel_list_workspaces`. Otherwise pick ' +
  'another endpoint.';

// The longest endpoint a workspace can have: the realm server stores the
// workspace in a folder named by it, and a file system names nothing longer.
export const MAX_ENDPOINT_LENGTH = 255;

// The longest display name a workspace may have, so the answer that echoes it
// always fits the result's size limit and a created workspace is never
// answered as too large.
export const MAX_NAME_LENGTH = 255;

const CREATE_NEXT: Partial<Record<RealmRefusal['refused'], string>> = {
  'already-exists': CREATE_EXISTS_NEXT,
  unavailable: CREATE_UNKNOWN_NEXT,
};

export const createWorkspaceTool: McpTool = {
  scope: 'boxel:write',
  replaces: ['workspaces.create'],
  differs:
    "Takes the same `name` and optional `endpoint`, but `name` is required. It answers the new workspace's URL as `workspace`. " +
    'An endpoint that exists is refused `already-exists`, so a retry is safe.',
  definition: {
    name: CREATE_WORKSPACE_TOOL_NAME,
    title: 'Create workspace',
    description:
      'Creates a new workspace owned by the signed-in user and adds it to ' +
      'their workspace list. Use it when the user wants a new workspace; ' +
      'check `boxel_list_workspaces` first for one that already fits. ' +
      "`endpoint` is the last segment of the workspace's URL: lowercase " +
      'letters, digits and hyphens, made from `name` when not given ("Team ' +
      'Notes" becomes `team-notes`), and from what is given the same way ' +
      "otherwise. Answers the new workspace's URL as `workspace`. Safe to " +
      'retry: the same input gives the same endpoint, and an endpoint that ' +
      'exists is refused `already-exists`. Read `boxel_docs` topic ' +
      '`boxel-mcp` before writing to it.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_NAME_LENGTH,
          description: "The workspace's display name.",
        },
        endpoint: {
          type: 'string',
          minLength: 1,
          description:
            "The last segment of the workspace's URL, such as `team-notes`. " +
            'Made from `name` when not given.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Create workspace',
      readOnlyHint: false,
      // It never changes or removes a workspace that exists.
      destructiveHint: false,
      // The same call again changes nothing: it is refused as existing.
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, { realmAccess }) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    let created;
    try {
      created = await realmAccess.createWorkspace(input, caller);
    } catch {
      return unknownCreate();
    }
    if (isRealmRefusal(created)) {
      return refusedResult(refusalWithNext(created, CREATE_NEXT), report);
    }
    let resource = Array.isArray(created.data) ? undefined : created.data;
    let url = resource?.id;
    if (typeof url !== 'string') {
      // A create answered with no workspace: made, by the realm's answer,
      // but at no URL the model can be told.
      return unknownCreate();
    }
    let workspace = url.endsWith('/') ? url : `${url}/`;
    return toolResult({
      saved: true,
      workspace,
      name: input.name,
      next:
        'Created. Pass its URL as `workspace` to the other tools; it opens ' +
        `on its index card, ${workspace}index.`,
    });
  },
  // The call is sent as soon as its input is read, so one that runs out of
  // time may have made the workspace.
  timedOut(): CallToolResult {
    return unknownCreate();
  },
};

function unknownCreate(): CallToolResult {
  return toolResult({ saved: 'unknown', next: CREATE_UNKNOWN_NEXT });
}

// The endpoint made from a name or a given endpoint, exactly as the host
// app's New Workspace makes it (`toWorkspaceEndpoint`), so a workspace made
// here is refused as existing where one made there has its endpoint: the
// text lowercased, its Latin letters' accents removed as lodash's `deburr`
// removes them, each run of anything but a letter or digit made one `-`, and
// no `-` at either end. The same input always gives the same endpoint.
export function deriveEndpoint(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\u00c0-\u017f]/g, (letter) => DEBURRED[letter] ?? letter)
    .replace(/[\u0300-\u036f\ufe20-\ufe2f\u20d0-\u20ff]/g, '')
    .replace(/'/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// `deburr`'s table, for the letters that are left after lowercasing: each
// plain spelling, and the letters spelled so.
const DEBURRED: Record<string, string> = Object.fromEntries(
  Object.entries({
    a: 'àáâãäåāăą',
    ae: 'æ',
    c: 'çćĉċč',
    d: 'ðďđ',
    e: 'èéêëēĕėęě',
    g: 'ĝğġģ',
    h: 'ĥħ',
    i: 'ìíîïĩīĭįı',
    ij: 'ĳ',
    j: 'ĵ',
    k: 'ķĸ',
    l: 'ĺļľŀł',
    n: 'ñńņňŋ',
    "'n": 'ŉ',
    o: 'òóôõöøōŏő',
    oe: 'œ',
    r: 'ŕŗř',
    s: 'śŝşšſ',
    ss: 'ß',
    t: 'ţťŧ',
    th: 'þ',
    u: 'ùúûüũūŭůűų',
    w: 'ŵ',
    y: 'ýÿŷ',
    z: 'źżž',
  }).flatMap(([plain, letters]) =>
    [...letters].map((letter) => [letter, plain]),
  ),
);

function inputOf(
  args: Record<string, unknown>,
): { name: string; endpoint: string } | RealmRefusal {
  let { name, endpoint, ...rest } = args;
  let invalid = (message: string, next?: string): RealmRefusal => ({
    refused: 'invalid-input',
    message,
    ...(next ? { next } : {}),
  });
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
  }
  if (typeof name !== 'string' || name.trim() === '') {
    return invalid("name must be the workspace's display name.");
  }
  if (name.trim().length > MAX_NAME_LENGTH) {
    return invalid(
      `name is ${name.trim().length} characters, over the limit of ${MAX_NAME_LENGTH}.`,
      'Call again with a shorter `name`.',
    );
  }
  if (endpoint !== undefined && typeof endpoint !== 'string') {
    return invalid("endpoint must be the last segment of the workspace's URL.");
  }
  // The messages below leave out the text they were given, which can be long
  // enough to push the refusal over the result's size limit.
  let from = endpoint?.trim() ? 'endpoint' : 'name';
  let derived = deriveEndpoint(endpoint?.trim() || name.trim());
  if (derived === '') {
    return invalid(
      `No endpoint can be made from the given ${from}: it has no letters or digits.`,
      'Call again with an `endpoint` of lowercase letters, digits and hyphens, such as `team-notes`.',
    );
  }
  if (derived.length > MAX_ENDPOINT_LENGTH) {
    return invalid(
      `The endpoint made from the given ${from} is ${derived.length} characters, over the limit of ${MAX_ENDPOINT_LENGTH}.`,
      'Call again with a shorter `endpoint`, such as `team-notes`.',
    );
  }
  return { name: name.trim(), endpoint: derived };
}

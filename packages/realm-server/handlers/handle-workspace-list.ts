import { SupportedMimeType } from '@cardstack/runtime-common';
import {
  fetchRequestFromContext,
  sendResponseForNotFound,
  setContextResponse,
} from '../middleware/index.ts';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  callerTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type {
  EditWorkspacesInput,
  WorkspacesEdited,
} from '../realm-procedures/procedures/edit-workspaces.ts';
import {
  LIST_WORKSPACES_FAILURE,
  type ListWorkspacesInput,
  type WorkspaceList,
} from '../realm-procedures/procedures/list-workspaces.ts';
import {
  READ_USER_DISPLAY_NAME_FAILURE,
  type ReadUserDisplayNameInput,
  type UserDisplayName,
} from '../realm-procedures/procedures/user-display-name.ts';

// `GET /_user-realms`: the caller's workspace list, for a caller that holds
// no Matrix token of its own. The route's codec around `listWorkspaces`
// (`realm-procedures/procedures/list-workspaces.ts`), which `serve` runs:
// the call names nothing but its caller, and each reachable realm is
// answered as its URL and whether it is archived, which is what released
// clients read; what the caller may do there stays with the procedure's
// in-process callers.
export const workspaceListCodec: ServeCodec<
  ListWorkspacesInput,
  WorkspaceList | undefined,
  UserRequester
> = {
  target: callerTarget,
  input: async () => ({}),
  async encode(ctxt, list, clearance) {
    let user = clearance.requester.bearer;
    if (list === undefined) {
      await sendResponseForNotFound(
        ctxt,
        `This server has no workspace list for ${user}`,
      );
      return;
    }
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: {
            type: 'user-realms',
            id: user,
            attributes: {
              realms: list.realms,
              reachableRealms: list.reachableRealms.map(
                ({ url, archived }) => ({ url, archived }),
              ),
            },
          },
        }),
        {
          status: 200,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
      ),
    );
  },
  failure: LIST_WORKSPACES_FAILURE,
};

// How many realms one edit may name, added and removed together.
const MAX_EDIT_REALMS = 100;

// `PATCH /_user-realms`: adds realms to the caller's workspace list and
// removes realms from it, for a client that would otherwise write the list
// to Matrix itself. The route's codec around `editWorkspaces`
// (`realm-procedures/procedures/edit-workspaces.ts`), which `serve` runs.
// Answers which realms the edit actually added and removed; 404 when this
// server keeps no list for the caller (a user of another homeserver), who
// then writes the list themselves; 503 when the list couldn't be edited.
//
// Body: `{ data: { type: 'user-realms', attributes: { add?: string[],
// remove?: string[] } } }`, each entry an http(s) URL, read only once Clear
// admits the call.
export const editWorkspacesCodec: ServeCodec<
  EditWorkspacesInput,
  WorkspacesEdited | undefined,
  UserRequester
> = {
  target: callerTarget,
  async input(ctxt) {
    let edit = parseEdit(await (await fetchRequestFromContext(ctxt)).text());
    return typeof edit === 'string'
      ? targetRefusal(ctxt, { code: 'invalid-input' }, edit)
      : edit;
  },
  async encode(ctxt, result, clearance) {
    let user = clearance.requester.bearer;
    if (!result) {
      await sendResponseForNotFound(
        ctxt,
        `This server has no workspace list for ${user}`,
      );
      return;
    }
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: { type: 'user-realms-edit', id: user, attributes: result },
        }),
        {
          status: 200,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
      ),
    );
  },
};

// The edit a request body asks for, or why it can't be made.
function parseEdit(body: string): { add: string[]; remove: string[] } | string {
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    return 'the request body is not JSON';
  }
  if (json?.data?.type !== 'user-realms') {
    return "the request body's data must have type 'user-realms'";
  }
  let attributes = json.data.attributes ?? {};
  let add = realmList(attributes.add);
  let remove = realmList(attributes.remove);
  if (add === undefined || remove === undefined) {
    return '`add` and `remove` must each be a list of http or https URLs';
  }
  if (add.length + remove.length === 0) {
    return 'the edit names no realm to add or remove';
  }
  if (add.length + remove.length > MAX_EDIT_REALMS) {
    return `an edit may name at most ${MAX_EDIT_REALMS} realms`;
  }
  if (add.some((realm) => remove.includes(realm))) {
    return 'an edit may not add and remove the same realm';
  }
  return { add, remove };
}

function realmList(value: unknown): string[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || !value.every(isHttpURL)) {
    return undefined;
  }
  return [...new Set(value)];
}

function isHttpURL(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    let { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

// `GET /_user-display-name`: the caller's display name, null when they have
// none. The route's codec around `readUserDisplayName`
// (`realm-procedures/procedures/user-display-name.ts`), which `serve` runs:
// 404 when this server keeps no account for the caller, and 503 when the
// Matrix server can't be read, never an empty answer that a caller could take
// for the real one.
export const userDisplayNameCodec: ServeCodec<
  ReadUserDisplayNameInput,
  UserDisplayName | undefined,
  UserRequester
> = {
  target: callerTarget,
  input: async () => ({}),
  async encode(ctxt, name, clearance) {
    let user = clearance.requester.bearer;
    if (!name) {
      await sendResponseForNotFound(
        ctxt,
        `This server has no display name for ${user}`,
      );
      return;
    }
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: { type: 'user-display-name', id: user, attributes: name },
        }),
        {
          status: 200,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
      ),
    );
  },
  failure: READ_USER_DISPLAY_NAME_FAILURE,
};

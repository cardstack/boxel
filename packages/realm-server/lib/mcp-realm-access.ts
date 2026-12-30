// The realm server's `RealmAccess` (`@cardstack/mcp-server/src/realm-access`),
// in process: each call the connector's tools make runs through the
// `execute` of the server whose route it shares (`Realm.execute` for a call a
// realm serves, through `runInRealm`; the realm server's `execute` for one it
// serves), cleared by that server's Clear and served by that route's
// procedure (ADR 057 §1.1, ADR 056 §1.5),
// with the requester the `/mcp` controller built for the caller, so a tool and
// the route give one answer for one user. Each procedure a call runs is held
// to `/mcp`'s Limits step (`mcp-limits.ts`): the prerender pool's rate
// bucket its descriptor names, and, for a search, the search admission gate.
// The tool call's own token, from the connection's `call` bucket, was taken
// before the tool ran (`mcpCallTaker`). Every call of the contract is served
// below; `realmAccessWith` refuses one this file doesn't name
// `not-implemented` as a value.
//
// Nothing here decides a permission: Clear refuses what the credential can't
// do, and the procedure holds each workspace's actions to the caller's
// ceiling (ADR 057 §1.2). This file only reshapes the procedure's answer into the
// contract's, and its refusal into the connector's code. A call that fails
// outright (the homeserver or the store did not answer) is refused
// `unavailable`, worded as the route words its 503, and reported to Sentry. Its
// `boxel:mcp` line names the user only by pseudonym and holds none of the
// error's text, which can carry a Matrix ID (ADR 054 §1.3).

import {
  logger,
  param,
  parseRealmsFromPayload,
  query,
  registeredRealmURL,
  POLICY_OPENS_SHARES_TITLE,
  RESOURCE_ALREADY_EXISTS_TITLE,
  rri,
  isPrefixForm,
  LINT_FAILED_RULE_ID,
  SearchBoundError,
  SearchRequestError,
  SupportedMimeType,
  type DBAdapter,
  type Expression,
  type Query,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import {
  BodyRefused,
  isRealmRefusal,
  realmAccessWith,
  type CardRead,
  type Capabilities,
  type CaptureInput,
  type CaptureResult,
  type JsonApiDocument,
  type RealmAccess,
  type RealmRefusal,
  type RealmRefusalCode,
  type StaleCard,
  type SourceFile,
  type Workspace,
  type WriteResult,
} from '@cardstack/mcp-server/src/realm-access';
import { readBytesWithin } from '@cardstack/mcp-server/src/limits';
import { sizeLimitsFromEnv } from './size-limits.ts';
import {
  ProcedureFailure,
  type ProcedureHost,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import { shownMessage } from '@cardstack/runtime-common/realm-procedures/disclose';
import type { ReachableRealm, Realm } from '@cardstack/runtime-common';
import type {
  RealmProcedure,
  RealmTarget,
} from '@cardstack/runtime-common/realm-procedures/procedure';
import { listDirectory } from '@cardstack/runtime-common/realm-procedures/procedures/list-directory';
import {
  ATOMIC_WRITE,
  ATOMIC_WRITE_FAILED,
  atomicWrite,
  type AtomicWriteCall,
} from '@cardstack/runtime-common/realm-procedures/procedures/atomic-write';
import {
  readCard,
  type CardRead as ProcedureCardRead,
} from '@cardstack/runtime-common/realm-procedures/procedures/read-card';
import {
  indexingErrors,
  type IndexingErrorsReport,
} from '@cardstack/runtime-common/realm-procedures/procedures/indexing-errors';
import {
  checkCapabilities,
  type CapabilityCheckResult,
} from '@cardstack/runtime-common/realm-procedures/procedures/check-capabilities';
import { lint } from '@cardstack/runtime-common/realm-procedures/procedures/lint';
import {
  definitionDocument,
  readDefinition,
  type DefinitionRead,
} from '@cardstack/runtime-common/realm-procedures/procedures/read-definition';
import {
  connectorReadFor,
  type FileRead,
  type ReadFileInput,
  type ScopedCSSRead,
} from '@cardstack/runtime-common/realm-procedures/procedures/read-file';
import {
  CONTENT_HASH_WHOLE_LIMIT_BYTES,
  computeContentHash,
} from '@cardstack/runtime-common/content-hash';
import type { OperationSourceBody } from '@cardstack/runtime-common/card-operations/types';
import { inferContentType } from '@cardstack/runtime-common/infer-content-type';
import {
  AUTOMATION_RUN_CARD_PREFIX,
  isAutomationRunCardPath,
  type LocalPath,
} from '@cardstack/runtime-common/paths';
import { readAutomationRunCard } from '@cardstack/runtime-common/realm-procedures/procedures/read-automation-run-card';
import {
  writeBinary,
  writeSource,
  type FileWriteInput,
  type FileWritten,
} from '@cardstack/runtime-common/realm-procedures/procedures/source-write';
import {
  deleteCard,
  deleteFile,
} from '@cardstack/runtime-common/realm-procedures/procedures/delete';
import type { WriteCall } from '@cardstack/runtime-common/realm-procedures/procedures/card-write';
import {
  runOperationsRead,
  runOperationsWrite,
  whereInBatch,
} from '@cardstack/runtime-common/realm-procedures/procedures/run-operations';
import { MCP_CHANNEL, type RealmServerMcpCaller } from './mcp-telemetry.ts';
import { pseudonym } from './oauth-provider/events.ts';
import type { ClearHost } from '../realm-procedures/clear.ts';
import {
  LIST_WORKSPACES_FAILURE,
  listWorkspaces,
} from '../realm-procedures/procedures/list-workspaces.ts';
import {
  registeredRealm,
  registeredRealmTarget,
  reportFailure,
} from '../realm-procedures/http.ts';
import {
  capture as captureProcedure,
  decodeCapture,
  type CaptureInput as CaptureCallInput,
  type CaptureOutcome,
} from '../realm-procedures/procedures/capture.ts';
import {
  CREATE_WORKSPACE_FAILURE,
  createdWorkspaceDocument,
  createWorkspace,
} from '../realm-procedures/procedures/create-workspace.ts';
import { realmCreationAttributesProblem } from '../handlers/create-realm.ts';
import {
  getRandomBackgroundURL,
  iconURLFor,
} from '@cardstack/runtime-common/realm-display-defaults';
import {
  PRERENDER_MODULE_FAILURE,
  prerenderModule,
  prerenderModuleDocument,
} from '../realm-procedures/procedures/prerender-module.ts';
import type {
  ServerCallers,
  ServerProcedure,
} from '../realm-procedures/procedure.ts';
import type { Target } from '../realm-procedures/clearance.ts';
import {
  SEARCH_FAILURE,
  searchCards,
  searchEntries,
  type PreparedSearch,
  type SearchRequestFacts,
} from '../realm-procedures/procedures/search-entries.ts';
import { execute, type RealmServerDeps } from '../realm-procedures/server.ts';
import { realmsNotFound } from './realm-routing.ts';
import { withRealmsConnectionTenant } from '../middleware/index.ts';
import {
  mcpCallLimits,
  takeMcpBucket,
  type McpCallLimits,
  type McpLimits,
} from './mcp-limits.ts';

// What a search reads of the realm server.
type SearchReads = ProcedureHost<typeof searchEntries>;

const log = logger(MCP_CHANNEL);

// What the access serves its calls with: what the realm server's Clear reads,
// with the `/mcp` resource as its OAuth resource, what each procedure it
// serves reads, and the realm this server serves that holds a URL, mounted,
// for a call that names one. The routes hand it the whole `RealmServerDeps`;
// a test hands it only this.
export type InProcessRealmAccessHost = ClearHost &
  Pick<RealmServerDeps, 'oauthResource'> &
  ProcedureHost<typeof listWorkspaces> &
  ProcedureHost<typeof searchEntries> &
  ProcedureHost<typeof prerenderModule> &
  ProcedureHost<typeof captureProcedure> &
  ProcedureHost<typeof createWorkspace> & {
    realmFor(url: URL): Promise<Realm | undefined>;
    // The rate buckets every call is held to, and where they are counted.
    mcpLimits: McpLimits;
  };

export function inProcessRealmAccess(
  host: InProcessRealmAccessHost,
): RealmAccess<RealmServerMcpCaller> {
  return realmAccessWith<RealmServerMcpCaller>({
    // Through the realm server's `execute`, as `/_federated-search` is
    // served, so the tool and the route give one answer for one caller.
    searchCards: (input, caller) =>
      runSearch(host, caller, input.realms, (realms) => ({
        procedure: searchCards,
        input: { ...IN_PROCESS_FACTS, query: input.query as Query, realms },
      })),
    searchEntries: (input, caller) =>
      runSearch(host, caller, input.realms, (realms) => ({
        procedure: searchEntries,
        input: { ...IN_PROCESS_FACTS, payload: { ...input.query, realms } },
      })),
    // Through the realm's own `execute`, as the directory route is served,
    // so the tool and the route give one answer for one user (ADR 057
    // §1.1).
    listDirectory: ({ url: named, page, omitDates, omitNames }, caller) =>
      runInRealm(host, named, listDirectory, caller, {
        input: (target) => ({ ...target, page, omitDates, omitNames }),
        // The route answers this 404.
        answer: (listing, url) =>
          listing ?? {
            refused: 'not-found',
            message: `there is no directory at ${url}`,
          },
        failure: {
          answer: 'The directory could not be listed. Try again.',
          log: 'list a directory',
        },
      }),
    // Through the realm's own `execute`, as the card+json route is served. A
    // `.json` URL names the card the file holds, the card a client following
    // the route's redirect reads. No run, no validator and no response cache
    // reach an `/mcp` read, and no prerender, so its links take their plain
    // shape.
    // A run's card, which the realm builds from the run's row, is read
    // through the run card route's own procedure, as that route serves it.
    readCard: async (input, caller) => {
      let named = URL.canParse(input.url) ? new URL(input.url) : undefined;
      let realm = named ? await host.realmFor(named) : undefined;
      // The lookup matches a realm whatever the URL's scheme, so the path is
      // read from the URL as the realm names itself, as `runInRealm` does.
      if (named && realm) {
        named.protocol = new URL(realm.url).protocol;
      }
      if (
        named &&
        realm &&
        realm.paths.inRealm(named) &&
        isAutomationRunCardPath(realm.paths.local(named))
      ) {
        let paths = realm.paths;
        return runInRealm(host, input.url, readAutomationRunCard, caller, {
          input: ({ url }) => ({
            url,
            runId: decodeURIComponent(
              paths
                .local(new URL(url))
                .slice(AUTOMATION_RUN_CARD_PREFIX.length),
            ),
          }),
          // The run card route sends no validator, so the read carries no
          // `etag`.
          answer: (document, url, realm) => ({
            document: document as unknown as JsonApiDocument,
            url,
            realm: realm.url,
          }),
          failure: {
            answer: 'The card could not be read. Try again.',
            log: 'read a card',
          },
        });
      }
      return runInRealm(host, input.url, readCard, caller, {
        input: ({ url }) => ({
          url,
          linkShape: () => ({
            skipQueryBackedExpansion: false,
            resolveLinksOnly: false,
            skipLinkAssemblyBudget: false,
          }),
          duringPrerender: false,
          clientRequestId: '',
        }),
        answer: cardDocumentOf,
        failure: {
          answer: 'The card could not be read. Try again.',
          log: 'read a card',
        },
      });
    },
    // Through the realm server's `execute`, as `/_prerender-module` is
    // served, for the realm that holds the module. The render holds
    // read-only tab tokens the caller's grant bounds, naming `/mcp` as their
    // resource (ADR 021 §1.5).
    prerenderModule: (input, caller) => runModuleCheck(host, input.url, caller),
    // Through the realm server's `execute`, as `/_create-realm` is served.
    // The input mirrors the route's attributes, and is checked as the route
    // checks them once Clear admits the caller, named from the attribute on.
    // The answer is the route's document. An endpoint that
    // exists is `already-exists`, so a retry whose first attempt landed makes
    // no second workspace.
    createWorkspace: (input, caller) =>
      runOnServer(
        host,
        createWorkspace,
        caller,
        {
          target: { kind: 'caller' },
          input: async () => {
            let problem =
              typeof input === 'object' && input !== null
                ? realmCreationAttributesProblem(input)
                : 'the workspace is named by an object';
            if (problem) {
              return invalidInput(caller, problem);
            }
            // A workspace the connector makes looks like one the app makes:
            // an icon from its name and a random wallpaper, unless the call
            // names either. A retry is still refused by its endpoint.
            if (
              input.iconURL === undefined &&
              input.backgroundURL === undefined
            ) {
              let iconURL = iconURLFor(input.name);
              return {
                ...input,
                ...(iconURL ? { iconURL } : {}),
                backgroundURL: getRandomBackgroundURL(),
              };
            }
            return input;
          },
        },
        {
          failure: CREATE_WORKSPACE_FAILURE,
          answer: async (created) => createdWorkspaceDocument(created),
        },
      ),
    // Through the realm's own `execute`, as the indexing errors route is
    // served, waiting on indexing as a request that doesn't ask to skip the
    // wait does. `touchedBy` and `waitMs` reach the procedure as the route's
    // query reads them, so the report on one write or several, and a filter
    // it refuses `invalid-input`, are the route's.
    indexingErrors: (input, caller) =>
      runInRealm(host, input.realm, indexingErrors, caller, {
        input: ({ url }) => ({
          url,
          skipIndexWait: false,
          ...(input.touchedBy !== undefined
            ? { touchedBy: input.touchedBy }
            : {}),
          ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
        }),
        answer: reportOf,
        failure: {
          answer: 'The indexing errors could not be read. Try again.',
          log: 'read indexing errors',
        },
      }),
    // Through the realm's own `execute`, in the realm that holds the module,
    // as the definition route is served, so that realm's Clear judges whether
    // the caller may read the type (ADR 057 §1.1). A module in prefix form, as
    // a definition names a field's type, reaches the procedure as the URL it
    // resolves to, and is answered in the form the call named it, as the
    // route answers it (ADR 002 §1.3).
    readDefinition: (input, caller) =>
      runInRealm(host, input.module, readDefinition, caller, {
        input: ({ url }) => ({
          codeRef: { module: rri(url), name: input.name },
        }),
        answer: (read, url) =>
          definitionDocumentOf(
            read,
            isPrefixForm(input.module) ? rri(input.module) : rri(url),
            input.name,
          ),
        failure: {
          answer: 'The definition could not be read. Try again.',
          log: 'read a definition',
        },
      }),
    // Through the realm's own `execute`, as the capability check route is
    // served, under the clearance Clear grants the call for the workspace
    // the call names (ADR 057 §1.1). The questions reach the check as the
    // route's body carries them, so a body the route would reject is
    // rejected here, and a call that asks neither kind of question is
    // answered with no answers, as the route answers `{}`. An `/mcp` caller is
    // always a signed-in user, so no anonymous source goes with them.
    checkCapabilities: ({ realm, checks, grantedPaths }, caller) =>
      runInRealm(host, realm, checkCapabilities, caller, {
        input: () => ({
          body: {
            json: {
              ...(checks !== undefined ? { checks } : {}),
              ...(grantedPaths !== undefined ? { grantedPaths } : {}),
            },
          },
        }),
        answer: capabilitiesOf,
        failure: {
          answer: 'The capabilities could not be checked. Try again.',
          log: 'check capabilities',
        },
      }),
    // Through the realm's own `execute`, as the lint route is served, under
    // the clearance Clear grants the call for the workspace it names. The
    // source and the file name reach the lint as the route's body and its
    // `X-Filename` header carry them, so a source the route refuses as empty
    // is refused here, as invalid input, and the report is the route's. A
    // lint that failed to run says nothing of the source, so it is refused
    // `unavailable` rather than passed on as an error in it.
    lint: ({ realm, filename, source }, caller) =>
      runInRealm(host, realm, lint, caller, {
        input: () => ({ source, filename }),
        answer: (report) =>
          report.messages.some(({ ruleId }) => ruleId === LINT_FAILED_RULE_ID)
            ? {
                refused: 'unavailable',
                message: 'The source could not be linted. Try again.',
              }
            : report,
        failure: {
          answer: 'The source could not be linted. Try again.',
          log: 'lint a source',
        },
      }),
    // Through the realm's own `execute`, as `POST /_atomic` is served, in the
    // workspace the call names: the batch reaches the procedure as the
    // route's body carries it, so a batch the route would refuse is refused
    // here, all or nothing. It never waits for its index pass; a tool reads
    // how indexing went separately (`indexingErrors`). No confirmation or
    // history header goes with it.
    atomicWrite: ({ realm, operations, writeId }, caller) =>
      runInRealm(host, realm, atomicWrite, caller, {
        input: ({ url }) => ({
          body: JSON.stringify({ 'atomic:operations': operations }),
          call: mcpAtomicCall(url, writeId),
        }),
        answer: ({ results }) => ({ 'atomic:results': results }),
        failure: {
          answer: ATOMIC_WRITE_FAILED,
          log: 'write files',
        },
      }),
    // Through the realm's own `execute`, as the card+source route is served,
    // under the procedure that serves the path (`connectorReadFor`), so a
    // path's posture and level are the route's, but at the permissions path,
    // which a call never names as an endpoint (ADR 057 §1.1). A name the
    // route redirects a reader
    // to another file is followed once, as a client following the route's 302
    // reads it, and cleared again for the file it resolved to. No run, no
    // source cache and no validator reach an `/mcp` read.
    readFile: async (input, caller) => {
      let { maxBytes, offset = 0 } = input;
      if (
        maxBytes !== undefined &&
        !(Number.isSafeInteger(maxBytes) && maxBytes > 0)
      ) {
        return {
          refused: 'invalid-input',
          message: `maxBytes must be a positive whole number, not ${maxBytes}`,
        };
      }
      if (!(Number.isSafeInteger(offset) && offset >= 0)) {
        return {
          refused: 'invalid-input',
          message: `offset must be a whole number of bytes, not ${offset}`,
        };
      }
      // A read that names no `maxBytes` takes what a result can hold. One
      // that names it takes up to the largest text file a write holds, so an
      // edit reads its file whole, and no more, whatever it asks for. That is
      // held to what a content hash covers whole: past it the hash samples
      // the file's ends, and an edit's version check would miss a change in
      // its middle.
      let range = {
        offset,
        maxBytes: Math.min(
          maxBytes ?? readBytesWithin(host.mcpLimits.resultBytes),
          Math.max(
            readBytesWithin(host.mcpLimits.resultBytes),
            Math.min(sizeLimitsFromEnv().file, CONTENT_HASH_WHOLE_LIMIT_BYTES),
          ),
        ),
      };
      let read = (url: string) =>
        runInRealm(host, url, sourceReadOf, caller, {
          input: ({ url }) => ({ url, clientRequestId: '' }),
          answer: (result, url, realm) =>
            sourceFileOf(result, url, realm, range),
          failure: {
            answer: 'The file could not be read. Try again.',
            log: 'read a file',
          },
        });
      let answer = await read(input.url);
      if (!isRealmRefusal(answer) && 'follow' in answer) {
        answer = await read(answer.follow);
      }
      if (!isRealmRefusal(answer) && 'follow' in answer) {
        return {
          refused: 'not-found',
          message: `there is no file at ${input.url}`,
        };
      }
      return answer;
    },
    // Through the realm's own `execute`, as the card+source and octet-stream
    // writes are served, so the tool and the route write alike and refuse
    // alike for one user (ADR 057 §1.1). The realm holds the bytes to its
    // own size limit for the file's kind. `ifMatch` reaches the write as the
    // route's `If-Match` does. The answer is where the file now is (where the card's type
    // declares its own `create`, where that minted the card), the version
    // the realm recorded for the bytes it holds, the one `readFile` reports.
    // The write carries the connector's writeId as its client request id, the
    // one `indexingErrors` takes as `touchedBy` to report on its indexing.
    writeSource: (input, caller) =>
      runInRealm(host, input.url, writeSource, caller, {
        input: ({ url }) =>
          fileWriteOf(url, SupportedMimeType.CardSource, {
            bytes: new TextEncoder().encode(input.content),
            ifMatch: input.ifMatch,
            writeId: input.writeId,
          }),
        answer: writeResultOf,
        failure: FILE_WRITE_FAILURE,
      }),
    writeBinary: async (input, caller) => {
      let call = { ifMatch: input.ifMatch, writeId: input.writeId };
      if ('bytes' in input) {
        return await runInRealm(host, input.url, writeBinary, caller, {
          input: ({ url }) =>
            fileWriteOf(url, SupportedMimeType.OctetStream, {
              bytes: input.bytes,
              ...call,
            }),
          answer: writeResultOf,
          failure: FILE_WRITE_FAILURE,
        });
      }
      // The body is opened on the realm's first read of it: after Clear and
      // after the policy gate, which a realm with a policy runs only once it
      // reads the input, so a write no grant admits fetches nothing. (A
      // `.json` file is read before its gate, to be checked.) A refusal of
      // the body, at opening or partway through, is the write's answer,
      // whatever the realm made of the body ending: a write whose body failed
      // stores nothing.
      let refused: RealmRefusal | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let open = input.open;
      try {
        let written = await runInRealm(host, input.url, writeBinary, caller, {
          input: ({ url }) =>
            fileWriteOf(url, SupportedMimeType.OctetStream, {
              stream: new ReadableStream<Uint8Array>({
                async pull(controller) {
                  try {
                    if (!reader) {
                      let opened = await open();
                      if (isRealmRefusal(opened)) {
                        throw new BodyRefused(opened);
                      }
                      reader = opened.getReader();
                    }
                    let { done, value } = await reader.read();
                    if (done) {
                      controller.close();
                    } else {
                      controller.enqueue(value);
                    }
                  } catch (error) {
                    if (error instanceof BodyRefused) {
                      refused ??= error.refusal;
                    }
                    controller.error(error);
                  }
                },
                async cancel(reason) {
                  await reader?.cancel(reason);
                },
              }),
              ...call,
            }),
          answer: writeResultOf,
          failure: FILE_WRITE_FAILURE,
        });
        return refused ?? written;
      } finally {
        // A body the realm stopped reading before its end, as it does for a
        // write it refuses, is let go.
        await reader?.cancel().catch(() => undefined);
      }
    },
    // Through the realm's own `execute`, as the card+json and card+source
    // `DELETE`s are served, so the tool and the route remove alike and refuse
    // alike for one user (ADR 057 §1.1). `ifMatch` reaches the removal as the
    // route's `If-Match` does: a card's validator (`readCard`'s `etag`) for a
    // card, a file's version (`readFile`'s `version`) for a file. A card's
    // removal waits for its own index pass within the route's bound; a file's
    // doesn't wait, and answers the URL of the file it removed. Each carries
    // the connector's writeId as its client request id, the one
    // `indexingErrors` takes as `touchedBy`.
    deleteCard: ({ url, ifMatch, writeId }, caller) =>
      runInRealm(host, url, deleteCard, caller, {
        input: ({ url }) => ({
          url,
          call: mcpWriteCall('DELETE', url, SupportedMimeType.CardJson, {
            writeId,
            ifMatch,
          }),
        }),
        answer: () => ({}),
        failure: DELETE_FAILURE,
      }),
    deleteFile: ({ url, ifMatch, writeId }, caller) =>
      runInRealm(host, url, deleteFile, caller, {
        input: ({ url }) => ({
          url,
          call: mcpWriteCall('DELETE', url, SupportedMimeType.CardSource, {
            writeId,
            ifMatch,
          }),
        }),
        answer: ({ url }) => ({ url }),
        failure: DELETE_FAILURE,
      }),
    // Through the realm's own `execute`, as `/_operations` is served: `mode`
    // picks the entry mode's procedure, so a read batch is cleared at read
    // and refuses an entry that writes, and a write batch is cleared at
    // write, as the route's `QUERY` and `POST` are. The batch waits for its
    // own indexing within the route's bound, never skipping it, so an entry
    // answers whether its indexing landed in time (`meta.indexPending`). A
    // batch holding a `callApi` is refused `forbidden`. The batch carries the
    // connector's writeId as its client request id, the one `indexingErrors`
    // takes as `touchedBy`. A write
    // entry's `data.id` is answered as a URL: a realm registered under a
    // prefix answers its ids in prefix form (`@cardstack/catalog/…`), which
    // the connector can't place in the workspace it named by URL.
    runOperations: ({ realm, mode, body, writeId }, caller) => {
      let method = mode === 'read' ? 'QUERY' : 'POST';
      return runInRealm(
        host,
        realm,
        mode === 'read' ? runOperationsRead : runOperationsWrite,
        caller,
        {
          input: ({ url }) => ({
            url,
            body: JSON.stringify(body),
            sentAsOperations: true,
            duringPrerender: false,
            call: mcpWriteCall(method, url, SupportedMimeType.BoxelOperations, {
              writeId,
            }),
          }),
          // `realm` may name a card rather than its workspace, so the answer
          // says which workspace ran the batch.
          answer: (results, _url, ran) => ({
            'atomic:results':
              mode === 'write'
                ? results['atomic:results'].map((result) =>
                    withURLId(host, result),
                  )
                : results['atomic:results'],
            writeId,
            realm: ran.url,
          }),
          failure: OPERATIONS_FAILURE,
        },
      );
    },
    // Through the realm server's `execute`, as `/_capture` is served: the
    // realm the input names is the call's target, read as the route reads
    // it, and the rest of the input, which mirrors the route's attributes, is
    // decoded only once Clear admits the caller, with `format` defaulting to
    // `isolated` where the call names none. A call that names no realm is
    // about the realm this server serves that holds its card or file, found
    // as `runInRealm` finds one, with the card or file named as that realm
    // names it. The capture's bytes are the answer. A render that failed is
    // `not-found` where the index holds no card or file by the name the call
    // gave, and `render-failed` otherwise, in the words the route gives that
    // caller. One still running when the wait ran out is `unavailable`: where
    // the job keeps its capture, a retry answers from the store, and the
    // model is told when to try again; where it doesn't (a batch, a crop, a
    // `fitted` capture, a source not yet indexed), the model is told a retry
    // draws it again from the start.
    async capture(input, caller) {
      try {
        let found = await captureTarget(host, input);
        if (isRealmRefusal(found)) {
          return found;
        }
        let { target, attributes } = found;
        let named = undefined as CaptureCallInput | undefined;
        let outcome = await runOnServer(
          host,
          captureProcedure,
          caller,
          {
            target,
            input: async () => {
              let decoded = decodeCapture(
                {
                  ...attributes,
                  format: attributes.format ?? 'isolated',
                } as Record<string, unknown>,
                target.realm,
                null,
              );
              if ('invalid' in decoded) {
                return invalidInput(caller, decoded.invalid);
              }
              named = decoded;
              return decoded;
            },
          },
          { failure: CAPTURE_FAILURE },
        );
        if (isRealmRefusal(outcome)) {
          return outcome;
        }
        let answer = capturedBytes(outcome);
        if (
          isRealmRefusal(answer) &&
          answer.refused === 'render-failed' &&
          named &&
          !(await sourceIsIndexed(host.dbAdapter, target.realm, named))
        ) {
          return {
            refused: 'not-found',
            message: `there is no ${named.kind} at ${named.target}`,
          };
        }
        return answer;
      } catch (e: unknown) {
        reportFailure(
          log,
          `could not ${CAPTURE_FAILURE.log} for user ${pseudonym(caller.oauthCaller.userId)}`,
          e,
        );
        return { refused: 'unavailable', message: CAPTURE_FAILURE.answer };
      }
    },
    async listWorkspaces(_input, caller) {
      // Through the realm server's `execute`, as the route is served.
      let list = await runOnServer(
        host,
        listWorkspaces,
        caller,
        { target: { kind: 'caller' }, input: async () => ({}) },
        {
          // The route answers this 404: this server keeps no list for the
          // user.
          notFound: 'this server keeps no workspace list for you',
          failure: LIST_WORKSPACES_FAILURE,
        },
      );
      if (isRealmRefusal(list)) {
        return list;
      }
      return {
        workspaces: list.reachableRealms.flatMap((realm) => {
          let workspace = workspaceOf(realm);
          return workspace ? [workspace] : [];
        }),
      };
    },
  });
}

// Runs a realm procedure for a call that names a URL: the one place a call
// the realm serves is reshaped for the connector (ADR 057 §1.1). The URL is
// held to a realm this server serves, and named as that realm names itself;
// the procedure's input is built from it (`input`), and the realm's `execute`
// clears the call with the realm's own Clear, as the route's is cleared, for
// the requester the `/mcp` controller built. Its refusal is mapped to the
// connector's code, and its result to the contract's answer (`answer`), which
// words what isn't there as the route does. A call that fails outright is
// `unavailable` worded by `failure`, as the route words its 503, with the
// error reported to Sentry and the user named in the log line only by
// pseudonym.
async function runInRealm<I, O, T>(
  host: InProcessRealmAccessHost,
  named: string,
  // The procedure, or how to pick it from the path the URL names in the realm
  // that holds it, as route choice picks a route's variant for the path.
  procedure:
    | RealmProcedure<I, O>
    | ((localPath: LocalPath) => RealmProcedure<I, O>),
  caller: RealmServerMcpCaller,
  {
    input,
    answer,
    failure,
  }: {
    input: (target: RealmTarget) => I | Promise<I>;
    answer: (
      result: O,
      url: string,
      realm: Realm,
    ) => T | RealmRefusal | Promise<T | RealmRefusal>;
    failure: { answer: string; log: string };
  },
): Promise<T | RealmRefusal> {
  let { requester } = caller;
  if (requester.kind !== 'user' || !requester.oauth) {
    throw new Error('/mcp called a realm without an OAuth caller');
  }
  try {
    let holding = await realmHolding(host, named);
    if ('refused' in holding) {
      return holding;
    }
    let { realm, url: inRealm } = holding;
    let target = { url: inRealm.href };
    let chosen =
      typeof procedure === 'function'
        ? procedure(realm.paths.local(inRealm))
        : procedure;
    let limits = mcpCallLimits(caller, host.mcpLimits);
    let executed;
    try {
      executed = await realm.execute(
        chosen,
        {
          requester,
          target,
          input: async () => input(target),
          transport: 'mcp',
        },
        limits.step,
      );
    } finally {
      limits.release();
    }
    if (isRefusal(executed)) {
      return connectorRefusal(executed);
    }
    return await answer(executed.result, target.url, realm);
  } catch (e: unknown) {
    if (e instanceof ProcedureFailure) {
      return failureRefusal(e);
    }
    // A body opened for a write that its source refused: the refusal it
    // carries, which is no failure of the realm's.
    if (e instanceof BodyRefused) {
      return e.refusal;
    }
    reportFailure(
      log,
      `could not ${failure.log} for user ${pseudonym(caller.oauthCaller.userId)}`,
      e,
    );
    return { refused: 'unavailable', message: failure.answer };
  }
}

// A file write that failed outright: it may have committed before it failed,
// so the model reads the file before writing it again.
const FILE_WRITE_FAILURE = {
  answer:
    'The file could not be written. Read it before writing it again: the write may have landed.',
  log: 'write a file',
};

// A removal that failed outright: it may have committed before it failed,
// so the model reads what it named before removing it again.
const DELETE_FAILURE = {
  answer:
    'It could not be deleted. Read it before deleting it again: the deletion may have landed.',
  log: 'delete a card or file',
};

// A batch that failed outright: its writes may have committed before it
// failed, so the model reads the cards it names before sending it again.
const OPERATIONS_FAILURE = {
  answer:
    'The batch could not be run. Read the cards it names before sending it again: its writes may have landed.',
  log: 'run a batch of operations',
};

// What a write reads of an `/mcp` call, as a write route's adapter decodes
// it from the route's request, for the headers an `/mcp` write has an answer
// for. The write is made through `/mcp`, which the realm's history records,
// sends the version the caller read as `If-Match` and the write's id as its
// client request id. It never asks to skip its index wait, so a read
// after it sees what it wrote.
function mcpWriteCall(
  method: string,
  url: string,
  accept: SupportedMimeType,
  { writeId, ifMatch }: { writeId: string; ifMatch?: string },
): WriteCall {
  return {
    method,
    url,
    accept,
    ifMatch: ifMatch ?? null,
    clientRequestId: writeId,
    skipsIndexWait: false,
    writeContext: { channel: 'mcp' },
    policyAuditConfirmation: null,
    // An `/mcp` caller always presents a credential, so it is never a
    // caller the realm admits without one.
    anonymousSource: {
      authorization: true,
      clientIP: null,
      infra: false,
      loggedRoute: `MCP ${method} ${url}`,
      correlationId: null,
    },
  };
}

// A file write's input, as the route's adapter decodes the route's request:
// the bytes as its body, and as its call what `mcpWriteCall` answers. It
// doesn't wait for the index: a verbatim write never does, whatever
// `skipsIndexWait` says.
function fileWriteOf(
  url: string,
  accept: SupportedMimeType,
  {
    ifMatch,
    writeId,
    ...content
  }: ({ bytes: Uint8Array } | { stream: ReadableStream<Uint8Array> }) & {
    ifMatch?: string;
    writeId: string;
  },
): FileWriteInput {
  return {
    url,
    body:
      'bytes' in content
        ? {
            stream: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(content.bytes);
                controller.close();
              },
            }),
            declaredLength: String(content.bytes.byteLength),
          }
        : { stream: content.stream, declaredLength: null },
    call: mcpWriteCall('POST', url, accept, { writeId, ifMatch }),
  };
}

// The contract's answer for a file write: where the file now is, and the
// version of the bytes it holds where the write committed them.
function writeResultOf(written: FileWritten, url: string): WriteResult {
  return {
    url: written.minted ?? url,
    ...(written.contentHash ? { version: written.contentHash } : {}),
  };
}

// What an atomic batch through `/mcp` reads of its call, where the route
// reads the request: no conditional and no confirmation, and the write's id
// as its client request id. The anonymous source is never read, since an `/mcp` caller is always
// signed in. It never waits for its index pass (`waitForIndex`;
// `skipsIndexWait` is the card routes' own switch, which a batch doesn't
// read), broadcasts its realm events as every write does, and is recorded in
// the realm's history as the connector's.
function mcpAtomicCall(url: string, writeId: string): AtomicWriteCall {
  return {
    method: 'POST',
    url,
    accept: null,
    ifMatch: null,
    clientRequestId: writeId,
    skipsIndexWait: false,
    writeContext: { channel: 'mcp' },
    policyAuditConfirmation: null,
    anonymousSource: {
      authorization: true,
      clientIP: null,
      infra: false,
      loggedRoute: `MCP ${ATOMIC_WRITE.name}`,
      correlationId: null,
    },
    waitForIndex: false,
    broadcastRealmEvents: true,
  };
}

// A write entry's result with its `data.id` as a URL, where the realm
// answered it in prefix form and a prefix here resolves it.
function withURLId(host: InProcessRealmAccessHost, result: unknown): unknown {
  if (typeof result !== 'object' || result === null) {
    return result;
  }
  let { data } = result as { data?: unknown };
  if (typeof data !== 'object' || data === null) {
    return result;
  }
  let { id } = data as { id?: unknown };
  if (typeof id !== 'string' || !isPrefixForm(id)) {
    return result;
  }
  try {
    return {
      ...result,
      data: { ...data, id: host.virtualNetwork.toURL(id).href },
    };
  } catch {
    return result;
  }
}

// The realm this server serves that holds the URL `named`, with the URL as
// that realm names it: the lookup matches a realm whatever the URL's scheme,
// so the URL takes the realm's before anything reads it. A name in prefix form
// (`@cardstack/base/string`) is resolved through the server's realm mappings
// first (ADR 002 §1.3). A name that is neither is invalid input, and one no
// realm here holds is not found.
async function realmHolding(
  host: InProcessRealmAccessHost,
  named: string,
): Promise<{ realm: Realm; url: URL } | RealmRefusal> {
  let url: URL;
  if (isPrefixForm(named)) {
    try {
      url = host.virtualNetwork.toURL(named);
    } catch {
      return {
        refused: 'not-found',
        message: `no workspace on this server holds ${named}`,
      };
    }
  } else {
    try {
      url = new URL(named);
    } catch {
      return {
        refused: 'invalid-input',
        message: `${named} is not a URL or a prefix-form name`,
      };
    }
  }
  let realm = await host.realmFor(url);
  if (realm) {
    url.protocol = new URL(realm.url).protocol;
  }
  if (!realm || !realm.paths.inRealm(url)) {
    return { refused: 'not-found', message: notHeldHere(named) };
  }
  return { realm, url };
}

// A URL no realm here holds, in the words every lookup by URL answers it with.
function notHeldHere(named: string): string {
  return `no workspace on this server holds ${named}`;
}

// The registered realm that holds a URL the call named, as the target a
// realm-server procedure runs against, and the URL as that realm spells it:
// what a call that names a card, a file or a module and no realm runs on.
async function serverTargetHolding(
  host: InProcessRealmAccessHost,
  named: string,
): Promise<
  { target: Extract<Target, { kind: 'realm' }>; url: URL } | RealmRefusal
> {
  let holding = await realmHolding(host, named);
  if ('refused' in holding) {
    return holding;
  }
  let target = await registeredRealmTarget(host.dbAdapter, holding.realm.url);
  if (!target) {
    return { refused: 'not-found', message: notHeldHere(named) };
  }
  return { target, url: holding.url };
}

// Runs a realm-server procedure for a call: the realm server's counterpart of
// `runInRealm`. The realm server's `execute` clears the call with its Clear,
// as the route's is cleared, for the requester the `/mcp` controller built,
// and holds it to `/mcp`'s Limits step. The input is decoded only once Clear
// admits the call (`call.input`), as the route's is. `answer`, where given,
// finishes the result while the call still holds what its Limits step took (a
// search
// computes the search it prepared there, in its admission slot). Its refusal
// is mapped to the connector's code, a result that isn't there is
// `not-found` worded by `notFound`, a failure the work worded is
// `unavailable` in its words, and any other call that fails outright, in
// Clear, in the work or in `answer`, is `unavailable` worded by `failure`, as
// the route words its 503.
async function runOnServer<
  I,
  O,
  C extends ServerCallers,
  H extends Partial<RealmServerDeps>,
  T = O,
>(
  host: ClearHost & NoInfer<H> & { mcpLimits: McpLimits },
  procedure: ServerProcedure<I, O | undefined, C, H>,
  caller: RealmServerMcpCaller,
  call: { target: Target; input: () => Promise<I | Refusal> },
  {
    notFound,
    failure,
    answer,
  }: {
    notFound?: string;
    failure: { answer: string; log: string };
    answer?: (result: O, limits: McpCallLimits) => Promise<T | RealmRefusal>;
  },
): Promise<T | RealmRefusal> {
  let limits = mcpCallLimits(caller, host.mcpLimits);
  try {
    let executed = await execute(
      host,
      procedure,
      {
        requester: caller.requester,
        target: call.target,
        input: call.input,
        transport: 'mcp',
      },
      limits.step,
    );
    if (isRefusal(executed)) {
      return connectorRefusal(executed);
    }
    let { result } = executed;
    if (result === undefined) {
      if (notFound === undefined) {
        throw new Error(`${procedure.descriptor.name} answered nothing`);
      }
      return { refused: 'not-found', message: notFound };
    }
    return answer ? await answer(result, limits) : (result as unknown as T);
  } catch (e: unknown) {
    if (e instanceof ProcedureFailure) {
      return failureRefusal(e);
    }
    reportFailure(
      log,
      `could not ${failure.log} of user ${pseudonym(caller.oauthCaller.userId)}`,
      e,
    );
    return { refused: 'unavailable', message: failure.answer };
  } finally {
    limits.release();
  }
}

// A module check for the connector: the realm that holds `named` is its
// target, and the check runs through `runOnServer`. The answer is the route's
// document.
async function runModuleCheck(
  host: InProcessRealmAccessHost,
  named: string,
  caller: RealmServerMcpCaller,
): Promise<JsonApiDocument | RealmRefusal> {
  let held: Awaited<ReturnType<typeof serverTargetHolding>>;
  try {
    held = await serverTargetHolding(host, named);
  } catch (e: unknown) {
    reportFailure(
      log,
      `could not ${PRERENDER_MODULE_FAILURE.log} for user ${pseudonym(caller.oauthCaller.userId)}`,
      e,
    );
    return { refused: 'unavailable', message: PRERENDER_MODULE_FAILURE.answer };
  }
  if (isRealmRefusal(held)) {
    return held;
  }
  let { target } = held;
  let url = held.url.href;
  let checked = await runOnServer(
    host,
    prerenderModule,
    caller,
    { target, input: async () => ({ url }) },
    { notFound: notHeldHere(named), failure: PRERENDER_MODULE_FAILURE },
  );
  if (isRealmRefusal(checked)) {
    return checked;
  }
  return prerenderModuleDocument(url, checked);
}

// A card read's answer as the connector's: the card's document with the
// validator the route sends as its `ETag`, the error a card's own index row
// records, or the refusal the card+json route words as a status. An `/mcp`
// read is never a run's and sends no `If-None-Match`, so it is never answered
// from what a run staged or with a 304, and a read the route would redirect
// elsewhere is a card this URL doesn't name.
function cardDocumentOf(
  read: ProcedureCardRead,
  url: string,
  realm: Realm,
): CardRead | RealmRefusal {
  // The card, as the realm names it: a `.json` spelling names the same card.
  let where = { url: url.replace(/\.json$/, ''), realm: realm.url };
  let notThere = {
    refused: 'not-found',
    message: `there is no card at ${url}`,
  } as const;
  if (read.kind !== 'assembled') {
    throw new Error(`an /mcp card read was answered ${read.kind}`);
  }
  let { assembly } = read;
  switch (assembly.kind) {
    case 'document':
      return {
        document: JSON.parse(read.runBody ?? assembly.body),
        ...(assembly.etag !== undefined ? { etag: assembly.etag } : {}),
        ...(assembly.projected ? { projected: true } : {}),
        ...where,
      };
    case 'file-meta':
      return {
        document: JSON.parse(assembly.body),
        file: true,
        realm: realm.url,
      };
    case 'not-found':
    case 'redirect':
      return notThere;
    case 'not-indexed':
      return {
        refused: 'not-found',
        message: `${url} has not finished indexing`,
      };
    case 'definition-not-ready':
      return {
        refused: 'unavailable',
        message: `${assembly.title}: ${assembly.detail}`,
      };
    case 'error': {
      let { error } = assembly;
      // The card's own row records why it failed to index: what is wrong
      // with the card, which the route answers as the error.
      if (error.fromIndexRow) {
        return {
          cardError: {
            status: error.status,
            ...(error.title !== undefined ? { title: error.title } : {}),
            message: error.message,
          },
          ...where,
        };
      }
      // A refusal of the read, as the route mirrors its status, but for a
      // 404, which it keeps for a card that isn't there.
      return {
        refused:
          error.status >= 400 && error.status <= 599 && error.status !== 404
            ? codeOfStatus(error.status)
            : 'unavailable',
        message: `cannot return card ${url}: ${error.title} - ${error.message}`,
      };
    }
  }
}

// What a search in process reads of a request: none of the headers a
// render or an instrumented client sends. Its Limits step puts it through
// the search admission gate, so its database work runs as the tenant of the
// realms it searches, as the route's does.
const IN_PROCESS_FACTS: SearchRequestFacts = {
  duringPrerender: false,
  jobPriority: null,
  prerenderJobId: null,
  consumingRealm: null,
  requestedLinkShape: 'full',
  loggingCorrelationId: null,
  withTenant: withRealmsConnectionTenant,
};

// Runs a federated search for a call: the realms it names, or with none
// named, every workspace the caller can read, each named as it is
// registered and held to the realms this server holds, as the route holds
// them; then the procedure through `runOnServer`, cleared by the realm
// server's Clear for those realms and holding a slot of the search
// admission gate from its Limits step, as the route's search does, and the
// search it prepares, computed in that slot as the tenant of the realms it
// reads. A search the gate sheds is `unavailable`, worded as the route's
// 429 is; the time budget cutting it off is `unavailable`, worded as the
// route's 408 is; and a search that fails outright is `unavailable`, worded
// as `SEARCH_FAILURE`.
async function runSearch<I>(
  host: InProcessRealmAccessHost,
  caller: RealmServerMcpCaller,
  named: readonly string[] | undefined,
  call: (realms: string[]) => {
    procedure: ServerProcedure<
      I,
      PreparedSearch,
      'user-or-anonymous',
      SearchReads
    >;
    input: I;
  },
): Promise<JsonApiDocument | RealmRefusal> {
  let realms: string[] | RealmRefusal;
  try {
    realms = await realmsToSearch(host, caller, named);
  } catch (e: unknown) {
    reportFailure(
      log,
      `could not ${SEARCH_FAILURE.log} for user ${pseudonym(caller.oauthCaller.userId)}`,
      e,
    );
    return { refused: 'unavailable', message: SEARCH_FAILURE.answer };
  }
  if (isRealmRefusal(realms)) {
    return realms;
  }
  if (realms.length === 0) {
    return { data: [], meta: { page: { total: 0 } } };
  }
  let { procedure, input } = call(realms);
  return await runOnServer(
    host,
    procedure,
    caller,
    { target: { kind: 'realms', realms }, input: async () => input },
    {
      failure: SEARCH_FAILURE,
      answer: async (prepared, limits) => {
        limits.attribute(prepared.working);
        try {
          return JSON.parse(
            await withRealmsConnectionTenant(prepared.working, () =>
              prepared.compute(),
            ),
          ) as JsonApiDocument;
        } catch (e: unknown) {
          if (e instanceof SearchBoundError) {
            return { refused: codeOfStatus(e.status), message: e.message };
          }
          throw e;
        }
      },
    },
  );
}

// The realms a search reads: the ones the call names, each named as it is
// registered, or with none named, the caller's workspaces, which may be
// none; or the refusal of a name that isn't a realm, or of a realm this
// server does not serve, as the route refuses them.
async function realmsToSearch(
  host: InProcessRealmAccessHost,
  caller: RealmServerMcpCaller,
  named: readonly string[] | undefined,
): Promise<string[] | RealmRefusal> {
  let realms: string[];
  if (named === undefined) {
    let list = await runOnServer(
      host,
      listWorkspaces,
      caller,
      { target: { kind: 'caller' }, input: async () => ({}) },
      {
        notFound: 'this server keeps no workspace list for you',
        failure: LIST_WORKSPACES_FAILURE,
      },
    );
    if (isRealmRefusal(list)) {
      return list;
    }
    return list.reachableRealms.flatMap((realm) => {
      let workspace = workspaceOf(realm);
      return workspace ? [workspace.url] : [];
    });
  }
  try {
    realms = parseRealmsFromPayload({ realms: named }, (realm) =>
      registeredRealmURL(host.virtualNetwork, realm),
    );
  } catch (e) {
    if (e instanceof SearchRequestError) {
      return { refused: 'invalid-input', message: e.message };
    }
    throw e;
  }
  let unknown = await host.federatedRealms.unregistered(realms);
  if (unknown.length > 0) {
    return { refused: 'not-found', message: realmsNotFound(unknown) };
  }
  return realms;
}

// The realm a capture is about, and the rest of its input as the route's
// attributes: the realm the call names, read as the route reads it; or, where
// it names none, the realm this server serves that holds the card or file it
// names, which is then named as that realm names it. A call naming neither a
// realm nor a card or file is about no realm, so it is invalid input.
async function captureTarget(
  host: InProcessRealmAccessHost,
  { realm, ...attributes }: CaptureInput,
): Promise<
  | {
      target: Extract<Target, { kind: 'realm' }>;
      attributes: Omit<CaptureInput, 'realm'>;
    }
  | RealmRefusal
> {
  if (realm !== undefined) {
    let target = await registeredRealm(host.dbAdapter, realm);
    if ('refused' in target) {
      return {
        refused:
          target.refused.code === 'not-found' ? 'not-found' : 'invalid-input',
        message: target.message,
      };
    }
    return { target, attributes };
  }
  let field: 'fileURL' | 'cardId' =
    attributes.fileURL != null ? 'fileURL' : 'cardId';
  let named = attributes[field];
  if (typeof named !== 'string' || !named) {
    return {
      refused: 'invalid-input',
      message: 'a capture names a card (cardId) or a file (fileURL)',
    };
  }
  let held = await serverTargetHolding(host, named);
  if (isRealmRefusal(held)) {
    return held;
  }
  return {
    target: held.target,
    attributes: { ...attributes, [field]: held.url.href },
  };
}

const CAPTURE_FAILURE = {
  answer: 'The capture could not be made. Try again.',
  log: 'make a capture',
};

// Whether the index holds the source a capture named, rendered or not, and
// not deleted: a card by its id or its URL, a file by its own URL. Read only
// once a render has failed, to tell a source that isn't there from one that
// couldn't be drawn, so a source that is there but not yet indexed reads as
// missing only when its render failed too.
async function sourceIsIndexed(
  dbAdapter: DBAdapter,
  realmURL: string,
  { kind, sourceURL }: CaptureCallInput,
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    `SELECT 1 FROM boxel_index WHERE (url =`,
    param(sourceURL),
    ...(kind === 'card' ? [`OR file_alias =`, param(sourceURL)] : []),
    `) AND realm_url =`,
    param(realmURL),
    `AND type =`,
    param(kind === 'card' ? 'instance' : 'file'),
    `AND (is_deleted = FALSE OR is_deleted IS NULL) LIMIT 1`,
  ] as Expression);
  return rows.length > 0;
}

// What the model is told of a capture that outran the wait and that the
// server won't keep once drawn, so a retry starts it over.
const CAPTURE_NOT_KEPT =
  "The capture is still rendering. A capture of this kind isn't kept, so trying again draws it again from the start.";

// A capture's answer as the connector's: its bytes, or why there are none.
function capturedBytes(outcome: CaptureOutcome): CaptureResult | RealmRefusal {
  if (outcome.kind === 'pending') {
    return {
      refused: 'unavailable',
      message: outcome.kept
        ? `The capture is still rendering. Try again in ${outcome.retryAfterSeconds} seconds.`
        : CAPTURE_NOT_KEPT,
    };
  }
  let { status, base64, contentType, error } = outcome.attributes;
  if (status !== 'ready') {
    return {
      refused: 'render-failed',
      message: error || `The capture could not be drawn (${status}).`,
    };
  }
  if (base64 === undefined || contentType === undefined) {
    throw new Error('a ready capture for /mcp carried no bytes');
  }
  return {
    contentType,
    bytes: new Uint8Array(Buffer.from(base64, 'base64')),
  };
}

// An input the route would answer 400, as the refusal Clear's own
// `invalid-input` is.
function invalidInput(caller: RealmServerMcpCaller, message: string): Refusal {
  return {
    refusal: true,
    kind: 'final',
    reason: { code: 'invalid-input' },
    requester: caller.requester,
    ...(caller.requester.kind === 'user'
      ? { effectiveUser: caller.requester.bearer }
      : {}),
    message,
  };
}

// A failure the work worded (ADR 055 §1.3), with its words, and when to call
// again where the work said (`meta.retryAfterSeconds`, which HTTP sends as
// `Retry-After`): the work reported it where it decided it, so it isn't
// reported again.
function failureRefusal(failure: ProcedureFailure): RealmRefusal {
  let retryAfter = failure.detail.meta?.retryAfterSeconds;
  return {
    refused: 'unavailable',
    message: failure.message,
    ...(typeof retryAfter === 'number'
      ? { next: waitThenCallAgain(retryAfter) }
      : {}),
  };
}

// The indexing errors report as the connector's answer: the route's JSON:API
// document, with the stored error documents' stacks kept. The route withholds
// them only from a caller the realm can't identify on a published realm
// (`Disclosure.withholdStacks`). Keeping them here relies on Clear recording
// every OAuth caller it admits as an authenticated user, so the connector
// never meets that case; no test compares the two on a published realm.
function reportOf(report: IndexingErrorsReport): JsonApiDocument {
  return report;
}

// A type's definition as the connector's answer: the document the definition
// route sends, naming the module as `module` spells it. A definition not built
// in time is `unavailable`, as the card read answers its type's, and says when
// to call again.
function definitionDocumentOf(
  read: DefinitionRead,
  module: RealmResourceIdentifier,
  name: string,
): JsonApiDocument | RealmRefusal {
  if (!read) {
    return {
      refused: 'not-found',
      message: `${module} exports no card, field or file type named ${name}`,
    };
  }
  if (read.kind === 'not-ready') {
    return {
      refused: 'unavailable',
      message: `${read.title}: ${read.detail}`,
      ...(read.retryAfterSeconds !== undefined
        ? { next: `Call again in ${read.retryAfterSeconds} seconds.` }
        : {}),
    };
  }
  return definitionDocument({ ...read.definition, module });
}

// A capability check's answer as the connector's: the same answers. A
// check refused whole (`invalid-capability-check`) is named invalid input by
// the refusal mapping, with the error's detail as its message.
function capabilitiesOf(result: CapabilityCheckResult): Capabilities {
  return result;
}

// A reachable realm as a workspace of the connection: its actions, already
// held to the caller's ceiling, as the one level the connector names, where
// `write` includes reading. A realm the connection may not read (the route
// lists it with no actions, or with `write` alone, which the realm refuses to
// grant) is not a workspace of the connection: every tool reads a workspace
// before it writes to it.
function workspaceOf({
  url,
  archived,
  actions,
}: ReachableRealm): Workspace | undefined {
  if (!actions.includes('read')) {
    return undefined;
  }
  return {
    url,
    archived,
    permission: actions.includes('write') ? 'write' : 'read',
  };
}

// A procedure's refusal as the connector's: the reason's code, named as the
// contract names it, with the message the procedure worded. Every call the
// access serves maps its refusals here, so the connector names a refusal one
// way. A reason that carries more than its code (the scopes a step-up needs)
// keeps it only in the message, which the procedure worded with it. A refusal
// Disclose masked is named and worded by its mask, as HTTP shows it, so the
// connector learns no more of it than a route's caller does.
// What the `/mcp` handler takes a tool call's token through (`takeCall`):
// one token from the caller's connection's `call` bucket, its refusal worded
// for the connector as a procedure's is.
export function mcpCallTaker(
  limits: McpLimits,
): (caller: RealmServerMcpCaller) => Promise<RealmRefusal | undefined> {
  return async (caller) => {
    let refused = await takeMcpBucket(caller, limits, undefined, 'call');
    return refused ? connectorRefusal(refused) : undefined;
  };
}

export function connectorRefusal(refusal: Refusal): RealmRefusal {
  let { shown } = refusal;
  if (shown?.as === 'not-found') {
    return { refused: 'not-found', message: shownMessage(shown)! };
  }
  if (shown?.as === 'sign-in') {
    return {
      refused: 'authentication-required',
      message: shownMessage(shown)!,
    };
  }
  // The discovery answer masks only a `HEAD`, which `/mcp` never sends, so
  // such a refusal is named by its reason. A refusal for the connection's
  // rate or the server's load says when to call again.
  let { reason } = refusal;
  // A write whose policy opens shared keys to people who aren't signed in
  // lands only with a confirmation, which `/mcp` never sends (ADR 021 §1.6),
  // so neither re-reading nor confirming gets it saved here.
  if (opensSharedKeys(reason)) {
    return {
      refused: 'forbidden',
      message: `${refusal.message.replace(/ Confirm to save it;.*$/, '')} This connection can't confirm that.`,
      next: 'Tell the user that a person has to make this change in Boxel.',
    };
  }
  let answer: RealmRefusal = {
    refused: codeOf(refusal),
    message: refusal.message,
  };
  switch (reason.code) {
    case 'rate-limited':
      return {
        ...answer,
        retryAfterSeconds: reason.retryAfterSeconds,
        next: waitThenCallAgain(reason.retryAfterSeconds),
      };
    case 'overloaded':
      return { ...answer, next: waitThenCallAgain(reason.retryAfterSeconds) };
    case 'count-unavailable':
      return { ...answer, next: 'Try again in a few seconds.' };
    // A batch's refusal names the entry it refused and the card it ran
    // against, so the model can find it in a long batch, and one turned
    // away for a limit says when to send it again. A batch that enforced its
    // base versions names every card that moved, and the version it holds.
    case 'operations-refused': {
      let where = whereInBatch(reason.error);
      if (where) {
        answer.message = `${answer.message} (${where})`;
      }
      answer.reason = reason.error.code;
      let available = reason.error.meta?.available;
      if (
        Array.isArray(available) &&
        available.every((name): name is string => typeof name === 'string')
      ) {
        answer.available = available;
      }
      // An `output` runs on what the batch committed, so a refusal there
      // comes after the write landed.
      if (reason.error.meta?.stage === 'output') {
        answer.landed = true;
      }
      let stale = staleCardsOf(reason.error.meta?.stale);
      if (answer.refused === 'version-conflict' && stale) {
        answer.stale = stale;
      }
      let retryAfterSeconds = reason.error.meta?.retryAfterSeconds;
      return typeof retryAfterSeconds === 'number'
        ? { ...answer, next: waitThenCallAgain(retryAfterSeconds) }
        : answer;
    }
    default:
      return answer;
  }
}

// The cards a batch that enforced its base versions found moved, from its
// refusal's `meta.stale` (`{ entry, id, baseVersion, version }` each).
function staleCardsOf(stale: unknown): StaleCard[] | undefined {
  if (!Array.isArray(stale)) {
    return undefined;
  }
  return stale.flatMap((each) => {
    let { id, version } = (each ?? {}) as { id?: unknown; version?: unknown };
    return typeof id === 'string'
      ? [
          {
            url: id,
            ...(typeof version === 'string' ? { contentVersion: version } : {}),
          },
        ]
      : [];
  });
}

function waitThenCallAgain(count: number): string {
  let seconds = count === 1 ? '1 second' : `${count} seconds`;
  return `Wait ${seconds}, then call this tool again.`;
}

function codeOf({ reason }: Refusal): RealmRefusalCode {
  switch (reason.code) {
    case 'authentication-required':
    case 'token-refused':
    case 'connect-session-dead':
      return 'authentication-required';
    // A token sent where the route doesn't take one, or a body too large to
    // read: the request was malformed, not unauthenticated (ADR 021 §1.5).
    case 'token-not-in-header':
    case 'form-body-too-large':
      return 'invalid-input';
    case 'forbidden':
    case 'not-a-direct-writer':
    case 'run-write-not-staged':
    case 'not-a-run':
    case 'route-not-mapped':
    case 'insufficient-scope':
    case 'assume-user':
      return 'forbidden';
    case 'archived':
      return 'archived';
    case 'ceiling-exceeded':
      return 'ceiling-exceeded';
    case 'render-credential-unavailable':
      return 'render-credential-unavailable';
    case 'invalid-input':
      return 'invalid-input';
    case 'not-found':
      return 'not-found';
    // Named as the connector names the statuses they are answered with.
    case 'conflict':
      return 'version-conflict';
    // A retry whose first attempt landed is refused so.
    case 'already-exists':
      return 'already-exists';
    case 'unprocessable':
      return 'invalid-input';
    case 'too-early':
      return 'unavailable';
    // A run's call; `/mcp` sends none. A call that can't be answered as asked.
    case 'run-staged':
      return 'invalid-input';
    case 'rate-limited':
      return 'rate-limited';
    // The connection's rate bucket could not be read, so the call was not
    // made: a realm counts only an anonymous caller's budget, which no
    // `/mcp` caller is.
    case 'count-unavailable':
      return 'rate-limit-unavailable';
    // The realm could not serve the call for want of its index, or the
    // server was running as many searches as it may; trying again later may
    // succeed.
    case 'index-unavailable':
    case 'overloaded':
      return 'unavailable';
    case 'invalid-query':
    case 'invalid-capability-check':
    case 'empty-lint-source':
    case 'invalid-automation-query':
      return 'invalid-input';
    case 'operation-refused':
    case 'operations-refused':
    case 'card-write-refused':
    case 'file-write-refused':
    case 'run-refused':
      return isAlreadyExists(reason.error)
        ? 'already-exists'
        : codeOfStatus(reason.error.status);
    // An atomic batch's refusal: an `add` of a path that already holds a file
    // is named for what the caller should do instead (edit it); the rest by
    // the status the batch answered with. A run whose row stopped it is a
    // run's refusal, which `/mcp` never makes.
    case 'atomic-write-refused': {
      let { refused } = reason;
      switch (refused.as) {
        // By the status the route answers the batch with, its lowest: a
        // batch refused for an existing path and for something else too is
        // named for the other, as HTTP answers it.
        case 'errors':
          return refused.status === 409 && refused.alreadyExists?.length
            ? 'already-exists'
            : codeOfStatus(refused.status);
        case 'card-error':
          return codeOfStatus(refused.status);
        case 'run-not-running':
          return 'authentication-required';
      }
    }
  }
}

// The realm's refusal of a write for want of the confirmation of the shared
// keys its policy change opens: a 409 titled so, by whichever write route.
function opensSharedKeys(reason: Refusal['reason']): boolean {
  switch (reason.code) {
    case 'card-write-refused':
    case 'file-write-refused':
      return (
        reason.error.status === 409 &&
        'title' in reason.error &&
        reason.error.title === POLICY_OPENS_SHARES_TITLE
      );
    case 'atomic-write-refused':
      return (
        reason.refused.as === 'card-error' &&
        reason.refused.status === 409 &&
        reason.refused.title === POLICY_OPENS_SHARES_TITLE
      );
    default:
      return false;
  }
}

// The realm's answer to a create through `/_operations`, or a card write, at
// a path that holds a file: a 409 titled so, told apart from a version
// conflict only by its title. A retry whose first attempt landed is refused
// so, and the model is told to read rather than write again, not to
// reconcile versions.
function isAlreadyExists(error: { status: number; title?: string }): boolean {
  return error.status === 409 && error.title === RESOURCE_ALREADY_EXISTS_TITLE;
}

// A refusal the realm words by its status alone (a named query's own
// refusal, a card write's, a search past its bounds), named by that status: the statuses the
// realm's routes answer a caller's request with, and `unavailable` for any
// other, since a status this map doesn't name is one the realm didn't choose
// for the caller.
function codeOfStatus(status: number): RealmRefusalCode {
  switch (status) {
    // A 405 is a method the route doesn't serve at that URL, such as a
    // card+json removal of a URL that names a file by its extension: the
    // caller's request is wrong, not the realm unavailable.
    case 400:
    case 405:
    case 413:
    case 415:
    case 422:
      return 'invalid-input';
    case 401:
      return 'authentication-required';
    case 403:
      return 'forbidden';
    case 404:
      return 'not-found';
    case 409:
    case 412:
      return 'version-conflict';
    case 429:
      return 'rate-limited';
    default:
      return 'unavailable';
  }
}

// The source read that serves a path for `/mcp` (`connectorReadFor`). The
// stylesheet serve takes a narrower input and host than the file reads, which
// `ReadFileInput` and the realm's host both satisfy, so the two are run as one.
function sourceReadOf(
  localPath: LocalPath,
): RealmProcedure<ReadFileInput, FileRead | ScopedCSSRead> {
  return connectorReadFor(localPath) as RealmProcedure<
    ReadFileInput,
    FileRead | ScopedCSSRead
  >;
}

// The part of a file a read takes: `maxBytes` from `offset`.
interface ReadRange {
  offset: number;
  maxBytes: number;
}

// The contract's answer for what a source read found: the file, the part of
// it `range` names, with the whole file's version where the realm recorded
// one or the read took all of it; another file to read
// instead, which a reader is redirected to; nothing there, worded as the
// route's 404; or a policy that did not compile, worded as the route's 500.
async function sourceFileOf(
  read: FileRead | ScopedCSSRead,
  url: string,
  realm: Realm,
  range: ReadRange,
): Promise<SourceFile | { follow: string } | RealmRefusal> {
  let notThere: RealmRefusal = {
    refused: 'not-found',
    message: `there is no file at ${url}`,
  };
  if (!read) {
    return notThere;
  }
  switch (read.kind) {
    case 'stylesheet':
      // A module built for the request, which no write names in `ifMatch`.
      return sourceFileFrom(url, 'text/javascript', read.source, range, {
        unversioned: true,
      });
    case 'staged':
      return sourceFileFrom(
        url,
        inferContentType(read.path),
        read.content,
        range,
      );
    case 'missing':
    case 'run-missing':
      return notThere;
    case 'redirect':
    case 'run-redirect':
      return { follow: realm.paths.fileURL(read.to).href };
    case 'policy-unavailable':
      return {
        refused: 'unavailable',
        message: "the workspace's policy could not be loaded",
      };
    case 'cached':
      throw new Error(`bug: an /mcp read of ${url} was answered from a cache`);
    case 'file': {
      // The `readSource` operation's own bytes, as the route sends them, so
      // the content comes from the same open as the media type and version.
      // Opened before it is read, as the route opens it, so a file the stat
      // still lists but another host has deleted is not there rather than a
      // read that fails.
      let { source } = read;
      let opened:
        | { body: OperationSourceBody | undefined; size?: number }
        | undefined = source.openBody
        ? await source.openBody()
        : { body: source.body };
      if (!opened) {
        return notThere;
      }
      if (opened.body === undefined) {
        throw new Error(`bug: a source read of ${url} for /mcp read no bytes`);
      }
      // The read stops at the end of its range and drops what it streams
      // before the range, so a page holds no more than itself in memory.
      let { bytes, from, truncated } = await bytesOf(opened.body, range);
      return sourceFileFrom(url, source.contentType, bytes, range, {
        from,
        more: truncated,
        version: source.version ?? undefined,
        size: opened.size ?? source.size ?? undefined,
      });
    }
  }
}

// A file's bytes as the contract carries them: the part `range` names, as
// text where it decodes as UTF-8 and as base64 where it doesn't, `truncated`
// where the file goes on past it. `content` is the file's start, all of it
// unless `more` says the file goes on past it (`bytesOf`), and from the byte
// `from` where `bytesOf` dropped the bytes before the range. The read carries
// the whole file's version: the one the realm recorded, else the hash of the
// whole file where `content` is all of it.
function sourceFileFrom(
  url: string,
  contentType: string,
  content: string | Uint8Array,
  { offset, maxBytes }: Pick<ReadRange, 'offset' | 'maxBytes'>,
  opts: {
    from?: number;
    more?: boolean;
    version?: string;
    size?: number;
    unversioned?: true;
  } = {},
): SourceFile | RealmRefusal {
  let bytes = typeof content === 'string' ? Buffer.from(content) : content;
  let from = opts.from ?? 0;
  let more = opts.more ?? false;
  // Content handed over whole is as long as it is; a stream `bytesOf` cut
  // short is as long as the realm says, where it knows.
  let size = opts.size ?? (more ? undefined : from + bytes.byteLength);
  let version = opts.unversioned
    ? undefined
    : (opts.version ??
      (more || from > 0 ? undefined : computeContentHash(bytes)));
  let end = offset + maxBytes - from;
  let truncated = more || bytes.byteLength > end;
  let part = bytes.subarray(Math.min(offset - from, bytes.byteLength), end);
  let file: Omit<SourceFile, 'content'> = {
    url,
    contentType,
    ...(version !== undefined ? { version } : {}),
    ...(truncated ? { truncated: true as const } : {}),
    ...((truncated || offset > 0) && size !== undefined ? { size } : {}),
  };
  if (typeof content === 'string' && offset === 0 && !truncated) {
    return { ...file, content };
  }
  // A page that starts inside a character is decoded from the character
  // after it, so it is still known as text, and refused below.
  let inside = 0;
  while (offset > 0 && inside < 3 && (part[inside] & 0xc0) === 0x80) {
    inside++;
  }
  let text = textOf(
    (truncated ? wholeCharacters(part) : part).subarray(inside),
  );
  if (text === undefined) {
    return {
      ...file,
      content: Buffer.from(part).toString('base64'),
      encoding: 'base64',
    };
  }
  if (inside > 0) {
    return {
      refused: 'invalid-input',
      message: `offset ${offset} is inside a character of ${url}`,
      next: 'The file may have changed since its last page: read it again from 0.',
    };
  }
  return { ...file, content: text };
}

// `bytes` as UTF-8 text, where they are, and undefined where they aren't. A
// byte-order mark is kept, so the text is the file's bytes exactly.
function textOf(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
}

// `bytes` without a UTF-8 character its end cuts short, so a read truncated
// inside a character still decodes as text.
function wholeCharacters(bytes: Uint8Array): Uint8Array {
  let lead = bytes.byteLength - 1;
  while (
    lead >= 0 &&
    bytes.byteLength - lead < 4 &&
    (bytes[lead] & 0xc0) === 0x80
  ) {
    lead--;
  }
  if (lead < 0) {
    return bytes;
  }
  let byte = bytes[lead];
  let length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
  return bytes.byteLength - lead < length ? bytes.subarray(0, lead) : bytes;
}

// A file's content, whatever form the realm's file adapter produced it in, up
// to the end of `range`: a stream is read only until it has given more than
// that, so a long file is never read whole, and `truncated` says there was
// more. The chunks a stream gives before `range` starts are dropped, so the
// bytes held are the range and at most one chunk before it; `from` is where
// in the file the bytes start.
async function bytesOf(
  body: OperationSourceBody,
  { offset, maxBytes }: ReadRange,
): Promise<{ bytes: Uint8Array; from: number; truncated: boolean }> {
  let end = offset + maxBytes;
  let from = 0;
  let whole =
    typeof body === 'string'
      ? Buffer.from(body)
      : body instanceof Uint8Array
        ? body
        : undefined;
  if (!whole) {
    let chunks: Uint8Array[] = [];
    let read = 0;
    for await (let chunk of body as AsyncIterable<Uint8Array | string>) {
      let bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      read += bytes.byteLength;
      if (read <= offset) {
        from = read;
        continue;
      }
      chunks.push(bytes);
      if (read > end) {
        break;
      }
    }
    whole = Buffer.concat(chunks);
  }
  return from + whole.byteLength > end
    ? { bytes: whole.subarray(0, end - from), from, truncated: true }
    : { bytes: whole, from, truncated: false };
}

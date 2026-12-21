// `prerenderCard` and `prerenderFileExtract`: the card render and the file
// extract, as procedures. The work of `POST /_prerender-card` and
// `POST /_prerender-file-extract`, whose adapter is the prerender visit codec
// (`handlers/handle-prerender-proxy.ts`): visit one card, or one file, in a
// warm tab of its realm, as the caller, and answer the card's render or the
// file's extract. Each is one pass of the prerenderer's visit, which the
// procedure asks for alone.
//
// The tab reads the realm under a session minted for the caller with what
// Clear found they may do there, so the card's or the file's definition,
// which the caller may have written, runs with all of it. Code the caller
// chose may run in a render only under a tab token, which holds it to an
// OAuth grant (ADR 021 §1.5), and these paths have none: each descriptor's
// posture (`rendersCallersCode`) has Clear refuse every credential with a
// ceiling, so an OAuth caller never gets here.

import type {
  FileExtractResponse,
  RenderResponse,
  RenderVisitResponse,
} from '@cardstack/runtime-common';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import {
  prerenderTabArgs,
  type CallerOptions,
  type PrerenderTabInput,
  type PrerenderTabReads,
} from './prerender-tab.ts';

// The two visits a user may ask for, and what each answers.
export interface PrerenderVisitResults {
  card: RenderResponse;
  'file-extract': FileExtractResponse;
}
export type PrerenderVisitKind = keyof PrerenderVisitResults;

// The card or the file to visit, in the target realm, and the caller's render
// options.
export type PrerenderVisitInput = PrerenderTabInput;

// What the procedures read: the prerenderer (unset, the server has no
// prerender proxy), and what the tab's arguments read.
type Reads = Pick<RealmServerDeps, 'prerenderer'> & PrerenderTabReads;

// What tells one visit from the other: the procedure's name, the visit pass
// it asks for and reads its answer from, which of the caller's render options
// it passes on, the JSON:API type it answers with, and its failure, worded to
// the caller and named in the log line.
const VISITS = {
  card: {
    name: 'prerenderCard',
    pass: 'cardRender',
    payload: 'card',
    options: 'none',
    type: 'prerender-result',
    failure: {
      answer: 'The card could not be rendered. Try again.',
      log: 'render a card',
    },
  },
  'file-extract': {
    name: 'prerenderFileExtract',
    pass: 'fileExtract',
    payload: 'fileExtract',
    options: 'file',
    type: 'prerender-file-extract-result',
    failure: {
      answer: 'The file could not be extracted. Try again.',
      log: 'extract a file',
    },
  },
} as const satisfies Record<
  PrerenderVisitKind,
  {
    name: string;
    pass: 'cardRender' | 'fileExtract';
    payload: keyof RenderVisitResponse;
    options: CallerOptions;
    type: string;
    failure: { answer: string; log: string };
  }
>;

export function prerenderVisitFailure(kind: PrerenderVisitKind) {
  return VISITS[kind].failure;
}

// The document a visit answers with.
export function prerenderVisitDocument<K extends PrerenderVisitKind>(
  kind: K,
  url: string,
  response: PrerenderVisitResults[K],
) {
  return {
    data: {
      type: VISITS[kind].type,
      id: url,
      attributes: response,
    },
  };
}

// One realm, read by anyone it lets read, but never with a credential that
// has a ceiling. The refusal for a caller the realm doesn't let read keeps
// the routes' wording. No connector tool reaches these, so they name no rate
// bucket.
const visitPosture: ServerDescriptor<'user'>['posture'] = {
  callers: 'user',
  rendersCallersCode: true,
  messages: {
    forbidden: (user, realm) => `${user} does not have permissions in ${realm}`,
  },
};

export const prerenderCardDescriptor: ServerDescriptor<'user'> = {
  name: VISITS.card.name,
  level: 'read',
  target: 'realm',
  posture: visitPosture,
};

export const prerenderFileExtractDescriptor: ServerDescriptor<'user'> = {
  name: VISITS['file-extract'].name,
  level: 'read',
  target: 'realm',
  posture: visitPosture,
};

function visitRun<K extends PrerenderVisitKind>(kind: K) {
  let { name, pass, payload, options } = VISITS[kind];
  return async function (
    input: PrerenderVisitInput,
    clearance: ServerClearance<UserRequester>,
    { prerenderer, ...reads }: Reads,
  ): Promise<PrerenderVisitResults[K] | Refusal> {
    if (!prerenderer) {
      throw new ProcedureFailure(
        500,
        'Prerender proxy is not configured on this realm server',
      );
    }
    let args = await prerenderTabArgs(name, options, input, clearance, reads);
    if (isRefusal(args)) {
      return args;
    }
    // A card or a file that fails to render is a result carrying its error,
    // not a throw. What throws here is the prerenderer or the database
    // failing, or a visit that came back without the pass it was asked for,
    // which the caller's transport answers and reports as the procedure's
    // failure.
    let visited = await prerenderer.prerenderVisit({
      ...args,
      renderOptions: { ...args.renderOptions, [pass]: true },
    });
    let response = visited[payload] as PrerenderVisitResults[K] | undefined;
    if (!response) {
      let unusable = visited.pageUnusableError?.error?.message;
      throw new Error(
        `Prerender visit returned no ${kind} payload${
          unusable ? `: ${unusable}` : ''
        }`,
      );
    }
    return response;
  };
}

export const prerenderCard: ServerProcedure<
  PrerenderVisitInput,
  RenderResponse,
  'user',
  Reads
> = defineProcedure(prerenderCardDescriptor, visitRun('card'));

export const prerenderFileExtract: ServerProcedure<
  PrerenderVisitInput,
  FileExtractResponse,
  'user',
  Reads
> = defineProcedure(prerenderFileExtractDescriptor, visitRun('file-extract'));

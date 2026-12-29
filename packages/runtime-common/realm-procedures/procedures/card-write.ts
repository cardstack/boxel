// `createCard` and `updateCard`: a card+json write, `POST` to a directory and
// `PATCH` of a card, as procedures (ADR 055 §1.1, §1.3). The routes serve
// them through `Realm.serve`, under the clearance the realm's Clear granted
// the call.
//
// The work resolves the write against the card or type it names, runs it
// through the policy gate where the caller is one the realm ACL declined,
// applies an archived realm's seal once the gate has decided, and commits
// it, staged in the run's overlay for an automation run (ADR 027 §1.2). The
// realm carries all of that out (`RealmProcedureHost.createCard`,
// `updateCard`); a refusal it meets comes back as a `Refusal`, a card write's
// own at the status the write chose (`card-write-refused`), and a failure
// (a 5xx) is thrown as a `ProcedureFailure`.
//
// What stays HTTP-shaped belongs to the route's codec: reading the body and
// the request's headers (`WriteCall`), the response's status and headers, and
// the write-timing line, whose stages the work times into the
// `RequestTimings` the codec hands it.

import {
  ANONYMOUS_CARD_CREATE,
  ANONYMOUS_CARD_UPDATE,
  type AnonymousSource,
} from '../../anonymous-admission.ts';
import type { WriteContext } from '../../realm-history.ts';
import type { CardResource } from '../../resource-types.ts';
import { isCardResource } from '../../card-document-shape.ts';
import type { RequestTimings } from '../../request-timings.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type { Refusal } from '../refusal.ts';
import { invalidInput } from '../work-refusal.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

// A card write consumes the ACL's outcome, so a caller the ACL declined is
// handed to the realm's policy, whose gate decides the write; it applies an
// archived realm's seal itself, once the gate has decided; a caller who isn't
// signed in is admitted where the policy opens the write to one; and an
// automation run's write is staged in its overlay, refused in Clear where the
// person the run acts as isn't a direct writer.
export const CREATE_CARD: RealmDescriptor = {
  name: 'card.create',
  level: 'write',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_CARD_CREATE,
    takesRunWrites: true,
    stagesRunWrites: 'write',
  },
};

export const UPDATE_CARD: RealmDescriptor = {
  name: 'card.update',
  level: 'write',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_CARD_UPDATE,
    takesRunWrites: true,
    stagesRunWrites: 'write',
  },
};

export interface CardWriteInput {
  // For a create, the directory the card is created under (the realm's root,
  // or one beneath it); for an update, the card.
  url: string;
  // The request's document, as sent.
  body: string;
  // What the write reads of the call beyond its document.
  call: WriteCall;
  // The stages of the write, timed as it passes them, for the route's
  // write-timing line.
  timings: RequestTimings;
}

// What a write reads of the call it serves beyond its document, as the
// route's adapter decodes it from the request (ADR 055 §1.1). The realm's
// writes read it in the helpers they share: resolution and the policy gate,
// the anonymous charge, the `If-Match` precondition and the commit's options.
export interface WriteCall {
  // The call's method and URL, as the write's refusals name them.
  method: string;
  url: string;
  // The media types the caller accepts, as sent, which a refusal of a file
  // the write can't serve names.
  accept: string | null;
  // `If-Match`, as sent: null where the call sent none.
  ifMatch: string | null;
  // The caller's own handle on the write, which the index event it produces
  // echoes, as sent.
  clientRequestId: string | null;
  // The write answers without waiting for its own index pass: its caller
  // asked not to wait, or it is made from inside a render, whose pass would
  // need the render slot that caller holds.
  skipsIndexWait: boolean;
  // Who and what the write is made through, for the realm's history.
  writeContext: WriteContext;
  // The caller asked that the write broadcast no realm events
  // (`x-boxel-realm-events: none`). Read by the verbatim file writes; absent
  // reads as false.
  realmEventsSuppressed?: boolean;
  // The confirmation a write that changes what a policy shares sends, if
  // any.
  policyAuditConfirmation: string | null;
  // Where the call comes from, for the count of a caller the realm admitted
  // without a session.
  anonymousSource: AnonymousSource;
}

// The document a create writes: the card, and the cards it side-loads.
export interface CardCreateDocument {
  data: CardResource;
  included?: CardResource[];
}

// What a write answers: the card as it now is, as the bytes of its document,
// with its modification and creation times. An update the index can speak
// for carries the validator a `GET` of the card would carry, or says the
// validator was suppressed because the card depends on another realm.
export type CardWritten =
  | {
      kind: 'created';
      body: string;
      lastModified: number | null | undefined;
      created: number | null | undefined;
    }
  | {
      kind: 'updated';
      body: string;
      lastModified: number | null | undefined;
      created: number | null | undefined;
      validator?: string;
      validatorSuppressed: boolean;
    };

// What the procedures read of the realm.
type Writes = Pick<RealmProcedureHost, 'createCard' | 'updateCard'>;

export const createCard: RealmProcedure<CardWriteInput, CardWritten, Writes> =
  defineProcedure(CREATE_CARD, create);

export const updateCard: RealmProcedure<CardWriteInput, CardWritten, Writes> =
  defineProcedure(UPDATE_CARD, update);

// The document is checked before anything is resolved: a body that is no
// card document is the caller's mistake, whatever the realm holds.
async function create(
  input: CardWriteInput,
  clearance: Clearance,
  host: Writes,
): Promise<CardWritten | Refusal> {
  let document = createDocument(input.body, clearance);
  if ('refusal' in document) {
    return document;
  }
  return await host.createCard(clearance, {
    url: input.url,
    document,
    call: input.call,
    timings: input.timings,
  });
}

// An update is admitted before its document is read, so a caller the realm
// ACL declined is told nothing about what the path holds, or about what the
// write would have made of it, before the gate has admitted them: the realm
// checks the document once it has (see `RealmProcedureHost.updateCard`).
async function update(
  input: CardWriteInput,
  clearance: Clearance,
  host: Writes,
): Promise<CardWritten | Refusal> {
  return await host.updateCard(clearance, input);
}

const NOT_CARD_JSON_API = `Request body is not valid card JSON-API`;

function createDocument(
  body: string,
  clearance: Clearance,
): CardCreateDocument | Refusal {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return invalidInput(clearance, NOT_CARD_JSON_API);
  }
  // JSON that isn't an object, such as `null`, has no `data`.
  let { data, included }: Record<string, unknown> =
    json !== null && typeof json === 'object'
      ? (json as Record<string, unknown>)
      : {};
  if (!isCardResource(data)) {
    return invalidInput(clearance, NOT_CARD_JSON_API);
  }
  let sideLoadRefusal = sideLoadsRefusal(clearance, included);
  if (sideLoadRefusal) {
    return sideLoadRefusal;
  }
  return {
    data,
    ...(included ? { included: included as CardResource[] } : {}),
  };
}

// Why a card write's side-loaded cards (`included`) can't be written, if
// they can't: a list that isn't one, or an entry that isn't a card resource.
export function sideLoadsRefusal(
  clearance: Clearance,
  included: unknown,
): Refusal | undefined {
  if (!included) {
    return undefined;
  }
  if (!Array.isArray(included)) {
    return invalidInput(
      clearance,
      `${NOT_CARD_JSON_API}: included is not array`,
    );
  }
  if (!included.every((sideLoaded) => isCardResource(sideLoaded))) {
    return invalidInput(
      clearance,
      `${NOT_CARD_JSON_API}: side-loaded data is not a valid card resource`,
    );
  }
  return undefined;
}

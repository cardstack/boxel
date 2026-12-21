import { AUTHENTICATION_REQUIRED } from '../card-operations/types.ts';
import type { RequestContext } from '../realm.ts';
import type { Refusal, ShownAs } from './refusal-value.ts';

// Disclose: what a refusal may show its caller. A check decides a refusal
// (its kind and reason); where the realm tells the caller less than that,
// the check asks Disclose to mask it, and the mask is the one thing the
// transports word (the HTTP mapper, `/mcp`'s refusal codes). Nothing else
// sets `Refusal.shown`.
//
// - Shown as not-found: a caller who may not read the realm, asking a
//   read-only route of a realm with a policy, is told the target is not
//   there, as of a card no grant admits and of one that does not exist.
// - Shown as sign-in: a call that authenticated nobody, on a route of a realm
//   with a policy that consumes the ACL's outcome, is told to authenticate in
//   the form the route's own refusals take.
// - Shown as discovery: a `HEAD` from a caller who may not read is given the
//   realm-identity answer, which says nothing about the path.
export function disclose(refusal: Refusal, shown: ShownAs): Refusal {
  return { ...refusal, shown };
}

// What a masked refusal says to its caller in words, in place of the message
// its check gave it, which names the decision the mask hides. The HTTP mapper
// words the same masks with these, and so does `/mcp`. Undefined for the
// discovery answer, which has no body.
export function shownMessage(shown: ShownAs): string | undefined {
  switch (shown.as) {
    case 'not-found':
      return `Could not find ${shown.id}`;
    case 'sign-in':
      return AUTHENTICATION_REQUIRED.detail;
    case 'discovery':
      return undefined;
  }
}

// What every response to a call tells its caller about the realm, whatever
// the response is: the realm's URL, whether the realm says it is publicly
// readable, and whether error stacks are kept out of the body. Disclose
// decides it from what Clear recorded about the call, and decides it again
// each time a step records more, so the responses read the decision and
// never the realm's permission rows or the caller's identity.
export interface Disclosure {
  realmURL: string;
  publicReadable: boolean;
  // A server stack names the realm-server's internal file layout, functions
  // and dependency versions. A published realm is a public site, so it shows
  // stacks only to a caller it can identify — any session the realm-server
  // signed, such as a signed-in Boxel user or the prerender indexing the
  // realm — and to its own in-process dispatches. On a public realm a token
  // is checked only for its signature, so a session minted for another
  // realm, or one revoked but not yet expired, still counts: the line is
  // between Boxel accounts and everyone else. Everyone else (crawlers,
  // link-preview bots, scanners) gets errors without them, and that holds
  // wherever a stack would reach the body: an error response, or a stored
  // error a 200 reports (`_indexing-errors`). The withheld stack is not lost:
  // an errored card's is kept in its index entry, and a handler's unexpected
  // exception is logged by the router.
  withholdStacks: boolean;
}

// The facts a call's disclosure is decided from.
export type DisclosureFacts = Pick<
  RequestContext,
  'realm' | 'permissions' | 'realmInternal' | 'authenticatedUser'
>;

export function disclosureOf(facts: DisclosureFacts): Disclosure {
  return {
    realmURL: facts.realm.url,
    publicReadable: Boolean(facts.permissions['*']?.includes('read')),
    withholdStacks:
      facts.realm.isPublished === true &&
      !facts.realmInternal &&
      facts.authenticatedUser === undefined,
  };
}

// A request context's facts with the disclosure they decide, for a context
// built outside Clear: the realm's own before Clear records anything, and a
// test's.
export function withDisclosure<Facts extends DisclosureFacts>(
  facts: Facts,
): Facts & { disclosure: Disclosure } {
  return { ...facts, disclosure: disclosureOf(facts) };
}

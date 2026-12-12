import { AUTHENTICATION_REQUIRED } from '../card-operations/types.ts';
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

import type { RouteOptions } from '../router.ts';
import type { Clearance, Level } from './clearance.ts';
import type { Refusal } from './refusal.ts';

// What a procedure declares about itself, beside its code: its name, the
// level it needs, and its posture, which is how it wants clearance's answer
// treated, as the route options a route registers with. A route's registration reads the level
// and the posture from here, so the two cannot drift apart. Where the
// posture depends on what the call names (a path that is a file or a
// directory), it is a function of the input.
export interface OperationDescriptor<I = unknown> {
  name: string;
  level: Level;
  posture: RouteOptions | ((input: I) => RouteOptions);
}

export function postureOf<I>(
  descriptor: OperationDescriptor<I>,
  input: I,
): RouteOptions {
  return typeof descriptor.posture === 'function'
    ? descriptor.posture(input)
    : descriptor.posture;
}

// A route's work with HTTP taken out: it takes typed input, the clearance
// the caller obtained, and a host holding what it reads of the realm
// (`Realm.procedureHost`), does the work, and returns its result or a refusal
// as a value. A target that isn't there is part of the result (`O` includes
// `undefined`), which each adapter words as it words a missing target. It
// never seeks clearance, reads a credential, builds a response or throws a
// refusal (ADR 055 §1.3). What fails rather than refuses throws.
export type Procedure<I, O, H> = (
  input: I,
  clearance: Clearance,
  host: H,
) => Promise<O | Refusal>;

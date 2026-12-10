import type { RouteOptions } from '../router.ts';
import type { Clearance } from './clearance.ts';
import type { BaseDescriptor, Procedure } from './contract.ts';

// What a procedure declares about itself, beside its code: its name, the
// level it needs, and its posture, which is how it wants clearance's answer
// treated, as the route options a route registers with. A route's registration reads the level
// and the posture from here, so the two cannot drift apart. Where the
// posture depends on what the call names (a path that is a file or a
// directory), it is a function of the input.
export interface OperationDescriptor<I = unknown> extends BaseDescriptor<
  RouteOptions | ((input: I) => RouteOptions)
> {}

export function postureOf<I>(
  descriptor: OperationDescriptor<I>,
  input: I,
): RouteOptions {
  return typeof descriptor.posture === 'function'
    ? descriptor.posture(input)
    : descriptor.posture;
}

// A realm route's work with HTTP taken out: the shared `Procedure`
// (`contract.ts`) run under a realm's `Clearance`, with a host holding what
// it reads of the realm (`Realm.procedureHost`). A target that isn't there is
// part of the result (`O` includes `undefined`), which each adapter words as
// it words a missing target.
export type RealmProcedure<I, O, H> = Procedure<I, O, Clearance, H>;

// The contract a realm and the realm server share for clearing a call and
// running its procedure (ADR 055 §1.1, ADR 056 §1.2). Each server extends
// these types with what only it has: a realm's `Clearance`
// (`clearance.ts`) and the realm server's `ServerClearance`
// (`packages/realm-server/realm-procedures/clearance.ts`), each server's
// descriptor and posture options. A field goes here only if both servers'
// types carry it, with one meaning. Types only: this file imports nothing
// that runs, and nothing from `realm.ts`.

import type { Refusal } from './refusal.ts';
import type { Requester } from './requester.ts';

// The permission a call asks for.
export type Level = 'read' | 'write' | 'administer';

// What every clearance carries, on a realm and on the realm server.
export interface BaseClearance<R extends Requester = Requester> {
  // Who is calling, as the credential the call presented identifies them.
  requester: R;
  // The user the call acts as. It is the requester's bearer, unless the
  // server that cleared the call let the caller act as another user, which
  // only a realm does (assume-user). Unset when the call authenticated
  // nobody.
  effectiveUser?: string;
  // The level Clear judged the call at.
  level: Level;
}

// What a Clear produces for a call: the clearance it grants, or its refusal.
// Tell them apart with `isRefusal`.
export type ClearOutcome<C extends BaseClearance = BaseClearance> = C | Refusal;

// What every operation declares beside its code: its name, the level it
// needs, and its posture, which is how it wants Clear's answer treated. `P`
// is the posture vocabulary of the server that runs it.
export interface BaseDescriptor<P = unknown> {
  name: string;
  level: Level;
  posture: P;
}

// An operation's work with HTTP taken out (ADR 055 §1.3). It takes typed
// input, the clearance `C` its server's Clear granted, and a host `H` holding
// what it reads of that server, does the work, and returns its result or a
// refusal as a value. It never seeks clearance, reads a credential, builds a
// response or throws a refusal. What fails rather than refuses throws.
export type Procedure<I, O, C extends BaseClearance, H> = (
  input: I,
  clearance: C,
  host: H,
) => Promise<O | Refusal>;

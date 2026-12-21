import { discardBody, type AnonymousCaller } from '../anonymous-admission.ts';
import type { RequestContext } from '../realm.ts';
import type { ResponseWithNodeStream } from '../virtual-network.ts';

// Settle: the one step after a call's work, and the one place that decides
// what the call is charged. A caller the realm's policy admitted though it
// authenticated nobody is counted against its address's anonymous budget only
// once it has been served what it asked for, so a request no grant admits, a
// redirect, and a target that isn't there cost the caller nothing. The
// realm's pipeline settles each call it answers, and so does the realm's
// `serve` for a procedure.

// How a call ended, as Settle reads it.
// - `answered`: the work ran and answered, with its result or with a refusal
//   it returned.
// - `unserved`: nothing the caller asked for was served, so nothing is
//   charged. Clear refused the call, a route returned the archived seal
//   before running anything, or the work threw one of the refusal classes
//   (the safety net of ADR 055 §1.5).
export type Ending = 'answered' | 'unserved';

// What Settle reads of the realm's anonymous admission.
export interface SettleHost {
  // Counts `cost` invocations against the caller's budget, and answers in
  // their place when they don't fit or can't be counted.
  count(
    request: Request,
    requestContext: RequestContext,
    cost: number,
  ): Promise<ResponseWithNodeStream | undefined>;
  recordRefused(request: Request, caller: AnonymousCaller): void;
}

// The response a call is answered with once it is settled. An address with
// no budget left was turned away at admission, before the request ran; one
// that spends its last unit concurrently with another request is answered
// here in the served response's place. A caller of ours is recorded and
// never counted.
export async function settle(
  call: { request: Request; context: RequestContext },
  response: ResponseWithNodeStream,
  ending: Ending,
  host: SettleHost,
): Promise<ResponseWithNodeStream> {
  let { request, context } = call;
  let caller = context.anonymousCaller;
  if (ending === 'unserved' || !caller || caller.turnedAway) {
    return response;
  }
  // A refusal raised inside a handler, such as a batch that didn't fit,
  // carries when to try again in its body; the header says the same.
  if (
    caller.retryAfterSeconds !== undefined &&
    (response.status === 429 || response.status === 503)
  ) {
    response.headers.set('Retry-After', String(caller.retryAfterSeconds));
    return response;
  }
  if (!caller.served) {
    if (response.status === 401 || request.method === 'HEAD') {
      host.recordRefused(request, caller);
    }
    return response;
  }
  if (caller.counted !== 'once-served') {
    return response;
  }
  let answer = await host.count(request, context, 1);
  if (answer) {
    await discardBody(response);
    return answer;
  }
  return response;
}

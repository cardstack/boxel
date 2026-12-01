import { Agent, type Dispatcher } from 'undici';
import { localhostLookup } from '../setup-localhost-resolver.ts';

// How long Node's fetch waits for a response's headers, and between two chunks
// of its body, when the request goes through the default dispatcher: undici's
// own defaults.
export const FETCH_DEFAULT_HEADERS_TIMEOUT_MS = 300_000;

let longRequestAgent: Agent | undefined;

// The dispatcher a prerender request is sent through when its own timeout is
// `timeoutMs`. A prerender server answers a command only once the command has
// finished, so the response's headers arrive as late as the command runs —
// for an automation run, up to its time limit. A request that may wait longer
// than fetch's default header and body timeouts goes through an agent with
// both turned off, and the request's own abort timer is what bounds it.
// Every other request keeps the default dispatcher (`undefined`).
export function dispatcherForRequestTimeout(
  timeoutMs: number,
): Dispatcher | undefined {
  if (timeoutMs <= FETCH_DEFAULT_HEADERS_TIMEOUT_MS) {
    return undefined;
  }
  return (longRequestAgent ??= new Agent({
    headersTimeout: 0,
    bodyTimeout: 0,
    // Environment mode reaches its services at *.localhost names, which the
    // default dispatcher resolves with the same lookup.
    ...(process.env.BOXEL_ENVIRONMENT
      ? { connect: { lookup: localhostLookup } }
      : {}),
  }));
}

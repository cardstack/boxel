import { Agent, type Dispatcher } from 'undici';
import { localhostLookup } from '../setup-localhost-resolver.ts';

// How long Node's fetch waits for a response's headers when the request goes
// through the default dispatcher: undici's own default, which it also applies
// between two chunks of the body.
export const FETCH_DEFAULT_HEADERS_TIMEOUT_MS = 300_000;

// A command's response sends nothing until the command has finished, and then
// sends all of it, so only the wait for its headers can outlast fetch's
// default. That timeout is off; the body keeps the default timeout between
// chunks, so a hop that stalls after its headers still fails, since the
// request's own abort timer stops once the headers arrive.
export const LONG_REQUEST_AGENT_OPTIONS = Object.freeze({
  headersTimeout: 0,
});

let longRequestAgent: Agent | undefined;

// The dispatcher a prerender request is sent through when its own timeout is
// `timeoutMs`. A prerender server answers a command only once the command has
// finished, so the response's headers arrive as late as the command runs —
// for an automation run, up to its time limit. A request that may wait longer
// than fetch's default header timeout goes through an agent with that timeout
// turned off, and the request's own abort timer is what bounds the wait.
// Every other request keeps the default dispatcher (`undefined`).
export function dispatcherForRequestTimeout(
  timeoutMs: number,
): Dispatcher | undefined {
  if (timeoutMs <= FETCH_DEFAULT_HEADERS_TIMEOUT_MS) {
    return undefined;
  }
  return (longRequestAgent ??= new Agent({
    ...LONG_REQUEST_AGENT_OPTIONS,
    // Environment mode reaches its services at *.localhost names, which the
    // default dispatcher resolves with the same lookup.
    ...(process.env.BOXEL_ENVIRONMENT
      ? { connect: { lookup: localhostLookup } }
      : {}),
  }));
}

import { SIGN_IN_AS_YOU_SCOPE } from './oauth-login.ts';

// What the CLI says when a profile signed in with OAuth asks for something an
// OAuth token can't do. Each is refused before any request is made.

// What the CLI says when a profile signed in with OAuth may not spend AI
// credits. `signInAgain` is the command that signs it in again with that
// allowed, on its own realm server (`ProfileManager.signInAgainCommand`).
export function aiCreditsRefusal(
  signInAgain = 'boxel profile add --allow-ai-credits',
): string {
  return `This profile can't spend AI credits. Sign in again with \`${signInAgain}\`.`;
}

// Thrown, before any request or in place of the realm server's refusal, when a
// profile signed in with OAuth calls a route that spends AI credits without
// `boxel:spend-credit`.
export class AiCreditsNotAllowedError extends Error {
  constructor(signInAgain?: string) {
    super(aiCreditsRefusal(signInAgain));
    this.name = 'AiCreditsNotAllowedError';
  }
}

// The same limits, said up front: in each command's help, and beside a profile
// signed in with OAuth in `boxel profile list`.
export const OAUTH_HELP_NOTES = {
  browse:
    "\nOn a profile signed in with OAuth, the realm server hands the CLI a single-use login token for the profile's account, when the profile's sign-in lets the CLI sign in as you (`boxel:sign-in-as-you`, which `boxel profile add` asks for). A profile signed in before that is told to sign in again. A published-realm card URL opens on any profile.\n",
} as const;

// What a profile signed in with OAuth can do only when its connection holds
// `boxel:sign-in-as-you`, by command. A profile signed in before the CLI asked
// for it signs in again for these.
export const SIGN_IN_AS_YOU_COMMANDS = [
  'browse',
  'capture --url-only',
  'realm list --hidden',
  'realm list --all-accessible',
] as const;

// Whether a connection's granted scope (space-separated) holds
// `boxel:sign-in-as-you`. Undefined when the scope wasn't recorded.
export function grantsSignInAsYou(
  scope: string | undefined,
): boolean | undefined {
  if (scope === undefined) {
    return undefined;
  }
  return scope.split(/\s+/).includes(SIGN_IN_AS_YOU_SCOPE);
}

// A realm server refuses an OAuth token whose connection doesn't allow what a
// route needs with `403` and a bearer challenge naming `insufficient_scope`
// and the scopes that would admit it (RFC 6750 §3). The CLI's own sign-in
// always asks for `boxel:read` and `boxel:write`, so this mostly guards a
// connection made another way. A challenge naming no scope means no OAuth
// token can do it at all, such as a route that needs the realm's administer
// permission. Returns what to tell the user for such a response, and
// undefined for any other.
export function describeInsufficientScope(
  response: Response,
  action: string,
  signInAgain = 'boxel profile add',
): string | undefined {
  if (response.status !== 403) {
    return undefined;
  }
  let challenge = response.headers.get('www-authenticate') ?? '';
  if (!/error="insufficient_scope"/.test(challenge)) {
    return undefined;
  }
  let needed = /scope="([^"]*)"/.exec(challenge)?.[1]?.trim();
  if (!needed) {
    return `${action} can't be done with an OAuth connection. Do it in the Boxel app instead.`;
  }
  return (
    `${action} needs a connection that allows ${needed.split(/\s+/).join(' or ')}, ` +
    `and this profile's OAuth connection doesn't. Run \`${signInAgain}\` again to get one that does.`
  );
}

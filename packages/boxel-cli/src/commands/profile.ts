import type { Profile, ProfileManager } from '../lib/profile-manager.ts';
import {
  getProfileManager,
  formatProfileBadge,
  getDomainFromMatrixId,
  getEnvironmentFromMatrixId,
  getUsernameFromMatrixId,
  matrixProfileRetiredMessage,
  PASSWORD_ENV_VARS,
  passwordFromEnv,
  signInAgainCommand,
  signInKind,
} from '../lib/profile-manager.ts';
import { matrixLogout } from '../lib/auth.ts';
import { ENVIRONMENTS, type EnvironmentDefaults } from '../lib/environments.ts';
import {
  SIGN_IN_AS_YOU_COMMANDS,
  grantsSignInAsYou,
} from '../lib/oauth-refusals.ts';
import {
  ensurePersonalRealmWithOAuth,
  type EnsurePersonalRealmResult,
} from '../lib/personal-realm.ts';
import { prompt } from '../lib/prompt.ts';
import {
  grantsSpendCredit,
  oauthDeviceLogin,
  oauthLogin,
  revokeConnection,
  type OAuthLoginOptions,
  type OAuthLoginResult,
} from '../lib/oauth-login.ts';
import { secureSignOut } from '../lib/secure-session.ts';
import {
  FG_GREEN,
  FG_YELLOW,
  FG_CYAN,
  FG_MAGENTA,
  FG_RED,
  DIM,
  BOLD,
  RESET,
} from '../lib/colors.ts';

export interface ProfileCommandOptions {
  user?: string;
  password?: string;
  name?: string;
  matrixUrl?: string;
  realmServerUrl?: string;
  // Commander sets this to false for `--no-browser`. Undefined means the
  // default: sign in through the browser. On an OAuth sign-in it signs in
  // with a code on another device instead; on a Matrix sign-in it asks for a
  // username and password in the terminal.
  browser?: boolean;
  // `--oauth`: accepted and does nothing, so scripts that pass it keep
  // working: `profile add` signs in with OAuth unless -u, -p or --host-url
  // ask for Matrix, which it refuses alongside.
  oauth?: boolean;
  // `--allow-ai-credits`: on an OAuth sign-in, also let the connection spend
  // the user's AI credits.
  allowAiCredits?: boolean;
  hostUrl?: string;
  staging?: boolean;
  production?: boolean;
  local?: boolean;
  // `profile list --json`: emit the full profile set as machine-readable JSON
  // for programmatic callers, so nothing has to parse the decorated human
  // listing.
  json?: boolean;
}

// Validate and normalize a URL provided by the user via --matrix-url,
// --realm-server-url, or --host-url. Returns the trimmed input on success;
// exits 1 with a clear message otherwise. Without this, downstream code
// (fetch, realm auth, etc.) would throw on invalid input far away from where
// the value was entered.
function validateUrl(input: string, label: string): string {
  const trimmed = input.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    console.error(
      `${FG_RED}Error:${RESET} ${label} "${input}" is not a valid URL.`,
    );
    process.exit(1);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    console.error(
      `${FG_RED}Error:${RESET} ${label} "${input}" must use http:// or https://.`,
    );
    process.exit(1);
  }
  return trimmed;
}

// Matches scripts/env-slug.sh: lowercase, "/" -> "-", strip chars outside
// [a-z0-9-], collapse runs of "-", trim leading/trailing "-".
export function computeEnvSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/\//g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Derive URLs from BOXEL_ENVIRONMENT using the same ".${slug}.localhost"
// pattern that mise-tasks/lib/env-vars.sh produces for env-mode local dev.
export function resolveBoxelEnvironment(): EnvironmentDefaults | null {
  const raw = process.env.BOXEL_ENVIRONMENT;
  if (!raw || !raw.trim()) return null;
  const slug = computeEnvSlug(raw);
  if (!slug) {
    console.error(
      `${FG_RED}Error:${RESET} BOXEL_ENVIRONMENT="${raw}" contains no slug characters (expected letters, digits, or "-").`,
    );
    process.exit(1);
  }
  return {
    domain: `${slug}.localhost`,
    matrixUrl: `https://matrix.${slug}.localhost`,
    realmServerUrl: `https://realm-server.${slug}.localhost/`,
  };
}

// Which rule picked the environment. Only 'default' means nothing in the
// invocation named one, which is the signal `profile add` uses to tell an
// unstated environment (sign in to production) apart from a stated one.
export type EnvironmentSource =
  | 'flag'
  | 'matrix-id'
  | 'boxel-environment'
  | 'default';

export interface ResolvedEnvironment {
  environment: EnvironmentDefaults;
  source: EnvironmentSource;
  // The validated URL flags on their own, before the environment filled in
  // whatever they left out.
  overrides: { matrixUrl?: string; realmServerUrl?: string; appUrl?: string };
}

// The Matrix ID domain for a homeserver reachable at `matrixUrl`, used when a
// bare --matrix-url is the only thing said about where the account lives. A
// leading "matrix"-ish label is dropped because that is how a homeserver
// delegates a shorter server name — matrix.boxel.ai serves boxel.ai, and
// matrix-staging.stack.cards serves stack.cards.
function domainFromMatrixUrl(matrixUrl: string): string {
  // validateUrl already parsed this, so the constructor can't throw. The
  // fallback covers a parseable URL with an empty hostname ("http:///path").
  const { hostname } = new URL(matrixUrl);
  return hostname.replace(/^matrix[^.]*\./, '') || 'custom';
}

// Decide which environment `profile add` targets, so the interactive and
// non-interactive paths share one answer. Precedence:
//
//   1. --matrix-url / --realm-server-url / --host-url (per-field override)
//   2. --staging / --local / --production
//   3. the -u Matrix ID's domain, when it's one we recognize
//   4. BOXEL_ENVIRONMENT
//   5. production
//
// A recognized Matrix ID domain outranks BOXEL_ENVIRONMENT because the mise
// tasks export that variable, so it lingers in a shell: letting it win would
// point a profile for @user:boxel.ai at matrix.<slug>.localhost, leaving the
// profile's Matrix ID and URLs describing different environments.
export function resolveEnvironment(
  options: ProfileCommandOptions,
): ResolvedEnvironment {
  const matrixUrl = options.matrixUrl
    ? validateUrl(options.matrixUrl, '--matrix-url')
    : undefined;
  const realmServerUrl = options.realmServerUrl
    ? validateUrl(options.realmServerUrl, '--realm-server-url')
    : undefined;
  const appUrl = options.hostUrl
    ? validateUrl(options.hostUrl, '--host-url')
    : undefined;

  const presets = (['production', 'staging', 'local'] as const).filter(
    (name) => options[name],
  );
  if (presets.length > 1) {
    console.error(
      `${FG_RED}Error:${RESET} Pass at most one of --production, --staging, --local (got ${presets
        .map((name) => `--${name}`)
        .join(', ')}).`,
    );
    process.exit(1);
  }

  const matrixIdEnv = options.user
    ? getEnvironmentFromMatrixId(options.user)
    : 'unknown';
  // BOXEL_ENVIRONMENT is read only where it could still decide something:
  // nothing higher has, and it has something left to give. With -u naming the
  // Matrix ID and both URLs overridden there is nothing left to fill, and a
  // value that slugs to empty exits 1 — which must not kill a scripted run
  // that already specified everything. Without -u it stays in play even when
  // both URLs are given, because `domain` is still open and no flag names it:
  // the terminal sign-in path builds the Matrix ID as "@<username>:<domain>".
  const boxelEnvironment =
    presets.length === 0 &&
    matrixIdEnv === 'unknown' &&
    (!options.user || !matrixUrl || !realmServerUrl)
      ? resolveBoxelEnvironment()
      : null;

  let base: EnvironmentDefaults;
  let source: EnvironmentSource;
  if (presets.length === 1) {
    base = ENVIRONMENTS[presets[0]];
    source = 'flag';
  } else if (matrixIdEnv !== 'unknown') {
    base = ENVIRONMENTS[matrixIdEnv];
    source = 'matrix-id';
  } else if (boxelEnvironment) {
    base = boxelEnvironment;
    source = 'boxel-environment';
  } else {
    base = ENVIRONMENTS.production;
    source = 'default';
  }

  return {
    source,
    overrides: { matrixUrl, realmServerUrl, appUrl },
    environment: {
      // With nothing else naming an environment, --matrix-url is all we know
      // about where the account lives, so the Matrix ID domain comes from it
      // rather than from production's boxel.ai.
      domain:
        source === 'default' && matrixUrl
          ? domainFromMatrixUrl(matrixUrl)
          : base.domain,
      matrixUrl: matrixUrl ?? base.matrixUrl,
      realmServerUrl: realmServerUrl ?? base.realmServerUrl,
      appUrl: appUrl ?? base.appUrl,
      ...(appUrl ? { signInOnHostApp: true } : {}),
    },
  };
}

// `deps` stands in for the sign-ins and the profile store in tests.
export async function profileCommand(
  subcommand?: string,
  arg?: string,
  options?: ProfileCommandOptions,
  deps: AddProfileDeps & { manager?: ProfileManager } = {},
): Promise<void> {
  const { manager = getProfileManager(), ...signInDeps } = deps;

  switch (subcommand) {
    case 'list':
      await listProfiles(manager, { json: options?.json });
      break;

    case 'add': {
      // Retired with stored Matrix tokens: a password on the command line
      // lingers in shell history, and the host app's own sign-in page signed
      // the CLI in with a Matrix token.
      if (options?.password) {
        console.error(
          `${FG_RED}Error:${RESET} -p/--password is no longer accepted. ` +
            `For a job with nobody to sign in, set BOXEL_PASSWORD and pass -u. ` +
            `To sign in yourself, run \`boxel profile add\`.`,
        );
        process.exitCode = 1;
        return;
      }
      if (options?.hostUrl) {
        console.error(
          `${FG_RED}Error:${RESET} --host-url signed in with Matrix, which the CLI no longer does. ` +
            `Run \`boxel profile add\` to sign in with OAuth.`,
        );
        process.exitCode = 1;
        return;
      }
      if (options?.user && options?.oauth) {
        console.error(
          `${FG_RED}Error:${RESET} --oauth signs in with OAuth, ` +
            `so it can't be combined with -u/--user, which signs in with a password.`,
        );
        process.exitCode = 1;
        return;
      }
      if (options?.user && options?.allowAiCredits) {
        console.error(
          `${FG_RED}Error:${RESET} --allow-ai-credits lets an OAuth connection spend your AI credits, ` +
            `and -u/--user signs in with a password, which can spend them already.`,
        );
        process.exitCode = 1;
        return;
      }
      const password = passwordFromEnv();
      if (options?.user && !password) {
        console.error(
          `${FG_RED}Error:${RESET} -u/--user signs in with the password in ` +
            `${PASSWORD_ENV_VARS.join(' or ')}, and neither is set. ` +
            `To sign in yourself, run \`boxel profile add\` without -u.`,
        );
        process.exitCode = 1;
        return;
      }
      const { environment, source, overrides } = resolveEnvironment(
        options ?? {},
      );
      if (source === 'boxel-environment') {
        console.log(
          `${DIM}Using BOXEL_ENVIRONMENT=${process.env.BOXEL_ENVIRONMENT}${RESET}`,
        );
      }
      if (!options?.user) {
        await addOAuthProfile(manager, environment, signInDeps, {
          browser: options?.browser,
          allowAiCredits: options?.allowAiCredits === true,
          name: options?.name,
        });
      } else {
        // A -u Matrix ID whose domain we don't recognize, with nothing else
        // naming an environment, is a mistake rather than a request for
        // production: pass only what the caller actually specified so
        // ProfileManager raises its "Unknown domain ... provide explicit
        // --matrix-url and --realm-server-url" error, instead of trying to
        // log in to boxel.ai as an account that can't live there.
        const urls = source === 'default' ? overrides : environment;
        await addProfileNonInteractive(
          manager,
          options.user,
          password!,
          options.name,
          urls.matrixUrl,
          urls.realmServerUrl,
          signInDeps,
        );
      }
      break;
    }

    case 'switch':
      if (!arg) {
        console.error(
          `${FG_RED}Error:${RESET} Please specify a profile to switch to.`,
        );
        console.log(`Usage: boxel profile switch <profile-id>`);
        console.log(`\nAvailable profiles:`);
        await listProfiles(manager);
        process.exit(1);
      }
      await switchProfile(manager, arg);
      break;

    case 'remove':
      if (!arg) {
        console.error(
          `${FG_RED}Error:${RESET} Please specify a profile to remove.`,
        );
        process.exit(1);
      }
      await removeProfile(manager, arg);
      break;

    case 'migrate':
      await migrateFromEnv(manager);
      break;

    default:
      manager.printStatus();
      await suggestOAuthSignIn(manager);
      console.log(`\n${DIM}Commands:${RESET}`);
      console.log(
        `  ${FG_CYAN}boxel profile list${RESET}      List all profiles`,
      );
      console.log(
        `  ${FG_CYAN}boxel profile add${RESET}       Add a new profile`,
      );
      console.log(
        `  ${FG_CYAN}boxel profile switch${RESET}    Switch active profile`,
      );
      console.log(
        `  ${FG_CYAN}boxel profile remove${RESET}    Remove a profile`,
      );
      console.log(
        `  ${FG_CYAN}boxel profile migrate${RESET}   Import from .env file`,
      );
  }
}

// `profile list` is the discovery command: an agent or script asking "does
// this profile exist?" needs the complete set, so it always lists every saved
// profile \u2014 no truncation, and the human view names the total so a reader can
// see the listing is complete rather than inferring it. `--json` gives
// programmatic callers the same complete set without a decorated listing to
// parse.
//
// When the store exists but can't be read, that is reported (a stderr message,
// or an `error` field in `--json`) and the command exits non-zero, rather than
// presenting an unreadable store as an empty one \u2014 an unreadable store must not
// read as "no such profile".
export async function listProfiles(
  manager: ProfileManager,
  options?: { json?: boolean },
): Promise<void> {
  const profiles = manager.listProfiles();
  const activeId = manager.getActiveProfileId();
  const loadError = manager.getLoadError();

  if (options?.json) {
    const output = {
      ...(loadError ? { error: loadError } : {}),
      activeProfile: activeId,
      profiles: profiles.map((id) => {
        const profile = manager.getProfile(id)!;
        return {
          id,
          displayName: profile.displayName,
          environment: getEnvironmentFromMatrixId(id),
          domain: getDomainFromMatrixId(id),
          matrixUrl: profile.matrixUrl,
          realmServerUrl: profile.realmServerUrl,
          signIn: signInKind(profile),
          ...(profile.oauth
            ? {
                connectionEndsAt: profile.oauth.connectionEndsAt,
                canSpendAiCredits:
                  grantsSpendCredit(profile.oauth.scope) ?? null,
                unavailableCommands:
                  grantsSignInAsYou(profile.oauth.scope) === true
                    ? []
                    : [...SIGN_IN_AS_YOU_COMMANDS],
              }
            : {}),
          active: id === activeId,
        };
      }),
    };
    console.log(JSON.stringify(output, null, 2));
    if (loadError) {
      process.exitCode = 1;
    }
    return;
  }

  if (loadError) {
    console.error(`\n${FG_RED}Error:${RESET} ${loadError}`);
    process.exitCode = 1;
    return;
  }

  if (profiles.length === 0) {
    console.log(`\n${FG_YELLOW}No profiles configured.${RESET}`);
    console.log(`Run ${FG_CYAN}boxel profile add${RESET} to create one.`);
    return;
  }

  const count = profiles.length;
  console.log(
    `\n${BOLD}Saved Profiles${RESET} ${DIM}(${count} ${
      count === 1 ? 'profile' : 'profiles'
    })${RESET}\n`,
  );

  for (const id of profiles) {
    const profile = manager.getProfile(id)!;
    const isActive = id === activeId;
    const env = getEnvironmentFromMatrixId(id);

    const marker = isActive ? `${FG_GREEN}\u2605${RESET} ` : '  ';
    const domain = getDomainFromMatrixId(id);
    const envColor = env === 'production' ? FG_MAGENTA : FG_CYAN;

    console.log(`${marker}${BOLD}${id}${RESET}`);
    console.log(`    ${DIM}Name:${RESET} ${profile.displayName}`);
    console.log(`    ${DIM}Environment:${RESET} ${envColor}${domain}${RESET}`);
    console.log(`    ${DIM}Realm Server:${RESET} ${profile.realmServerUrl}`);
    console.log(`    ${DIM}Sign-in:${RESET} ${describeSignIn(profile)}`);
    if (profile.oauth && grantsSignInAsYou(profile.oauth.scope) !== true) {
      console.log(
        `    ${DIM}Sign in again to use:${RESET} ${SIGN_IN_AS_YOU_COMMANDS.map((c) => `boxel ${c}`).join(', ')}`,
      );
    }
    console.log('');
  }

  if (activeId) {
    console.log(`${DIM}\u2605 = active profile${RESET}`);
  }
}

// How a profile is signed in, for the listing. An OAuth connection names when
// it ends, and warns once that is close.
const CONNECTION_ENDING_WARNING_MS = 3 * 24 * 60 * 60 * 1000;

export function describeSignIn(
  profile: Profile,
  now: number = Date.now(),
): string {
  if (!profile.oauth) {
    return profile.passwordFromEnv
      ? `Password, from ${PASSWORD_ENV_VARS.join(' or ')}`
      : `Matrix, ${FG_RED}no longer supported${RESET}. Run \`${signInAgainCommand(profile)}\` to sign in again.`;
  }
  const ends = Date.parse(profile.oauth.connectionEndsAt);
  const signInAgain = `\`${signInAgainCommand(profile)}\``;
  if (!(ends > now)) {
    return `OAuth, ${FG_RED}ended ${new Date(ends).toLocaleString()}${RESET}. Run ${signInAgain} to sign in again.`;
  }
  const when = new Date(ends).toLocaleString();
  if (ends - now <= CONNECTION_ENDING_WARNING_MS) {
    return `OAuth, ${FG_YELLOW}ends ${when}${RESET}. Run ${signInAgain} to sign in again before then.`;
  }
  return `OAuth, ends ${when}${describeProfileAiCredits(profile)}`;
}

// For the listing: whether an OAuth profile may spend AI credits.
function describeProfileAiCredits(profile: Profile): string {
  return grantsSpendCredit(profile.oauth?.scope) === true
    ? ', may spend AI credits'
    : '';
}

// What adding a profile reaches beyond this module. Tests stand in for the
// browser and for the person at the terminal through it.
export interface AddProfileDeps {
  secureSignOut?: typeof secureSignOut;
  prompt?: (question: string) => Promise<string>;
  // Whether a person is at the terminal to answer questions. A coding agent or
  // a script runs the CLI without a TTY, and a question asked there is never
  // answered.
  isTty?: () => boolean;
  oauthLogin?: (options: OAuthLoginOptions) => Promise<OAuthLoginResult>;
  oauthDeviceLogin?: (options: OAuthLoginOptions) => Promise<OAuthLoginResult>;
  // Whether this computer has no browser in front of the user: a terminal
  // reached over SSH, or Linux with no display.
  noBrowserHere?: () => boolean;
  revokeConnection?: typeof revokeConnection;
  matrixLogout?: typeof matrixLogout;
  ensurePersonalRealmWithOAuth?: typeof ensurePersonalRealmWithOAuth;
}

interface AddProfileContext {
  secureSignOut: typeof secureSignOut;
  prompt: (question: string) => Promise<string>;
  interactive: boolean;
  oauthLogin: (options: OAuthLoginOptions) => Promise<OAuthLoginResult>;
  oauthDeviceLogin: (options: OAuthLoginOptions) => Promise<OAuthLoginResult>;
  noBrowserHere: boolean;
  revokeConnection: typeof revokeConnection;
  matrixLogout: typeof matrixLogout;
  ensurePersonalRealmWithOAuth: typeof ensurePersonalRealmWithOAuth;
}

function addProfileContext(deps: AddProfileDeps): AddProfileContext {
  return {
    secureSignOut: deps.secureSignOut ?? secureSignOut,
    prompt: deps.prompt ?? prompt,
    interactive: (deps.isTty ?? (() => Boolean(process.stdin.isTTY)))(),
    oauthLogin: deps.oauthLogin ?? oauthLogin,
    oauthDeviceLogin: deps.oauthDeviceLogin ?? oauthDeviceLogin,
    noBrowserHere: (deps.noBrowserHere ?? (() => noBrowserHere()))(),
    revokeConnection: deps.revokeConnection ?? revokeConnection,
    matrixLogout: deps.matrixLogout ?? matrixLogout,
    ensurePersonalRealmWithOAuth:
      deps.ensurePersonalRealmWithOAuth ?? ensurePersonalRealmWithOAuth,
  };
}

// Said when an OAuth sign-in replaces a profile that stores a Matrix token.
const OAUTH_REPLACES_MATRIX =
  'This replaces a profile signed in with Matrix, and signs its Matrix token out.';

// Said whenever a password profile is saved: it stores no credential, so every
// command it runs needs the password in its environment.
function passwordProfileNote(): string {
  return (
    `${DIM}This profile signs in with the password in ${PASSWORD_ENV_VARS.join(' or ')} ` +
    `whenever it needs a new sign-in, and stores no Matrix token: keep one set for the ` +
    `\`boxel\` commands it runs. People sign in with \`boxel profile add\`, without -u.${RESET}`
  );
}

type AddProfileOutcome =
  | { status: 'added'; matrixId: string; replaced: boolean }
  | { status: 'cancelled' };

// After an OAuth sign-in the profile is saved without asking anything, with
// a TTY or without one: the person signed in to keep it, and a question in
// between only lets Enter throw the sign-in away. A profile already saved for
// the account is replaced, since the browser has just proven it is that
// account, and signing in again is how a profile whose sign-in ended is
// renewed. The one question is a terminal's before it replaces a profile
// signed in with Matrix (see `addProfileViaOAuth`). The "Signed in as" line
// names the account before anything is written, so an unexpected account is
// visible, and `announceAdded` leaves which profile is active to the person.
//
// The display name is `--name`, else the one the profile already has;
// undefined for a new profile, which the profile manager names
// `<username> · <domain>`.
function displayNameAfterSignIn(
  manager: ProfileManager,
  matrixId: string,
  name: string | undefined,
): string | undefined {
  return name || manager.getProfile(matrixId)?.displayName;
}

// Reports the personal-workspace bootstrap, which only warns when it fails:
// the profile works without one, and signing in to the web app offers
// workspace creation.
async function reportPersonalRealm(
  bootstrap: Promise<EnsurePersonalRealmResult>,
  realmServerUrl: string,
): Promise<void> {
  try {
    const result = await bootstrap;
    if (result.outcome === 'created') {
      console.log(
        `${FG_GREEN}✓${RESET} Created your personal workspace: ${FG_CYAN}${result.realmUrl}${RESET}`,
      );
    } else if (result.outcome === 'linked') {
      console.log(
        `${FG_GREEN}✓${RESET} Reconnected your personal workspace: ${FG_CYAN}${result.realmUrl}${RESET}`,
      );
    }
  } catch (err) {
    console.log(
      `${FG_YELLOW}Warning:${RESET} could not set up a personal workspace: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    console.log(
      `${DIM}You can create one by signing in at ${realmServerUrl}${RESET}`,
    );
  }
}

// What ends a profile's sign-ins on the servers that issued them. Tests stand
// in for those servers through it.
export interface SignInEnderDeps {
  revokeConnection?: typeof revokeConnection;
  matrixLogout?: typeof matrixLogout;
  secureSignOut?: typeof secureSignOut;
}

export type SignInEnders = Required<SignInEnderDeps>;

export function signInEnders(deps: SignInEnderDeps = {}): SignInEnders {
  return {
    revokeConnection: deps.revokeConnection ?? revokeConnection,
    matrixLogout: deps.matrixLogout ?? matrixLogout,
    secureSignOut: deps.secureSignOut ?? secureSignOut,
  };
}

// Ends, on the server that issued it, each sign-in `previous` held that
// `kept` no longer holds: an OAuth connection, a Matrix access token and a
// secure session. Saving a profile again, or removing it, drops them from the
// profiles file. A Matrix access token never expires, and stays on the
// account's session list until it is signed out.
//
// A sign-in `kept` still holds is left alone, so signing in again can't end
// the new session. Each is best-effort, since the caller has already saved
// or removed the profile: one that couldn't be ended gets a warning saying
// how to end it. The CLI never writes a Matrix token: one is only on a
// profile an older CLI saved.
export async function endDroppedSignIns(
  previous: Profile | undefined,
  kept: Profile | undefined,
  enders: SignInEnders,
): Promise<void> {
  if (!previous) {
    return;
  }
  // `its` for a removed profile, `the replaced` for one saved again.
  let whose = kept ? 'the replaced' : 'its';
  if (
    previous.oauth &&
    previous.oauth.accessToken !== kept?.oauth?.accessToken
  ) {
    let ended = await enders
      .revokeConnection(previous.oauth, previous.oauth)
      .catch(() => false);
    if (!ended) {
      // Connected apps would also list the connection that replaced it, so
      // only a removed profile's connection is sent there.
      console.log(
        `${FG_YELLOW}Warning:${RESET} could not end ${whose} OAuth connection. ` +
          (kept
            ? `It ends on its own at ${new Date(
                previous.oauth.connectionEndsAt,
              ).toLocaleString()}.`
            : 'Disconnect Boxel CLI on Connected apps to end it.'),
      );
    }
  }
  if (
    previous.matrixAccessToken &&
    previous.matrixAccessToken !== kept?.matrixAccessToken
  ) {
    let ended = await enders
      .matrixLogout(previous.matrixUrl, previous.matrixAccessToken)
      .then(
        () => true,
        () => false,
      );
    if (!ended) {
      let device = previous.matrixDeviceId
        ? ` (device ${previous.matrixDeviceId})`
        : '';
      console.log(
        `${FG_YELLOW}Warning:${RESET} could not sign out ${whose} Matrix session${device}. ` +
          "Sign it out from the session list in Element's settings to end it.",
      );
    }
  }
  if (
    previous.secureSession &&
    previous.secureSession.token !== kept?.secureSession?.token
  ) {
    let ended = await enders
      .secureSignOut(previous.realmServerUrl, previous.secureSession.token)
      .then(
        () => true,
        () => false,
      );
    if (!ended) {
      console.log(
        `${FG_YELLOW}Warning:${RESET} could not end ${whose} key-management sign-in. ` +
          `It ends on its own at ${new Date(
            previous.secureSession.expiresAt,
          ).toLocaleString()}.`,
      );
    }
  }
}

// Whether there is no browser in front of the user here: a terminal reached
// over SSH, where a browser opened here would be on the remote computer, or
// Linux with no display, where `xdg-open` starts but nothing appears.
export function noBrowserHere(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY) {
    return true;
  }
  return platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

// `boxel profile add`: the OAuth sign-in. Through the browser on this
// computer, or with a code entered on any device (`oauthDeviceLogin`) with
// `--no-browser`, over SSH, on Linux with no display, or when no browser
// opens here.
//
// It never signs in with Matrix. A realm server that doesn't offer OAuth
// sign-in fails it, and the error names the sign-in that does choose Matrix
// (`-u` with a password): a token that never expires is handed out only when
// someone asks for one by name.
export async function addOAuthProfile(
  manager: ProfileManager,
  environment: EnvironmentDefaults,
  deps: AddProfileDeps = {},
  {
    browser,
    allowAiCredits = false,
    name,
  }: { browser?: boolean; allowAiCredits?: boolean; name?: string } = {},
): Promise<void> {
  const ctx = addProfileContext(deps);
  console.log(`\n${BOLD}Add New Profile${RESET}\n`);
  console.log(
    `${DIM}Environment: ${new URL(environment.realmServerUrl).host}${RESET}`,
  );
  const withCode = browser === false || ctx.noBrowserHere;
  const outcome = await addProfileViaOAuth(manager, environment, ctx, {
    withCode,
    allowAiCredits,
    name,
  });
  if (outcome.status !== 'added') {
    return;
  }
  await announceAdded(manager, outcome, ctx);
}

async function addProfileViaOAuth(
  manager: ProfileManager,
  environment: EnvironmentDefaults,
  ctx: AddProfileContext,
  {
    withCode,
    allowAiCredits = false,
    name,
  }: { withCode: boolean; allowAiCredits?: boolean; name?: string },
): Promise<AddProfileOutcome> {
  const { realmServerUrl, matrixUrl } = environment;
  let result;
  try {
    result = withCode
      ? await ctx.oauthDeviceLogin({ realmServerUrl, allowAiCredits })
      : await ctx.oauthLogin({
          realmServerUrl,
          allowAiCredits,
          deviceFallback: true,
        });
  } catch (err) {
    console.error(
      `\n${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
    return { status: 'cancelled' };
  }
  const { provider, tokens, user } = result;
  const endUnused = async () => {
    await ctx.revokeConnection(provider, tokens).catch(() => false);
  };

  // As with the Matrix browser sign-in, the account is named before anything
  // is written, and nothing is asked (see `displayNameAfterSignIn`) unless it
  // would replace a Matrix profile: the browser may have been signed in as
  // someone unexpected.
  console.log(
    `\n${FG_GREEN}\u2713${RESET} Signed in as ${formatProfileBadge(user.userId)}`,
  );
  const displayName = displayNameAfterSignIn(manager, user.userId, name);
  const previous = manager.getProfile(user.userId);
  // Replacing a Matrix profile is the one replacement another browser sign-in
  // can't undo: its token is signed out, and getting it back takes a password.
  // So a terminal asks first; Enter keeps the new sign-in.
  if (previous && signInKind(previous) === 'matrix') {
    console.log(`\n${FG_YELLOW}${OAUTH_REPLACES_MATRIX}${RESET}`);
    if (ctx.interactive) {
      const answer = await ctx.prompt('Replace your Matrix profile? [Y/n]: ');
      if (answer.trim().toLowerCase().startsWith('n')) {
        await endUnused();
        console.log(
          'Kept the profile signed in with Matrix. The new connection was ended.',
        );
        return { status: 'cancelled' };
      }
    }
  }
  try {
    manager.addOAuthProfile(
      user.userId,
      {
        issuer: provider.issuer,
        tokenEndpoint: provider.tokenEndpoint,
        ...(provider.revocationEndpoint
          ? { revocationEndpoint: provider.revocationEndpoint }
          : {}),
        ...tokens,
      },
      { matrixUrl, realmServerUrl },
      displayName,
    );
  } catch (err) {
    // Nothing holds the new connection if the profile wasn't saved, so it is
    // ended rather than left live until it expires.
    await endUnused();
    console.error(
      `\n${FG_RED}Error:${RESET} Couldn't save the profile: ${
        err instanceof Error ? err.message : String(err)
      }. The new connection was ended, so nothing is left connected.`,
    );
    process.exitCode = 1;
    return { status: 'cancelled' };
  }
  // What the profile held before is ended on the server that issued it,
  // rather than left live with nothing holding it: an earlier OAuth
  // connection, and a Matrix token and secure session, which an OAuth
  // profile never keeps. Each is best-effort: the new profile is saved.
  await endDroppedSignIns(previous, manager.getProfile(user.userId), ctx);

  console.log(describeConnectionEnd(tokens));
  console.log(describeAiCredits(tokens.scope, allowAiCredits));
  await reportPersonalRealm(
    ctx.ensurePersonalRealmWithOAuth(
      {
        accessToken: tokens.accessToken,
        userId: user.userId,
        displayName: user.displayName,
      },
      realmServerUrl,
    ),
    realmServerUrl,
  );
  return {
    status: 'added',
    matrixId: user.userId,
    replaced: Boolean(previous),
  };
}

// Whether the new connection may spend AI credits, said once it is saved.
function describeAiCredits(scope: string | undefined, asked: boolean): string {
  if (grantsSpendCredit(scope) === true) {
    return `${FG_GREEN}\u2713${RESET} It may spend your AI credits.`;
  }
  if (asked && grantsSpendCredit(scope) === false) {
    return `${FG_YELLOW}It was granted without spending AI credits.${RESET}`;
  }
  if (asked) {
    return `${DIM}It asked to spend your AI credits; the realm server decides on each call.${RESET}`;
  }
  return `${DIM}It can't spend your AI credits. To let it, sign in again with --allow-ai-credits.${RESET}`;
}

function describeConnectionEnd(tokens: {
  refreshToken?: string;
  connectionEndsAt: string;
}): string {
  const ends = new Date(tokens.connectionEndsAt).toLocaleString();
  if (tokens.refreshToken) {
    return `${FG_GREEN}\u2713${RESET} Connected to the Boxel API until ${ends}. Sign in again then.`;
  }
  return (
    `${FG_YELLOW}This connection doesn't renew, so it ends at ${ends}.${RESET} ` +
    `${DIM}To keep it for 30 days, sign in again and allow it to renew.${RESET}`
  );
}

// `boxel profile`: when the active profile stores a Matrix token, which the
// CLI refuses, says how to sign it in again.
export async function suggestOAuthSignIn(
  manager: ProfileManager,
): Promise<void> {
  const active = manager.getActiveProfile();
  if (!active || signInKind(active.profile) !== 'matrix') {
    return;
  }
  console.log(
    `\n${FG_YELLOW}${matrixProfileRetiredMessage(active.id, signInAgainCommand(active.profile))}${RESET}`,
  );
  console.log(
    `${DIM}Signing in as the same account replaces this profile and signs its Matrix token out.${RESET}`,
  );
}

async function announceAdded(
  manager: ProfileManager,
  { matrixId, replaced }: { matrixId: string; replaced: boolean },
  ctx: AddProfileContext,
): Promise<void> {
  console.log(
    `\n${FG_GREEN}\u2713${RESET} Profile ${replaced ? 'updated' : 'created'}: ${formatProfileBadge(matrixId)}`,
  );
  let saved = manager.getProfile(matrixId);
  if (saved && signInKind(saved) === 'password') {
    console.log(passwordProfileNote());
  }

  if (manager.getActiveProfileId() === matrixId) {
    console.log(`${DIM}This profile is now active.${RESET}`);
  } else if (!ctx.interactive) {
    // The browser can sign in as an account nobody meant — a Google identity
    // with no matching account gets a new one — and without a TTY nobody has
    // confirmed this one. The profile that was active stays active until
    // someone chooses this one.
    console.log(
      `${DIM}Use 'boxel profile switch ${matrixId}' to switch to this profile.${RESET}`,
    );
  } else {
    const switchNow = await ctx.prompt('Switch to this profile now? [Y/n]: ');
    if (switchNow.toLowerCase() !== 'n') {
      manager.switchProfile(matrixId);
      console.log(
        `${FG_GREEN}\u2713${RESET} Switched to ${formatProfileBadge(matrixId)}`,
      );
    }
  }
}

async function switchProfile(
  manager: ProfileManager,
  profileId: string,
): Promise<void> {
  const profiles = manager.listProfiles();
  let matchedId = profileId;

  if (!profiles.includes(profileId)) {
    const matches = profiles.filter((id) => {
      const username = getUsernameFromMatrixId(id);
      return id.includes(profileId) || username === profileId;
    });

    if (matches.length === 0) {
      console.error(`${FG_RED}Error:${RESET} Profile not found: ${profileId}`);
      console.log(`\nAvailable profiles:`);
      for (const id of profiles) {
        console.log(`  ${id}`);
      }
      process.exit(1);
    } else if (matches.length === 1) {
      matchedId = matches[0];
    } else {
      console.error(`${FG_RED}Error:${RESET} Ambiguous profile: ${profileId}`);
      console.log(`\nMatching profiles:`);
      for (const id of matches) {
        console.log(`  ${id}`);
      }
      process.exit(1);
    }
  }

  if (manager.switchProfile(matchedId)) {
    console.log(
      `${FG_GREEN}\u2713${RESET} Switched to ${formatProfileBadge(matchedId)}`,
    );
  } else {
    console.error(`${FG_RED}Error:${RESET} Failed to switch profile.`);
    process.exit(1);
  }
}

// What removing a profile reaches beyond this module. Tests stand in for the
// person at the terminal and for the servers its sign-ins are ended on.
export interface RemoveProfileDeps extends SignInEnderDeps {
  prompt?: (question: string) => Promise<string>;
}

export async function removeProfile(
  manager: ProfileManager,
  profileId: string,
  deps: RemoveProfileDeps = {},
): Promise<void> {
  const profile = manager.getProfile(profileId);
  if (!profile) {
    console.error(`${FG_RED}Error:${RESET} Profile not found: ${profileId}`);
    process.exit(1);
  }

  const confirm = await (deps.prompt ?? prompt)(
    `Remove profile ${profileId}? [y/N]: `,
  );
  if (confirm.toLowerCase() !== 'y') {
    console.log('Cancelled.');
    return;
  }

  let removed = await manager.removeProfile(profileId);
  if (removed) {
    console.log(`${FG_GREEN}\u2713${RESET} Profile removed.`);
    // Its sign-ins are ended too, rather than left live with nothing holding
    // them: an OAuth connection leaves Connected apps, and a Matrix token
    // leaves the account's session list.
    await endDroppedSignIns(removed, undefined, signInEnders(deps));

    const newActive = manager.getActiveProfileId();
    if (newActive) {
      console.log(`Active profile is now: ${formatProfileBadge(newActive)}`);
    }
  } else {
    console.error(`${FG_RED}Error:${RESET} Failed to remove profile.`);
    process.exit(1);
  }
}

export async function addProfileNonInteractive(
  manager: ProfileManager,
  matrixId: string,
  password: string,
  displayName?: string,
  matrixUrl?: string,
  realmServerUrl?: string,
  deps: SignInEnderDeps = {},
): Promise<void> {
  if (!matrixId.startsWith('@') || !matrixId.includes(':')) {
    console.error(
      `${FG_RED}Error:${RESET} Invalid Matrix ID format. Expected @user:domain`,
    );
    process.exit(1);
  }

  const previous = manager.getProfile(matrixId);
  const isUpdate = Boolean(previous);

  // addProfile checks the password with a real Matrix sign-in, mints a
  // realm-server token from it, and logs it out: neither the password nor a
  // Matrix token lands on disk. Re-running it on an existing password profile
  // keeps its cached realm tokens.
  try {
    await manager.addProfile(
      matrixId,
      password,
      displayName,
      matrixUrl,
      realmServerUrl,
    );
  } catch (err) {
    console.error(
      `${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }

  if (isUpdate) {
    if (matrixUrl || realmServerUrl) {
      const urlsChanged = manager.updateUrls(matrixId, {
        matrixUrl,
        realmServerUrl,
      });
      if (urlsChanged) {
        console.log(
          `${DIM}Updated server URLs and cleared cached realm tokens.${RESET}`,
        );
      }
    }
    await endDroppedSignIns(
      previous,
      manager.getProfile(matrixId),
      signInEnders(deps),
    );
    console.log(
      `${FG_GREEN}\u2713${RESET} Profile updated: ${formatProfileBadge(matrixId)}`,
    );
    console.log(passwordProfileNote());
    return;
  }

  console.log(
    `${FG_GREEN}\u2713${RESET} Profile created: ${formatProfileBadge(matrixId)}`,
  );
  console.log(passwordProfileNote());

  const activeId = manager.getActiveProfileId();
  if (activeId !== matrixId) {
    console.log(
      `${DIM}Use 'boxel profile switch ${matrixId}' to switch to this profile.${RESET}`,
    );
  }
}

async function migrateFromEnv(manager: ProfileManager): Promise<void> {
  console.log(`\n${BOLD}Migrate from .env${RESET}\n`);

  const matrixUrl = process.env.MATRIX_URL;
  const username = process.env.MATRIX_USERNAME;
  const password = process.env.MATRIX_PASSWORD;
  const realmServerUrl = process.env.REALM_SERVER_URL;

  if (!matrixUrl || !username || !password || !realmServerUrl) {
    console.log(
      `${FG_YELLOW}No complete credentials found in environment variables.${RESET}`,
    );
    console.log(
      `\nRequired variables: MATRIX_URL, MATRIX_USERNAME, MATRIX_PASSWORD, REALM_SERVER_URL`,
    );
    return;
  }

  const result = await manager.migrateFromEnv();
  if (result) {
    await endDroppedSignIns(
      result.replaced,
      manager.getProfile(result.profileId),
      signInEnders(),
    );
    if (result.created) {
      console.log(
        `${FG_GREEN}\u2713${RESET} Created profile: ${formatProfileBadge(result.profileId)}`,
      );
      console.log(
        `\n${DIM}You can now remove credentials from .env if desired.${RESET}`,
      );
    } else {
      console.log(
        `${FG_GREEN}\u2713${RESET} Refreshed profile: ${formatProfileBadge(result.profileId)}`,
      );
      console.log(
        `\n${DIM}Use 'BOXEL_PASSWORD=... boxel profile add -u ${result.profileId}' to update other fields.${RESET}`,
      );
    }
    console.log(passwordProfileNote());
  } else {
    console.log(`${FG_YELLOW}Migration failed.${RESET}`);
  }
}

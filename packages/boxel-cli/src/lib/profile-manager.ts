import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { FG_YELLOW, FG_CYAN, FG_MAGENTA, DIM, BOLD, RESET } from './colors.ts';
import {
  matrixLogin,
  matrixLogout,
  requestLoginToken,
  requestOAuthSignIn,
  type LoginToken,
  getRealmServerToken as fetchRealmServerToken,
  getRealmTokens,
  addRealmToMatrixAccountData,
  editUserRealmsOnRealmServer,
  type RealmServerListEdit,
  removeRealmFromMatrixAccountData,
  requireUserRealmsFromMatrixAccountData,
  getUserRealmsFromMatrixAccountData,
  type MatrixAuth,
} from './auth.ts';
import { withFileLock } from './file-lock.ts';
import {
  readReachableRealmsResponse,
  readWorkspaceListResponse,
  type ReachableRealm,
} from './personal-realm.ts';
import {
  boxelApiResource,
  grantsSpendCredit,
  OAuthConnectionEndedError,
  refreshTokens,
  SPEND_CREDIT_SCOPE,
} from './oauth-login.ts';
import { presetForRealmServer } from './environments.ts';
import { AiCreditsNotAllowedError } from './oauth-refusals.ts';
import type { RealmAuthenticator } from './realm-authenticator.ts';
import { realmFetch } from './realm-fetch.ts';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';

export interface ProfileManagerDeps {
  matrixLogin?: typeof matrixLogin;
  matrixLogout?: typeof matrixLogout;
  requestLoginToken?: typeof requestLoginToken;
  // Moves the written profiles file into place.
  renameFile?: (from: string, to: string) => void;
  // Renews an OAuth profile's tokens at the realm server.
  refreshTokens?: typeof refreshTokens;
  now?: () => number;
}

// What a rename over the profiles file throws on Windows while another
// program has the file open.
const RENAME_REFUSED_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.boxel-cli');
const PROFILES_FILENAME = 'profiles.json';

// An OAuth access token this close to its expiry is renewed before it is
// sent, rather than sent to be refused. A request it is refused on is retried
// once with a renewed one.
const OAUTH_ACCESS_EXPIRY_MARGIN_MS = 60_000;

/**
 * Re-mint a realm-server token when this little of its life is left, so a
 * long-running operation (or a downstream consumer that bakes the token into
 * a static header, like opencode's passthrough provider) doesn't get a 401
 * mid-flight. Sized to outlast a single slow command, not to be a fraction of
 * the token's lifetime — keep it well under the server's session TTL
 * (`SESSION_TOKEN_TTL`), because a margin at or above that TTL makes every
 * freshly minted token look already-expired and forces a re-mint on every
 * call.
 *
 * Decode-only — we don't verify the signature; the realm server does
 * that on every request. We only care about the `exp` claim.
 */
const SERVER_TOKEN_EXPIRY_SAFETY_MARGIN_SEC = 300; // 5 minutes

function isJwtNearExpiry(
  token: string,
  safetyMarginSec = SERVER_TOKEN_EXPIRY_SAFETY_MARGIN_SEC,
): boolean {
  // Tokens are cached verbatim from the realm server's `Authorization`
  // response header, so they're prefixed with `Bearer ` — strip it before
  // decoding or jsonwebtoken returns null and we'd refresh on every call.
  let raw = token.replace(/^Bearer\s+/i, '');
  let decoded = jwt.decode(raw) as { exp?: number } | null;
  if (!decoded?.exp) return true; // unparseable / missing exp → treat as expired
  let nowSec = Math.floor(Date.now() / 1000);
  return decoded.exp - nowSec < safetyMarginSec;
}

export const NO_ACTIVE_PROFILE_ERROR =
  'No active profile. Run `boxel profile add` to create one.';

// The error for a profile asked for by name that isn't saved. It lists the
// saved profiles, as `boxel profile list` would, so the caller can see the
// right ID without running it.
export function unknownProfileMessage(
  profileId: string,
  savedProfileIds: string[],
): string {
  if (savedProfileIds.length === 0) {
    return `No profile named "${profileId}", and no profiles are saved. Run \`boxel profile add\` to create one.`;
  }
  return (
    `No profile named "${profileId}". Saved profiles: ${savedProfileIds.join(', ')}. ` +
    `Run \`boxel profile list\` to see your profiles.`
  );
}

function noSessionMessage(profileId: string): string {
  return (
    `Profile "${profileId}" isn't signed in. ` +
    `Run \`boxel profile add\` to sign in.`
  );
}

// A profile that stores a Matrix token, which only an older CLI wrote.
export function matrixProfileRetiredMessage(
  profileId: string,
  signInAgain = 'boxel profile add',
): string {
  return (
    `Profile "${profileId}" was signed in with Matrix, which the CLI no ` +
    `longer supports. Sign in again with \`${signInAgain}\`.`
  );
}

// The environment variables a password profile signs in from, in the order
// they're read.
export const PASSWORD_ENV_VARS = ['BOXEL_PASSWORD', 'MATRIX_PASSWORD'] as const;

export function passwordFromEnv(): string | undefined {
  for (let name of PASSWORD_ENV_VARS) {
    let value = process.env[name];
    if (value) {
      return value;
    }
  }
  return undefined;
}

type ProfilesFileRead =
  | { kind: 'missing' }
  | { kind: 'ok'; config: ProfilesConfig }
  | { kind: 'unreadable'; message: string };

/**
 * Bootstrap realms (the base realm) are registered — and tokened by
 * `_realm-auth` — under a `https://cardstack.com/<name>/` alias, but are
 * served over HTTP at `<realm-server>/<name>/`. Returns the `<name>` for
 * an aliased realm URL so token lookup can mirror the realm server's own
 * aliasing; undefined for every other realm URL.
 */
function aliasedRealmName(realmUrl: string): string | undefined {
  let match = realmUrl.match(/^https:\/\/cardstack\.com\/([^/]+)\/$/);
  return match?.[1];
}

// A profile signs in one of two ways, and never stores a Matrix token.
//
// - An OAuth profile (what `boxel profile add` makes) holds only the tokens of
//   its OAuth connection to the realm server's Boxel API. When it needs a
//   Matrix sign-in, the realm server hands it one that expires in minutes, if
//   its connection holds `boxel:sign-in-as-you` (`withMatrixAuth`).
// - A password profile, for jobs with nobody to approve an OAuth sign-in,
//   signs in to Matrix with the password in `BOXEL_PASSWORD` or
//   `MATRIX_PASSWORD` each time it needs to, and logs that sign-in out
//   straight after. It keeps the realm-server and per-realm tokens it minted.
//
// Both keep the user's Matrix ID, which names the profile. A profile an older
// CLI saved may have `matrixAccessToken`; it is refused until it signs in
// again, which logs that token out.
export interface Profile {
  displayName: string;
  matrixUrl: string;
  realmServerUrl: string;
  // Only on a profile an older CLI saved. Never written.
  matrixAccessToken?: string;
  matrixUserId: string;
  matrixDeviceId?: string;
  oauth?: OAuthSessionRecord;
  // A password profile: it signs in from `PASSWORD_ENV_VARS`.
  passwordFromEnv?: true;
  realmTokens?: Record<string, string>;
  realmServerToken?: string;
  // A session signed in on the secure origin, through the browser (`boxel
  // keys sign-in`). Only it can authorize a change to the user's keys; the
  // `realmServerToken` above, from the CLI's ordinary sign-in, can't.
  secureSession?: SecureSessionRecord;
}

export interface SecureSessionRecord {
  token: string;
  userId: string;
  expiresAt: string;
}

// An OAuth profile's connection: where its tokens are refreshed and revoked,
// and the tokens themselves. Times are ISO 8601.
export interface OAuthSessionRecord {
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  accessToken: string;
  // Absent on a connection that doesn't renew.
  refreshToken?: string;
  accessExpiresAt: string;
  connectionEndsAt: string;
  scope?: string;
}

// `matrix` is a profile an older CLI saved with a Matrix token, which is
// refused until it signs in again.
export type SignInKind = 'oauth' | 'password' | 'matrix';

// The command that signs a profile in again with OAuth, on the realm server
// it is for: a bare `boxel profile add` would sign in on production. A
// connection that may spend AI credits asks for that again, as does
// `allowAiCredits`.
export function signInAgainCommand(
  profile: Pick<Profile, 'realmServerUrl' | 'matrixUrl' | 'oauth'>,
  { allowAiCredits = false }: { allowAiCredits?: boolean } = {},
): string {
  let preset = presetForRealmServer(profile.realmServerUrl);
  let parts = [
    'boxel profile add',
    preset
      ? `--${preset}`
      : `--realm-server-url ${profile.realmServerUrl} --matrix-url ${profile.matrixUrl}`,
  ];
  if (allowAiCredits || grantsSpendCredit(profile.oauth?.scope) === true) {
    parts.push('--allow-ai-credits');
  }
  return parts.join(' ');
}

// A fetch that sends `token` (a realm-server session, as `Bearer …`) as its
// Authorization, keeping every other header the caller set.
export function fetchWithSession(
  token: string,
): (url: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return (url, init) => {
    let headers = new Headers(init?.headers);
    headers.set('Authorization', token);
    return fetch(url, { ...init, headers });
  };
}

export function signInKind(profile: Profile): SignInKind {
  if (profile.oauth) {
    return 'oauth';
  }
  return profile.passwordFromEnv ? 'password' : 'matrix';
}

export interface ProfilesConfig {
  profiles: Record<string, Profile>;
  activeProfile: string | null;
}

export type Environment = 'staging' | 'production' | 'local' | 'unknown';

/**
 * Extract environment from Matrix user ID
 * @example @ctse:stack.cards -> staging
 * @example @ctse:boxel.ai -> production
 */
export function getEnvironmentFromMatrixId(matrixId: string): Environment {
  if (matrixId.endsWith(':stack.cards')) return 'staging';
  if (matrixId.endsWith(':boxel.ai')) return 'production';
  if (matrixId.endsWith(':localhost')) return 'local';
  return 'unknown';
}

/**
 * Extract username from Matrix user ID
 * @example @ctse:stack.cards -> ctse
 */
export function getUsernameFromMatrixId(matrixId: string): string {
  const match = matrixId.match(/^@([^:]+):/);
  return match ? match[1] : matrixId;
}

/**
 * Get domain from Matrix user ID
 * @example @ctse:stack.cards -> stack.cards
 */
export function getDomainFromMatrixId(matrixId: string): string {
  const match = matrixId.match(/:([^:]+)$/);
  return match ? match[1] : 'unknown';
}

/**
 * Get environment label for display (uses domain)
 */
export function getEnvironmentLabel(env: Environment): string {
  switch (env) {
    case 'staging':
      return 'stack.cards';
    case 'production':
      return 'boxel.ai';
    case 'local':
      return 'localhost';
    default:
      return 'unknown';
  }
}

/**
 * Format profile for display in command output
 * @example [ctse · stack.cards]
 */
export function formatProfileBadge(matrixId: string): string {
  const username = getUsernameFromMatrixId(matrixId);
  const domain = getDomainFromMatrixId(matrixId);
  return `${DIM}[${RESET}${FG_CYAN}${username}${RESET} ${DIM}\u00b7${RESET} ${FG_MAGENTA}${domain}${RESET}${DIM}]${RESET}`;
}

export class ProfileManager implements RealmAuthenticator {
  private config: ProfilesConfig;
  private configDir: string;
  private profilesFile: string;
  private matrixLoginFn: typeof matrixLogin;
  private matrixLogoutFn: typeof matrixLogout;
  private requestLoginTokenFn: typeof requestLoginToken;
  private renameFileFn: (from: string, to: string) => void;
  private refreshTokensFn: typeof refreshTokens;
  private now: () => number;
  // OAuth access tokens this process has seen the realm server accept, or
  // has just been given by a renewal. A 401 on one of these is about the
  // route, not the token (see `oauthFetch`).
  private liveOAuthTokens = new Set<string>();
  // Set when a profiles file exists on disk but couldn't be read as a profiles
  // store (unparseable, or a shape we don't recognize). The manager still
  // starts empty so `profile add` can recover, but discovery callers must be
  // able to tell "couldn't read the store" apart from "no profiles yet" —
  // otherwise an unreadable store reads as an absent profile.
  private loadError: string | null = null;
  // The profile this process acts as when one was picked for it
  // (`selectProfile`, which `--profile` and `BOXEL_PROFILE` reach). Never
  // written to the profiles file: the active profile there stays whatever it
  // was.
  private selectedProfileId: string | null = null;

  constructor(configDir?: string, deps?: ProfileManagerDeps) {
    this.configDir = configDir || DEFAULT_CONFIG_DIR;
    this.profilesFile = path.join(this.configDir, PROFILES_FILENAME);
    this.config = this.loadConfig();
    this.matrixLoginFn = deps?.matrixLogin ?? matrixLogin;
    this.matrixLogoutFn = deps?.matrixLogout ?? matrixLogout;
    this.requestLoginTokenFn = deps?.requestLoginToken ?? requestLoginToken;
    this.renameFileFn = deps?.renameFile ?? fs.renameSync;
    this.refreshTokensFn = deps?.refreshTokens ?? refreshTokens;
    this.now = deps?.now ?? Date.now;
  }

  private ensureConfigDir(): void {
    if (!fs.existsSync(this.configDir)) {
      fs.mkdirSync(this.configDir, { recursive: true });
    }
  }

  private readProfilesFile(): ProfilesFileRead {
    // A missing file is the genuine "no profiles yet" case, not a load error.
    if (!fs.existsSync(this.profilesFile)) {
      return { kind: 'missing' };
    }

    try {
      const data = fs.readFileSync(this.profilesFile, 'utf-8');
      const parsed: unknown = JSON.parse(data);

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const candidate = parsed as Record<string, unknown>;
        const profiles =
          candidate.profiles &&
          typeof candidate.profiles === 'object' &&
          !Array.isArray(candidate.profiles)
            ? (candidate.profiles as ProfilesConfig['profiles'])
            : null;
        const activeProfile =
          candidate.activeProfile === null ||
          typeof candidate.activeProfile === 'string'
            ? (candidate.activeProfile as string | null)
            : null;

        if (profiles) {
          return { kind: 'ok', config: { profiles, activeProfile } };
        }
      }
      // The file existed and parsed, but isn't a profiles store we recognize.
      return {
        kind: 'unreadable',
        message:
          `Profiles file at ${this.profilesFile} is not a recognizable profiles store; ` +
          `starting with no profiles.`,
      };
    } catch (err) {
      return {
        kind: 'unreadable',
        message:
          `Could not read profiles file at ${this.profilesFile}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private loadConfig(): ProfilesConfig {
    let read = this.readProfilesFile();
    if (read.kind === 'ok') {
      return read.config;
    }
    if (read.kind === 'unreadable') {
      // Start empty so `profile add` can recover, but remember the failure so
      // discovery can report it.
      this.loadError = read.message;
    }
    return { profiles: {}, activeProfile: null };
  }

  // Non-null when a profiles file exists but couldn't be loaded — see
  // `loadError`. Discovery callers (`profile list`) report it rather than
  // presenting an unreadable store as an empty one.
  getLoadError(): string | null {
    return this.loadError;
  }

  // Make a change to the profiles store and save it. The change is applied
  // twice: to this process's copy, and then to the profiles file as it is now,
  // re-read, before that is written back. A change touches only the fields it
  // is about, and decides from what it's applied to, so whatever another
  // process saved since this one loaded the file is kept: a switch, a
  // sign-in, a token, a profile it added or removed.
  //
  // This process's copy isn't refreshed from the file, so the profile a
  // running command acts as never changes under it. Nothing locks the file:
  // two saves that overlap in the moment between one's read and its write can
  // still lose one of the two changes.
  private commit(change: (config: ProfilesConfig) => void): void {
    change(this.config);
    this.ensureConfigDir();
    let read = this.readProfilesFile();
    let toWrite: ProfilesConfig;
    if (read.kind === 'unreadable') {
      // Replaced outright, which is how `profile add` recovers from an
      // unreadable file.
      toWrite = this.config;
    } else {
      toWrite =
        read.kind === 'ok'
          ? read.config
          : { profiles: {}, activeProfile: null };
      change(toWrite);
    }
    this.writeProfilesFile(toWrite);
  }

  // Change fields of one saved profile. A profile that another process
  // removed since this one loaded the file stays removed.
  private updateProfile(
    profileId: string,
    update: (profile: Profile) => void,
  ): void {
    this.commit((config) => {
      let profile = config.profiles[profileId];
      if (profile) {
        update(profile);
      }
    });
  }

  // Change fields of the profile this process acts as (see
  // `getActiveProfileId`), when there is one.
  private updateActiveProfile(update: (profile: Profile) => void): void {
    let active = this.getActiveProfile();
    if (active) {
      this.updateProfile(active.id, update);
    }
  }

  // Replace the profiles file by a rename, so a process reading it never sees
  // it half-written. Where the rename is refused (on Windows, while another
  // program has the file open) the file is written in place instead. The
  // temporary file holds tokens, so it doesn't outlive this call.
  private writeProfilesFile(config: ProfilesConfig): void {
    let data = JSON.stringify(config, null, 2);
    let tempFile = `${this.profilesFile}.${process.pid}.${randomUUID()}.tmp`;
    try {
      // `wx` makes a new file, so `mode` applies: only the owner can read it.
      fs.writeFileSync(tempFile, data, { mode: 0o600, flag: 'wx' });
      try {
        this.renameFileFn(tempFile, this.profilesFile);
      } catch (err) {
        let code = (err as NodeJS.ErrnoException).code;
        if (!code || !RENAME_REFUSED_CODES.has(code)) {
          throw err;
        }
        fs.writeFileSync(this.profilesFile, data, { mode: 0o600 });
      }
    } finally {
      fs.rmSync(tempFile, { force: true });
    }
  }

  listProfiles(): string[] {
    return Object.keys(this.config.profiles);
  }

  getProfile(profileId: string): Profile | undefined {
    return this.config.profiles[profileId];
  }

  // Act as `profileId` for the rest of this process, whatever the active
  // profile is. Nothing is written: the active profile in the profiles file,
  // which every other terminal and session uses, stays as it was. Tokens
  // minted from here on are saved to this profile's entry.
  //
  // Throws, without selecting anything, when the profiles file can't be read,
  // when no profile has this exact ID, or when it has no stored session.
  selectProfile(profileId: string): void {
    if (this.loadError) {
      throw new Error(this.loadError);
    }
    let profile = this.config.profiles[profileId];
    if (!profile) {
      throw new Error(unknownProfileMessage(profileId, this.listProfiles()));
    }
    if (!profile.oauth && !profile.passwordFromEnv) {
      throw new Error(
        profile.matrixAccessToken
          ? matrixProfileRetiredMessage(profileId, signInAgainCommand(profile))
          : noSessionMessage(profileId),
      );
    }
    this.selectedProfileId = profileId;
  }

  // The ID of the profile this process acts as: the one `selectProfile`
  // picked, or else the active profile from the profiles file.
  getActiveProfileId(): string | null {
    return this.selectedProfileId ?? this.config.activeProfile;
  }

  // The profile this process acts as. See `getActiveProfileId`.
  getActiveProfile(): { id: string; profile: Profile } | null {
    const id = this.getActiveProfileId();
    if (!id) return null;
    const profile = this.config.profiles[id];
    if (!profile) return null;
    return { id, profile };
  }

  // Resolve {matrixUrl, realmServerUrl, displayName} from environment defaults
  // and caller-provided overrides, so every way of saving a profile agrees on
  // naming and URL inference.
  private resolveProfileSlots(
    matrixId: string,
    displayName: string | undefined,
    matrixUrl: string | undefined,
    realmServerUrl: string | undefined,
  ): {
    matrixUrl: string;
    realmServerUrl: string;
    displayName: string;
    username: string;
  } {
    const env = getEnvironmentFromMatrixId(matrixId);
    const username = getUsernameFromMatrixId(matrixId);

    if (env === 'unknown' && (!matrixUrl || !realmServerUrl)) {
      throw new Error(
        `Unknown domain in Matrix ID "${matrixId}". You must provide explicit --matrix-url and --realm-server-url for non-standard domains.`,
      );
    }

    let defaultMatrixUrl: string;
    let defaultRealmUrl: string;
    if (env === 'production') {
      defaultMatrixUrl = 'https://matrix.boxel.ai';
      defaultRealmUrl = 'https://app.boxel.ai/';
    } else if (env === 'local') {
      defaultMatrixUrl = 'http://localhost:8008';
      defaultRealmUrl = 'https://localhost:4201/';
    } else {
      defaultMatrixUrl = 'https://matrix-staging.stack.cards';
      defaultRealmUrl = 'https://realms-staging.stack.cards/';
    }

    const domain = getDomainFromMatrixId(matrixId);
    return {
      matrixUrl: matrixUrl || defaultMatrixUrl,
      realmServerUrl: realmServerUrl || defaultRealmUrl,
      displayName: displayName || `${username} \u00b7 ${domain}`,
      username,
    };
  }

  // Persist a password profile. It holds no Matrix credential: each sign-in
  // reads the password from `PASSWORD_ENV_VARS` (`withMatrixAuth`).
  // `realmServerToken`, minted by the sign-in that made the profile, is kept so
  // later commands sign in to Matrix only once it runs out. Signing in again on
  // the same servers keeps the profile's realm tokens; anything else it held
  // (an OAuth connection, a stored Matrix token) is replaced, and the caller
  // ends it on the server. The profile becomes the active one when no profile
  // is.
  addPasswordProfile(
    matrixId: string,
    urls: { matrixUrl?: string; realmServerUrl?: string } = {},
    displayName?: string,
    realmServerToken?: string,
  ): void {
    const slots = this.resolveProfileSlots(
      matrixId,
      displayName,
      urls.matrixUrl,
      urls.realmServerUrl,
    );
    this.commit((config) => {
      const existing = config.profiles[matrixId];
      const keep =
        !!existing?.passwordFromEnv &&
        existing.matrixUrl === slots.matrixUrl &&
        existing.realmServerUrl === slots.realmServerUrl;
      config.profiles[matrixId] = {
        displayName: slots.displayName,
        matrixUrl: slots.matrixUrl,
        realmServerUrl: slots.realmServerUrl,
        matrixUserId: matrixId,
        passwordFromEnv: true,
        realmTokens: keep ? existing.realmTokens : undefined,
        realmServerToken:
          realmServerToken ?? (keep ? existing.realmServerToken : undefined),
        // The key-management sign-in is for this profile's realm server, so
        // it carries over signing in again on the same one.
        secureSession: keep ? existing.secureSession : undefined,
      };
      if (!config.activeProfile) {
        config.activeProfile = matrixId;
      }
    });
  }

  // Persist a profile signed in with OAuth. It replaces whatever the profile
  // held: a Matrix token and the tokens minted from it, an earlier OAuth
  // connection, and a secure session (an OAuth profile never stores one). The
  // caller ends what it replaces on the server. The profile becomes the
  // active one when no profile is.
  addOAuthProfile(
    matrixId: string,
    oauth: OAuthSessionRecord,
    urls: { matrixUrl: string; realmServerUrl: string },
    displayName?: string,
  ): void {
    const slots = this.resolveProfileSlots(
      matrixId,
      displayName,
      urls.matrixUrl,
      urls.realmServerUrl,
    );
    this.commit((config) => {
      config.profiles[matrixId] = {
        displayName: slots.displayName,
        matrixUrl: slots.matrixUrl,
        realmServerUrl: slots.realmServerUrl,
        matrixUserId: matrixId,
        oauth,
      };
      if (!config.activeProfile) {
        config.activeProfile = matrixId;
      }
    });
  }

  // Sign in with a password and save a password profile. The password is
  // only checked here, never stored; later commands read it from
  // `PASSWORD_ENV_VARS`. The Matrix sign-in mints a realm-server token, which
  // the profile keeps, and is logged out straight after.
  async addProfile(
    matrixId: string,
    password: string,
    displayName?: string,
    matrixUrl?: string,
    realmServerUrl?: string,
  ): Promise<void> {
    // On signing in again, default omitted args to the existing profile's
    // stored values so we don't silently reset display name or URLs.
    const existing = this.config.profiles[matrixId];
    const slots = this.resolveProfileSlots(
      matrixId,
      displayName ?? existing?.displayName,
      matrixUrl ?? existing?.matrixUrl,
      realmServerUrl ?? existing?.realmServerUrl,
    );

    const auth = await this.matrixLoginFn(
      slots.matrixUrl,
      slots.username,
      password,
    );
    let realmServerToken: string | undefined;
    try {
      if (auth.userId !== matrixId) {
        throw new Error(
          `Matrix returned userId "${auth.userId}" but profile was added as "${matrixId}". ` +
            `Check the Matrix ID and try again.`,
        );
      }
      try {
        realmServerToken = await fetchRealmServerToken(
          auth,
          slots.realmServerUrl.replace(/\/$/, ''),
        );
      } catch {
        // The realm server can be reached later: the first command that needs
        // a token signs in again from the environment.
      }
    } finally {
      await this.matrixLogoutFn(auth.matrixUrl, auth.accessToken).catch(
        () => {},
      );
    }

    this.addPasswordProfile(
      matrixId,
      { matrixUrl: slots.matrixUrl, realmServerUrl: slots.realmServerUrl },
      slots.displayName,
      realmServerToken,
    );
  }

  // Returns the profile that was removed: the one saved in the profiles file,
  // which another process may have signed in again since this one loaded it,
  // so that its sign-ins are the ones ended. Undefined when there was no such
  // profile.
  async removeProfile(profileId: string): Promise<Profile | undefined> {
    if (!this.config.profiles[profileId]) {
      return undefined;
    }

    let removed: Profile | undefined;
    this.commit((config) => {
      removed = config.profiles[profileId] ?? removed;
      delete config.profiles[profileId];
      if (config.activeProfile === profileId) {
        const remaining = Object.keys(config.profiles);
        config.activeProfile = remaining.length > 0 ? remaining[0] : null;
      }
    });
    return removed;
  }

  switchProfile(profileId: string): boolean {
    if (!this.config.profiles[profileId]) {
      return false;
    }
    this.commit((config) => {
      if (config.profiles[profileId]) {
        config.activeProfile = profileId;
      }
    });
    return true;
  }

  updateDisplayName(profileId: string, displayName: string): boolean {
    if (!this.config.profiles[profileId]) {
      return false;
    }
    this.updateProfile(profileId, (profile) => {
      profile.displayName = displayName;
    });
    return true;
  }

  // Update one or both server URLs for an existing profile. Cached realm
  // tokens (and the realm-server token) are tied to the previous servers,
  // so they're cleared whenever URLs actually change.
  // Returns true iff at least one URL changed.
  updateUrls(
    profileId: string,
    urls: { matrixUrl?: string; realmServerUrl?: string },
  ): boolean {
    const profile = this.config.profiles[profileId];
    if (!profile) {
      return false;
    }
    let differs = (p: Profile) =>
      (!!urls.matrixUrl && urls.matrixUrl !== p.matrixUrl) ||
      (!!urls.realmServerUrl && urls.realmServerUrl !== p.realmServerUrl);
    if (!differs(profile)) {
      return false;
    }
    this.updateProfile(profileId, (p) => {
      if (!differs(p)) {
        return;
      }
      p.matrixUrl = urls.matrixUrl || p.matrixUrl;
      p.realmServerUrl = urls.realmServerUrl || p.realmServerUrl;
      p.realmTokens = undefined;
      p.realmServerToken = undefined;
      p.secureSession = undefined;
    });
    return true;
  }

  setRealmToken(realmUrl: string, token: string): void {
    this.updateActiveProfile((profile) => {
      profile.realmTokens = { ...profile.realmTokens, [realmUrl]: token };
    });
  }

  getRealmToken(realmUrl: string): string | undefined {
    let active = this.getActiveProfile();
    return active?.profile.realmTokens?.[realmUrl];
  }

  setRealmServerToken(token: string): void {
    this.updateActiveProfile((profile) => {
      profile.realmServerToken = token;
    });
  }

  getRealmServerToken(): string | undefined {
    let active = this.getActiveProfile();
    return active?.profile.realmServerToken;
  }

  setSecureSession(session: SecureSessionRecord): void {
    this.updateActiveProfile((profile) => {
      profile.secureSession = session;
    });
  }

  // The active profile's secure session, while it lasts.
  getSecureSession(): SecureSessionRecord | undefined {
    let session = this.getActiveProfile()?.profile.secureSession;
    if (!session || Date.parse(session.expiresAt) <= Date.now()) {
      return undefined;
    }
    return session;
  }

  // Forget the secure session this process holds. One that another process
  // signed in since this one loaded the profiles file is kept.
  clearSecureSession(): void {
    let held = this.getActiveProfile()?.profile.secureSession?.token;
    if (!held) {
      return;
    }
    this.updateActiveProfile((profile) => {
      if (profile.secureSession?.token === held) {
        profile.secureSession = undefined;
      }
    });
  }

  // Run `fn` with a Matrix sign-in for the active profile, and log that sign-in
  // out when `fn` is done, whatever it did. Nothing of it is stored.
  //
  // - A password profile signs in with the password in `PASSWORD_ENV_VARS`.
  // - An OAuth profile has no Matrix sign-in: the realm server hands it a
  //   session or a login token instead (`requestOAuthSignIn`), so nothing it
  //   holds can be traded for a longer sign-in (ADR 021 §1.6).
  // - A profile that still stores a Matrix token is refused: it signs in again.
  async withMatrixAuth<T>(fn: (auth: MatrixAuth) => Promise<T>): Promise<T> {
    const targetId = this.getActiveProfileId() ?? undefined;
    const profile = targetId ? this.config.profiles[targetId] : undefined;
    if (!targetId || !profile) {
      throw new Error(NO_ACTIVE_PROFILE_ERROR);
    }
    let auth: MatrixAuth;
    if (profile.oauth) {
      throw new Error(
        `Profile "${targetId}" signs in with OAuth, which has no Matrix ` +
          `sign-in of its own.`,
      );
    } else if (profile.passwordFromEnv) {
      let password = passwordFromEnv();
      if (!password) {
        throw new Error(
          `Profile "${targetId}" signs in with a password, and neither ` +
            `${PASSWORD_ENV_VARS.join(' nor ')} is set. Set one, or sign in ` +
            `with OAuth: \`boxel profile add\`.`,
        );
      }
      auth = await this.matrixLoginFn(
        profile.matrixUrl,
        getUsernameFromMatrixId(targetId),
        password,
      );
    } else if (profile.matrixAccessToken) {
      throw new Error(
        matrixProfileRetiredMessage(targetId, signInAgainCommand(profile)),
      );
    } else {
      throw new Error(noSessionMessage(targetId));
    }
    try {
      if (auth.userId !== targetId) {
        throw new Error(
          `Signed in to Matrix as ${auth.userId}, not as profile "${targetId}". ` +
            `Check that the password in ${PASSWORD_ENV_VARS.join(' or ')} is this account's.`,
        );
      }
      return await fn(auth);
    } finally {
      await this.matrixLogoutFn(auth.matrixUrl, auth.accessToken).catch(
        () => {},
      );
    }
  }

  // Mint a single-use Matrix login token, to sign a browser in as the active
  // profile. An OAuth profile asks the realm server for one; a password profile
  // mints it from a Matrix sign-in of its own.
  async mintLoginToken(): Promise<LoginToken> {
    const targetId = this.getActiveProfileId() ?? undefined;
    const profile = targetId ? this.config.profiles[targetId] : undefined;
    if (!targetId || !profile) {
      throw new Error(NO_ACTIVE_PROFILE_ERROR);
    }
    if (profile.oauth) {
      return await requestOAuthSignIn(
        profile.realmServerUrl,
        (url, init) => this.authedRealmServerFetch(url, init),
        'browser',
        signInAgainCommand(profile),
      );
    }
    return await this.withMatrixAuth((auth) => this.requestLoginTokenFn(auth));
  }

  // Mint a realm-server token from a Matrix sign-in and keep it, for a
  // password profile's own calls (`getOrRefreshServerToken`).
  private async fetchAndStoreRealmServerToken(): Promise<string> {
    const active = this.getActiveProfile();
    if (!active) {
      throw new Error(NO_ACTIVE_PROFILE_ERROR);
    }
    const realmServerUrl = active.profile.realmServerUrl.replace(/\/$/, '');
    const token = await this.withMatrixAuth((auth) =>
      fetchRealmServerToken(auth, realmServerUrl),
    );
    this.setRealmServerToken(token);
    return token;
  }

  // A realm-server session token for the active profile. A password profile
  // keeps the one it minted until it is about to expire. An OAuth profile's own
  // calls carry its OAuth token instead, so for it this asks the realm server
  // for one each time, lasting at most a day, and keeps none: it serves only
  // what an OAuth token can't do.
  async getOrRefreshServerToken(): Promise<string> {
    this.refuseMatrixTokenProfile();
    if (this.getActiveProfile()?.profile.oauth) {
      return await this.requestOAuthServerSession();
    }
    let cached = this.getRealmServerToken();
    if (cached && !isJwtNearExpiry(cached)) {
      return cached;
    }
    return this.fetchAndStoreRealmServerToken();
  }

  async refreshServerToken(): Promise<string> {
    this.refuseMatrixTokenProfile();
    if (this.getActiveProfile()?.profile.oauth) {
      return await this.requestOAuthServerSession();
    }
    return this.fetchAndStoreRealmServerToken();
  }

  // An active profile that still stores a Matrix token is refused, as
  // `selectProfile` refuses it, before any token cached for it is served.
  private refuseMatrixTokenProfile(): void {
    let active = this.getActiveProfile();
    if (
      active &&
      !active.profile.oauth &&
      !active.profile.passwordFromEnv &&
      active.profile.matrixAccessToken
    ) {
      throw new Error(
        matrixProfileRetiredMessage(
          active.id,
          signInAgainCommand(active.profile),
        ),
      );
    }
  }

  // A realm-server session for the active OAuth profile, which the realm
  // server mints at the default lifetime, a day (`requestOAuthSignIn`).
  private async requestOAuthServerSession(): Promise<string> {
    const active = this.getActiveProfile();
    if (!active) {
      throw new Error(NO_ACTIVE_PROFILE_ERROR);
    }
    let { token } = await requestOAuthSignIn(
      active.profile.realmServerUrl,
      (url, init) => this.authedRealmServerFetch(url, init),
      'session',
      signInAgainCommand(active.profile),
    );
    return token;
  }

  // Mint a long-lived realm-server token for a consumer that will hold the bare
  // string and cannot re-mint when it lapses. Deliberately not cached: the
  // cached slot feeds the CLI's own fetch wrappers, which recover from a 401 and
  // so should keep taking the shorter default rather than inherit this one's
  // lifetime. The token outlives the Matrix sign-in it was minted from. An
  // OAuth profile gets the session the realm server mints for it, which lasts a
  // day (ADR 021 §1.6).
  async mintExtendedServerToken(): Promise<string> {
    this.refuseMatrixTokenProfile();
    const active = this.getActiveProfile();
    if (!active) {
      throw new Error(NO_ACTIVE_PROFILE_ERROR);
    }
    if (active.profile.oauth) {
      return await this.requestOAuthServerSession();
    }
    const realmServerUrl = active.profile.realmServerUrl.replace(/\/$/, '');
    return await this.withMatrixAuth((auth) =>
      fetchRealmServerToken(auth, realmServerUrl, { extendedLifetime: true }),
    );
  }

  // The command that signs the active profile in again with OAuth, on its own
  // realm server (`signInAgainCommand`).
  signInAgainCommand(options: { allowAiCredits?: boolean } = {}): string {
    let active = this.getActiveProfile();
    return active
      ? signInAgainCommand(active.profile, options)
      : 'boxel profile add';
  }

  // A live access token for the active profile's OAuth connection. It is
  // renewed first when it is about to run out, or when it is `rejected`, the
  // token a request was just refused with.
  async getOAuthAccessToken(rejected?: string): Promise<string> {
    let active = this.getActiveProfile();
    let oauth = active?.profile.oauth;
    if (!active || !oauth) {
      throw new Error(
        active
          ? `Profile "${active.id}" isn't signed in with OAuth.`
          : NO_ACTIVE_PROFILE_ERROR,
      );
    }
    if (oauth.accessToken !== rejected && !this.isOAuthNearExpiry(oauth)) {
      return oauth.accessToken;
    }
    return this.renewOAuth(active.id, oauth.accessToken);
  }

  // A connection that doesn't renew keeps its access token to the end: with
  // nothing to renew it with, giving it up early only loses the last minute.
  private isOAuthNearExpiry(oauth: OAuthSessionRecord): boolean {
    let margin = oauth.refreshToken ? OAUTH_ACCESS_EXPIRY_MARGIN_MS : 0;
    return Date.parse(oauth.accessExpiresAt) - this.now() < margin;
  }

  // Renews a profile's OAuth tokens, `stale` being the access token this
  // process holds. The provider rotates refresh tokens and ends the whole
  // connection when one is presented twice, so renewals are serialized across
  // processes by a lock beside the profiles file, and each starts from the
  // file as it is: when another boxel command has renewed already, its
  // tokens are used, and the refresh token this process loaded, which that
  // renewal spent, is never sent.
  private async renewOAuth(profileId: string, stale: string): Promise<string> {
    return withFileLock(`${this.profilesFile}.lock`, async () => {
      let read = this.readProfilesFile();
      let profile = read.kind === 'ok' ? read.config.profiles[profileId] : null;
      let current = profile?.oauth;
      if (!profile || !current) {
        // A profile removed meanwhile is still known from this process's copy.
        let known = profile ?? this.config.profiles[profileId];
        throw new OAuthConnectionEndedError(
          `Profile "${profileId}" no longer has an OAuth connection: another boxel command signed it out or replaced it. ` +
            `Run \`${known ? signInAgainCommand(known) : 'boxel profile add'}\` to sign in again.`,
        );
      }
      if (current.accessToken !== stale && !this.isOAuthNearExpiry(current)) {
        let held = this.config.profiles[profileId];
        if (held) {
          held.oauth = current;
        }
        return current.accessToken;
      }
      if (!current.refreshToken) {
        throw new OAuthConnectionEndedError(
          `The OAuth connection for ${profileId} didn't renew, so it ended with its access token at ${current.accessExpiresAt}. ` +
            `Run \`${signInAgainCommand(profile)}\` to sign in again, and allow it to renew to keep it for 30 days.`,
        );
      }
      if (Date.parse(current.connectionEndsAt) <= this.now()) {
        throw new OAuthConnectionEndedError(
          `The OAuth connection for ${profileId} ended at ${current.connectionEndsAt}, 30 days after it was signed in. ` +
            `Run \`${signInAgainCommand(profile)}\` to sign in again.`,
        );
      }
      let renewed;
      try {
        renewed = await this.refreshTokensFn(
          {
            resource: boxelApiResource(profile.realmServerUrl),
            tokenEndpoint: current.tokenEndpoint,
          },
          current.refreshToken,
          { now: this.now },
        );
      } catch (e) {
        if (e instanceof OAuthConnectionEndedError) {
          throw new OAuthConnectionEndedError(
            `The OAuth connection for ${profileId} has ended: it was disconnected, its 30 days ran out, ` +
              `or a copy of this profile elsewhere (another computer, a container, a CI secret) renewed it first, ` +
              `which ends the connection for every copy. Run \`${signInAgainCommand(profile)}\` to sign in again, ` +
              `separately on each computer that needs it.`,
          );
        }
        throw e;
      }
      let next: OAuthSessionRecord = {
        ...current,
        ...renewed,
        refreshToken: renewed.refreshToken ?? current.refreshToken,
      };
      let spent = current.refreshToken;
      this.updateProfile(profileId, (p) => {
        // In the file, only the connection this renewal spent is replaced: a
        // sign-in that replaced it meanwhile is kept. This process's copy
        // takes the renewed tokens whatever it held.
        if (
          p.oauth &&
          (p === this.config.profiles[profileId] ||
            p.oauth.refreshToken === spent)
        ) {
          p.oauth = next;
        }
      });
      return next.accessToken;
    });
  }

  // A request with the active profile's OAuth access token. The Boxel API
  // answers 401 both for a token that no longer works and for a route it
  // doesn't offer. A 401 on a token this process hasn't seen work is retried
  // once with a renewed token. A 401 on one it has seen work, or was just
  // given by a renewal, is returned as it is: the route refused it, and
  // renewing for every such request would spend the provider's limit on
  // renewals, which the connection needs to keep working. A connection that
  // doesn't renew has nothing to retry with.
  private async oauthFetch(
    input: string | URL | Request,
    init: RequestInit | undefined,
    fetchFn: (
      input: string | URL | Request,
      init: RequestInit,
    ) => Promise<Response>,
  ): Promise<Response> {
    // The token is for the realm server and its realms alone: a request
    // anywhere else goes without it.
    if (!this.isRealmServerOrigin(input)) {
      return fetchFn(input, init ?? {});
    }
    let token = await this.getOAuthAccessToken();
    let response = await fetchFn(input, {
      ...init,
      headers: this.buildHeaders(input, init, `Bearer ${token}`),
    });
    if (response.status !== 401) {
      this.liveOAuthTokens.add(token);
      return response;
    }
    if (
      this.liveOAuthTokens.has(token) ||
      !this.getActiveProfile()?.profile.oauth?.refreshToken
    ) {
      return response;
    }
    let renewed = await this.getOAuthAccessToken(token);
    this.liveOAuthTokens.add(renewed);
    return fetchFn(input, {
      ...init,
      headers: this.buildHeaders(input, init, `Bearer ${renewed}`),
    });
  }

  private findRealmTokenForUrl(url: string): string | undefined {
    let active = this.getActiveProfile();
    if (!active?.profile.realmTokens) {
      return undefined;
    }
    let serverUrl = active.profile.realmServerUrl.replace(/\/+$/, '') + '/';
    for (let [realmUrl, token] of Object.entries(active.profile.realmTokens)) {
      if (!token) {
        continue;
      }
      if (url.startsWith(realmUrl)) {
        return token;
      }
      let aliasedName = aliasedRealmName(realmUrl);
      if (aliasedName && url.startsWith(`${serverUrl}${aliasedName}/`)) {
        return token;
      }
    }
    return undefined;
  }

  private async fetchAndStoreAllRealmTokens(): Promise<void> {
    let serverToken = await this.getOrRefreshServerToken();
    let active = this.getActiveProfile()!;
    let realmServerUrl = active.profile.realmServerUrl.replace(/\/$/, '');
    let tokens = await getRealmTokens(realmServerUrl, serverToken);
    for (let [realmUrl, token] of Object.entries(tokens)) {
      this.setRealmToken(realmUrl, token);
    }
  }

  // The realm, among those the active profile holds a token for, that serves
  // `url`: the longest whose URL `url` starts with, as it is served. A
  // bootstrap realm's token is keyed by its `https://cardstack.com/<name>/`
  // id and served at `<realm server>/<name>/`, which is what this answers.
  async realmUrlFor(url: string): Promise<string | undefined> {
    if (this.getActiveProfile()?.profile.oauth) {
      return this.oauthRealmUrlFor(url);
    }
    let find = () => {
      let active = this.getActiveProfile();
      if (!active) {
        return undefined;
      }
      let serverUrl = active.profile.realmServerUrl.replace(/\/+$/, '') + '/';
      return Object.entries(active.profile.realmTokens ?? {})
        .filter(([, token]) => token)
        .flatMap(([realmUrl]) => {
          let aliasedName = aliasedRealmName(realmUrl);
          let served = aliasedName ? `${serverUrl}${aliasedName}/` : realmUrl;
          return [realmUrl, served]
            .filter((prefix) => url.startsWith(prefix))
            .map((prefix) => ({ prefix, served }));
        })
        .sort((a, b) => b.prefix.length - a.prefix.length)[0]?.served;
    };
    let found = find();
    if (found) {
      return found;
    }
    try {
      await this.fetchAndStoreAllRealmTokens();
    } catch {
      return undefined;
    }
    return find();
  }

  // Whether the active profile may spend AI credits: a password profile always
  // may, and an OAuth profile when its connection holds `boxel:spend-credit`.
  // Undefined with no active profile, or for an OAuth connection whose token
  // endpoint reported no scopes, which leaves the realm server to decide.
  canSpendAiCredits(): boolean | undefined {
    let active = this.getActiveProfile();
    if (!active) {
      return undefined;
    }
    if (!active.profile.oauth) {
      return true;
    }
    return grantsSpendCredit(active.profile.oauth.scope);
  }

  // The scopes the active OAuth profile's connection was granted, space-
  // separated, as its token endpoint reported them. Undefined with no active
  // profile, for one not signed in with OAuth, or for a connection whose
  // token endpoint reported no scopes.
  oauthScope(): string | undefined {
    return this.getActiveProfile()?.profile.oauth?.scope;
  }

  // Whether `input` is one of the active realm server's routes that spend AI
  // credits: `_request-forward` and the OpenRouter passthrough.
  spendsAiCredits(input: string | URL | Request): boolean {
    let active = this.getActiveProfile();
    if (!active || !this.isRealmServerOrigin(input)) {
      return false;
    }
    let base = new URL(ensureTrailingSlash(active.profile.realmServerUrl))
      .pathname;
    let path = new URL(input instanceof Request ? input.url : String(input))
      .pathname;
    return (
      path === `${base}_request-forward` ||
      path.startsWith(`${base}_openrouter/`)
    );
  }

  // Whether `input` is on the active profile's realm server, the only origin
  // its OAuth token is sent to.
  isRealmServerOrigin(input: string | URL | Request): boolean {
    let active = this.getActiveProfile();
    if (!active) {
      return false;
    }
    try {
      let url = input instanceof Request ? input.url : String(input);
      return (
        new URL(url).origin === new URL(active.profile.realmServerUrl).origin
      );
    } catch {
      return false;
    }
  }

  // An OAuth profile has no per-realm tokens to find a realm by. The realm
  // is the longest one in its workspace list that `url` starts with; failing
  // that, the longest path prefix of `url` that answers as a realm
  // (`<prefix>_info`), which finds realms shared with the user too.
  private async oauthRealmUrlFor(url: string): Promise<string | undefined> {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return undefined;
    }
    try {
      let listed = (await this.getUserRealms())
        .map((realm) => (realm.endsWith('/') ? realm : `${realm}/`))
        .filter((realm) => target.href.startsWith(realm))
        .sort((a, b) => b.length - a.length)[0];
      if (listed) {
        return listed;
      }
    } catch {
      // The list couldn't be read; the realms themselves can still answer.
    }
    // Only the realm server's realms are asked: elsewhere the token isn't
    // sent, so nothing there would answer as one of this profile's realms.
    if (!this.isRealmServerOrigin(target.href)) {
      return undefined;
    }
    let segments = target.pathname.split('/').filter(Boolean);
    for (let depth = segments.length; depth > 0; depth--) {
      let prefix = `${target.origin}/${segments.slice(0, depth).join('/')}/`;
      try {
        let response = await this.authedRealmFetch(`${prefix}_info`, {
          headers: { Accept: 'application/vnd.api+json' },
        });
        if (response.ok) {
          return prefix;
        }
      } catch {
        // Not a realm, or unreachable: try a shorter prefix.
      }
    }
    return undefined;
  }

  // A realm's own token. An OAuth profile has none: its access token reaches
  // every realm itself.
  async getRealmTokenForUrl(url: string): Promise<string | undefined> {
    this.refuseMatrixTokenProfile();
    if (this.getActiveProfile()?.profile.oauth) {
      return undefined;
    }
    let realmToken = this.findRealmTokenForUrl(url);
    if (realmToken) {
      return realmToken;
    }

    try {
      await this.fetchAndStoreAllRealmTokens();
    } catch {
      // Token prefetch failed (e.g. expired server token) — caller will handle 401 retry
      return undefined;
    }
    return this.findRealmTokenForUrl(url);
  }

  private buildHeaders(
    input: string | URL | Request,
    init: RequestInit | undefined,
    token: string,
  ): Headers {
    let baseHeaders =
      input instanceof Request ? new Headers(input.headers) : new Headers();
    let initHeaders = new Headers(init?.headers);
    for (let [key, value] of initHeaders) {
      baseHeaders.set(key, value);
    }
    if (!baseHeaders.has('Authorization')) {
      baseHeaders.set('Authorization', token);
    }
    return baseHeaders;
  }

  async authedRealmFetch(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    let url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : input;

    if (this.getActiveProfile()?.profile.oauth) {
      return this.oauthFetch(input, init, realmFetch);
    }

    let token = await this.getRealmTokenForUrl(url);
    if (token) {
      let headers = this.buildHeaders(input, init, token);
      let response = await realmFetch(input, { ...init, headers });

      if (response.status !== 401) {
        return response;
      }
    }

    // Either no cached realm token (e.g. server token was expired during
    // prefetch) or the request got a 401. Refresh everything and retry.
    let active = this.getActiveProfile();
    if (active) {
      // Forget the tokens this process holds. Any that another process minted
      // since this one loaded the profiles file are kept.
      let heldRealmTokens = { ...active.profile.realmTokens };
      let heldServerToken = active.profile.realmServerToken;
      this.updateActiveProfile((profile) => {
        let realmTokens = { ...profile.realmTokens };
        for (let [realmUrl, token] of Object.entries(heldRealmTokens)) {
          if (realmTokens[realmUrl] === token) {
            delete realmTokens[realmUrl];
          }
        }
        profile.realmTokens = realmTokens;
        if (profile.realmServerToken === heldServerToken) {
          profile.realmServerToken = undefined;
        }
      });
    }
    await this.fetchAndStoreAllRealmTokens();
    token = this.findRealmTokenForUrl(url);
    if (!token) {
      throw new Error(
        `No realm token available for ${url}. The realm may not be accessible.`,
      );
    }
    let headers = this.buildHeaders(input, init, token);
    let response = await realmFetch(input, { ...init, headers });

    return response;
  }

  async authedRealmServerFetch(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    if (this.getActiveProfile()?.profile.oauth) {
      let spends = this.spendsAiCredits(input);
      if (spends && this.canSpendAiCredits() === false) {
        throw new AiCreditsNotAllowedError(
          this.signInAgainCommand({ allowAiCredits: true }),
        );
      }
      let response = await this.oauthFetch(input, init, fetch);
      if (spends && refusedForLackOfSpendCredit(response, this.oauthScope())) {
        throw new AiCreditsNotAllowedError(
          this.signInAgainCommand({ allowAiCredits: true }),
        );
      }
      return response;
    }
    let token = await this.getOrRefreshServerToken();
    let headers = this.buildHeaders(input, init, token);
    let response = await fetch(input, { ...init, headers });

    if (response.status === 401) {
      token = await this.refreshServerToken();
      headers = this.buildHeaders(input, init, token);
      response = await fetch(input, { ...init, headers });
    }

    return response;
  }

  async fetchAndStoreRealmToken(
    realmUrl: string,
    serverToken: string,
  ): Promise<string | undefined> {
    let active = this.getActiveProfile()!;
    let realmServerUrl = active.profile.realmServerUrl.replace(/\/$/, '');
    let tokens = await getRealmTokens(realmServerUrl, serverToken);
    let token = tokens[realmUrl];
    if (token) {
      this.setRealmToken(realmUrl, token);
    }
    return token;
  }

  // The account's realm list (the workspaces the app shows). The realm
  // server edits it when it keeps one for this user, holding the same lock as
  // its own edits of it (creating and deleting a realm with an OAuth token,
  // a permission change), so the two never overlap. A password profile writes
  // it to the user's Matrix account data itself when the server keeps no list
  // for the user or the request fails. Matrix account data has no
  // compare-and-set, so that direct write may still overlap another writer's
  // edit. An OAuth profile has no Matrix sign-in of its own, so for it a list the server
  // can't edit is an error.
  async addToUserRealms(realmUrl: string): Promise<void> {
    let edit = await this.editListOnRealmServer({ add: [realmUrl] });
    if (edit.outcome === 'edited') {
      return;
    }
    this.refuseMatrixFallbackOnOAuth(edit);
    // Adds the realm only when it's missing, so a failed request that added
    // it already leaves no duplicate.
    await this.withMatrixAuth((auth) =>
      addRealmToMatrixAccountData(auth, realmUrl),
    );
  }

  // True when an entry was removed. Entries are compared with a trailing
  // slash, so a legacy entry without one goes too.
  async removeFromUserRealms(realmUrl: string): Promise<boolean> {
    let withSlash = ensureTrailingSlash(realmUrl);
    let edit = await this.editListOnRealmServer({
      remove: [...new Set([withSlash, withSlash.replace(/\/$/, ''), realmUrl])],
    });
    if (edit.outcome === 'edited') {
      return edit.removed.length > 0;
    }
    this.refuseMatrixFallbackOnOAuth(edit);
    // One Matrix sign-in for the removal and the check after it.
    return await this.withMatrixAuth(async (auth) => {
      let removed = await removeRealmFromMatrixAccountData(auth, realmUrl);
      if (removed || edit.outcome === 'not-kept') {
        return removed;
      }
      // The request to the realm server failed, and may have removed the
      // entry before it did: an entry that is gone now counts as removed. The
      // read is strict, since a failed read must not pass for an empty list.
      let remaining: string[];
      try {
        remaining = await requireUserRealmsFromMatrixAccountData(auth);
      } catch {
        return false;
      }
      return !remaining.some((url) => ensureTrailingSlash(url) === withSlash);
    });
  }

  private async editListOnRealmServer(edit: {
    add?: string[];
    remove?: string[];
  }): Promise<RealmServerListEdit> {
    let active = this.getActiveProfile();
    if (!active) {
      return { outcome: 'failed' };
    }
    return await editUserRealmsOnRealmServer(
      active.profile.realmServerUrl,
      async (url, init) => {
        try {
          return await this.authedRealmServerFetch(url, init);
        } catch {
          // No realm-server token could be had: a password profile writes the
          // list to Matrix instead.
          return new Response(null, { status: 503 });
        }
      },
      edit,
    );
  }

  // An OAuth profile has no Matrix token to write the list with, so a list
  // edit the realm server didn't make fails.
  private refuseMatrixFallbackOnOAuth(
    edit: Exclude<RealmServerListEdit, { outcome: 'edited' }>,
  ): void {
    let active = this.getActiveProfile();
    if (active?.profile.oauth) {
      throw new Error(
        edit.outcome === 'not-kept'
          ? `The realm server keeps no workspace list for profile "${active.id}".`
          : `The realm server couldn't update the workspace list for profile "${active.id}". Try again.`,
      );
    }
  }

  async getUserRealms(): Promise<string[]> {
    let active = this.getActiveProfile();
    if (active?.profile.oauth) {
      return readWorkspaceListResponse(
        await this.authedRealmServerFetch(
          `${active.profile.realmServerUrl.replace(/\/$/, '')}/_user-realms`,
          { headers: { Accept: 'application/vnd.api+json' } },
        ),
      );
    }
    return this.withMatrixAuth((auth) =>
      getUserRealmsFromMatrixAccountData(auth),
    );
  }

  // The realms on an OAuth profile's workspace list that it can still open,
  // each marked archived or not, as the realm server finds them. A realm
  // whose permission was revoked, or that was deleted, isn't among them.
  async getReachableUserRealms(): Promise<ReachableRealm[]> {
    let active = this.getActiveProfile();
    if (!active?.profile.oauth) {
      throw new Error(
        'Only a profile signed in with OAuth reads its reachable workspaces from the realm server',
      );
    }
    return readReachableRealmsResponse(
      await this.authedRealmServerFetch(
        `${active.profile.realmServerUrl.replace(/\/$/, '')}/_user-realms`,
        { headers: { Accept: 'application/vnd.api+json' } },
      ),
    );
  }

  // Whether the realm server edits the active profile's workspace list
  // itself as part of creating and deleting a realm, so the caller has no
  // list edit to make: true for an OAuth profile.
  serverKeepsWorkspaceList(): boolean {
    return Boolean(this.getActiveProfile()?.profile.oauth);
  }

  // `replaced` is the profile it saved over, if any, whose sign-ins the
  // caller ends (it may have held an OAuth connection or a Matrix token).
  async migrateFromEnv(): Promise<{
    profileId: string;
    created: boolean;
    replaced?: Profile;
  } | null> {
    const matrixUrl = process.env.MATRIX_URL;
    const username = process.env.MATRIX_USERNAME;
    const password = process.env.MATRIX_PASSWORD;
    const realmServerUrl = process.env.REALM_SERVER_URL;

    if (!matrixUrl || !username || !password || !realmServerUrl) {
      return null;
    }

    // The homeserver names the account it signs in. Its server name can
    // differ from the hostname in MATRIX_URL, so the profile is keyed by the
    // user id the sign-in returns.
    const auth = await this.matrixLoginFn(matrixUrl, username, password);
    const matrixId = auth.userId;
    let realmServerToken: string | undefined;
    try {
      realmServerToken = await fetchRealmServerToken(
        auth,
        realmServerUrl.replace(/\/$/, ''),
      );
    } catch {
      // The first command that needs a token signs in again.
    } finally {
      await this.matrixLogoutFn(auth.matrixUrl, auth.accessToken).catch(
        () => {},
      );
    }

    const existing = this.config.profiles[matrixId];
    this.addPasswordProfile(
      matrixId,
      { matrixUrl, realmServerUrl },
      existing?.displayName,
      realmServerToken,
    );
    return existing
      ? { profileId: matrixId, created: false, replaced: existing }
      : { profileId: matrixId, created: true };
  }

  printStatus(): void {
    const active = this.getActiveProfile();
    if (active) {
      console.log(
        `\n${BOLD}Active Profile:${RESET} ${formatProfileBadge(active.id)}`,
      );
      console.log(
        `  ${DIM}Display Name:${RESET} ${active.profile.displayName}`,
      );
      console.log(`  ${DIM}Matrix URL:${RESET} ${active.profile.matrixUrl}`);
      console.log(
        `  ${DIM}Realm Server:${RESET} ${active.profile.realmServerUrl}`,
      );
    } else {
      console.log(
        `\n${FG_YELLOW}No active profile and no environment variables set.${RESET}`,
      );
      console.log(
        `Run ${FG_CYAN}boxel profile add${RESET} to create a profile.`,
      );
    }
  }
}

// Singleton instance — callers needing a custom configDir should use
// `new ProfileManager(dir)` directly.
let _instance: ProfileManager | null = null;

export function getProfileManager(): ProfileManager {
  if (!_instance) {
    _instance = new ProfileManager();
  }
  return _instance;
}

/**
 * Reset the singleton (useful for testing)
 */
export function resetProfileManager(): void {
  _instance = null;
}

/**
 * Replace the singleton with a ProfileManager using a custom config directory.
 * Useful for tests that need an isolated profile without touching the real
 * ~/.boxel-cli/profiles.json.
 */
export function setProfileManager(configDir: string): void {
  _instance = new ProfileManager(configDir);
}

// Whether the realm server refused a request because the OAuth connection
// lacks `boxel:spend-credit`: a 403 whose challenge names that scope, on a
// connection whose recorded scopes (`heldScope`) don't hold it. The challenge
// names the scopes the connection holds too (ADR 021 §1.3), so naming the
// scope alone doesn't mean the connection lacks it. A connection whose
// scopes weren't recorded counts as lacking it.
function refusedForLackOfSpendCredit(
  response: Response,
  heldScope: string | undefined,
): boolean {
  if (response.status !== 403 || grantsSpendCredit(heldScope) === true) {
    return false;
  }
  let challenge = response.headers.get('www-authenticate') ?? '';
  let scope = /scope="([^"]*)"/.exec(challenge)?.[1];
  return (
    /error="insufficient_scope"/.test(challenge) &&
    scope !== undefined &&
    scope.split(/\s+/).includes(SPEND_CREDIT_SCOPE)
  );
}

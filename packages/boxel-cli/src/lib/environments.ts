// The environments boxel-cli knows by name: `--staging`, `--production` and
// `--local` on `boxel profile add`.

export interface EnvironmentDefaults {
  domain: string;
  matrixUrl: string;
  realmServerUrl: string;
  // Only set where the app is served from a different origin than the realm
  // server. Deployed environments serve both from one, so the sign-in page is
  // reachable at realmServerUrl and this stays unset. Local dev splits them
  // across ports, and the origin matters: the browser session lives in
  // origin-scoped storage, so a page loaded from the realm server's port
  // wouldn't see the session established on the app's.
  appUrl?: string;
  // Set by `--host-url`, which names the sign-in page to open: the host app's
  // own, even where the realm server's secure origin could sign in instead.
  signInOnHostApp?: boolean;
}

export type PresetName = 'staging' | 'production' | 'local';

export const ENVIRONMENTS: Record<PresetName, EnvironmentDefaults> = {
  staging: {
    domain: 'stack.cards',
    matrixUrl: 'https://matrix-staging.stack.cards',
    realmServerUrl: 'https://realms-staging.stack.cards/',
  },
  production: {
    domain: 'boxel.ai',
    matrixUrl: 'https://matrix.boxel.ai',
    realmServerUrl: 'https://app.boxel.ai/',
  },
  local: {
    domain: 'localhost',
    matrixUrl: 'http://localhost:8008',
    realmServerUrl: 'https://localhost:4201/',
    // The host vite dev server, which is where local dev signs in.
    appUrl: 'https://localhost:4200/',
  },
};

// The named environment whose realm server is `realmServerUrl`, if any.
export function presetForRealmServer(
  realmServerUrl: string,
): PresetName | undefined {
  let normalized = realmServerUrl.replace(/\/*$/, '/');
  return (Object.keys(ENVIRONMENTS) as PresetName[]).find(
    (name) => ENVIRONMENTS[name].realmServerUrl === normalized,
  );
}

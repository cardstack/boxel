// What the assistant actually left behind, read back from the test workspace
// once the run ends. The screenshot and the room say what the assistant showed
// and claimed; this says what is on disk and what the realm indexed, which is
// the only evidence that distinguishes a real computed field from a number
// typed into an instance, or one definition edited in place from a second one
// written beside it.
//
// Saved next to the result as <model>.workspace.json, so a run stays judgeable
// after its workspace is gone.

import {
  RealmResponseError,
  TEXT_FILE,
  realmPaths,
  type CardDocument,
  type RealmClient,
} from './realm-api.ts';

// Only text files are read (`TEXT_FILE`). A card definition or an instance is
// small; a binary upload is not, and nothing in the criteria turns on one.
const MAX_FILE_BYTES = 200_000;

export interface WorkspaceSnapshot {
  realmUrl: string;
  // Every path in the realm, including ones too big or too binary to include
  // below, so a missing entry is never mistaken for a missing file.
  paths: string[];
  // path -> source, for the text files small enough to keep.
  files: Record<string, string>;
  // card id -> the indexed document. Computed fields only exist here: the
  // instance on disk holds what was written, the indexed document holds what
  // the card actually evaluates to.
  cards: Record<string, CardDocument>;
  // The host routes the realm serves: the validated tree, in which a rule of
  // `realm.json` that failed validation is missing. `realm.json` under
  // `files` holds what was written; this holds what the realm kept. Read once
  // the index has caught up with `realm.json`; `errors` says when it had not,
  // and when the read failed, in which case this is absent.
  hostRoutes?: unknown[];
  // Reads that failed, so a gap in the evidence is visible rather than silent.
  // A judge told to say when evidence is missing reads this, so only real
  // gaps belong here.
  errors: string[];
  // Paths the realm answers with a 404 for the card URL. Ordinary — an
  // evaluation's own data file is one — and kept apart from `errors` so
  // "not a card" is never read as "could not be read". Any other failed
  // status goes to `errors`, because it says nothing about the file.
  notCards: string[];
}

export async function captureWorkspace(
  client: RealmClient,
  realmUrl: string,
  timing?: SettleTiming,
): Promise<WorkspaceSnapshot> {
  let snapshot: WorkspaceSnapshot = {
    realmUrl,
    paths: [],
    files: {},
    cards: {},
    errors: [],
    notCards: [],
  };

  try {
    snapshot.paths = await client.listFiles(realmUrl);
  } catch (error) {
    snapshot.errors.push(`listing the workspace failed: ${message(error)}`);
    return snapshot;
  }

  let realm = realmPaths(realmUrl);
  for (let path of snapshot.paths) {
    if (!TEXT_FILE.test(path)) {
      continue;
    }
    try {
      let { body } = await client.getSource(realmUrl, realm.fileURL(path).href);
      if (body.byteLength > MAX_FILE_BYTES) {
        snapshot.errors.push(`${path} is ${body.byteLength} bytes, not read`);
        continue;
      }
      snapshot.files[path] = new TextDecoder().decode(body);
    } catch (error) {
      snapshot.errors.push(`reading ${path} failed: ${message(error)}`);
    }
  }

  for (let path of snapshot.paths.filter((p) => p.endsWith('.json'))) {
    let cardId = realm.fileRRI(path.replace(/\.json$/, ''));
    try {
      snapshot.cards[cardId] = await client.getCard(realmUrl, cardId);
    } catch (error) {
      if (error instanceof RealmResponseError && error.status === 404) {
        // Not a gap in the evidence: the realm has no card at this URL, and
        // the file's bytes are already in `files`.
        snapshot.notCards.push(path);
      } else {
        // The read did not happen — a 500, a rate limit, an expired session.
        // Filing it as "not a card" would state something about the file that
        // was never established.
        snapshot.errors.push(
          `reading ${path} as a card failed: ${message(error)}`,
        );
      }
    }
  }

  try {
    let { routes, problem } = await readSettledHostRoutes(
      client,
      realmUrl,
      snapshot.paths.includes(REALM_CONFIG_PATH),
      timing,
    );
    snapshot.hostRoutes = routes;
    if (problem) {
      snapshot.errors.push(problem);
    }
  } catch (error) {
    snapshot.errors.push(`reading the host routes failed: ${message(error)}`);
  }

  return snapshot;
}

const REALM_CONFIG_PATH = 'realm.json';

export interface SettleTiming {
  intervalMs: number;
  timeoutMs: number;
}

// The route tree is the one the realm's last index of `realm.json` stored,
// and a route that matches a field is validated against its card type. A
// read right after the assistant's last write can therefore answer the tree
// from before that write, in which a rule the assistant just wrote is missing
// as if it had failed validation. So the read waits until the index holds the
// `realm.json` that is on disk, then until two reads in a row answer the same
// tree. A wait that runs out is a gap in the evidence, said in `problem`, and
// the last tree read is still returned.
export async function readSettledHostRoutes(
  client: Pick<RealmClient, 'getSource' | 'getCard' | 'getHostRoutes'>,
  realmUrl: string,
  hasRealmConfig: boolean,
  { intervalMs, timeoutMs }: SettleTiming = {
    intervalMs: 2_000,
    timeoutMs: 60_000,
  },
): Promise<{ routes: unknown[]; problem?: string }> {
  let deadline = Date.now() + timeoutMs;
  let pause = () => new Promise((resolve) => setTimeout(resolve, intervalMs));
  let problem: string | undefined;

  if (hasRealmConfig) {
    let realm = realmPaths(realmUrl);
    let fileUrl = realm.fileURL(REALM_CONFIG_PATH).href;
    let cardId = realm.fileRRI(REALM_CONFIG_PATH.replace(/\.json$/, ''));
    for (;;) {
      let state = 'the realm could not be asked';
      try {
        let { lastModified } = await client.getSource(realmUrl, fileUrl);
        let indexed = (await client.getCard(realmUrl, cardId)).data.meta
          .lastModified;
        if (
          lastModified === undefined ||
          typeof indexed !== 'number' ||
          indexed >= lastModified
        ) {
          break;
        }
        state = 'the index still holds the version before the last write';
      } catch (error) {
        if (!(error instanceof RealmResponseError)) {
          throw error;
        }
        state = `the realm answers ${error.status}`;
      }
      if (Date.now() > deadline) {
        problem = `the host routes may be out of date: ${REALM_CONFIG_PATH} did not index within ${timeoutMs / 1000}s (${state})`;
        break;
      }
      await pause();
    }
  }

  let routes = await client.getHostRoutes(realmUrl);
  for (;;) {
    await pause();
    let next = await client.getHostRoutes(realmUrl);
    let same = JSON.stringify(next) === JSON.stringify(routes);
    routes = next;
    if (same) {
      break;
    }
    if (Date.now() > deadline) {
      problem ??= `the host routes may be out of date: they still changed between two reads after ${timeoutMs / 1000}s`;
      break;
    }
  }
  return { routes, problem };
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

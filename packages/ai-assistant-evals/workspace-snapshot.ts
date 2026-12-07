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
  // `files` holds what was written; this holds what the realm kept. Absent
  // when the read failed, which `errors` then says.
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
    snapshot.hostRoutes = await client.getHostRoutes(realmUrl);
  } catch (error) {
    snapshot.errors.push(`reading the host routes failed: ${message(error)}`);
  }

  return snapshot;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

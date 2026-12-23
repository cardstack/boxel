// `deleteCard` and `deleteFile`: the card+json `DELETE` of a card and the
// card+source `DELETE` of a file, as procedures (ADR 055 §1.1, §1.3). The
// routes serve them through `Realm.serve`, and `/mcp`'s in-process access
// runs them through `Realm.execute`, under the clearance the realm's Clear
// granted the call.
//
// The realm carries the removal out (`RealmProcedureHost.deleteCard`,
// `deleteFile`): it judges it with the policy gate where the caller is one
// the realm ACL declined, applies an archived realm's seal once the gate has
// decided, checks `If-Match` under the removal's own write lock, carries out
// the `delete` the card's type declares where it declares one (such as a soft
// delete), refuses an OAuth caller's removal of what decides a realm's policy
// (ADR 021 §1.6), and commits it, staged in the run's overlay for an
// automation run (ADR 027 §1.2). A card's removal waits for its own index
// pass only as long as the realm's bound allows; a file's doesn't wait. A
// refusal it meets comes back as a `Refusal`, a card removal's own as
// `card-write-refused` and a file removal's as `file-write-refused`; a
// failure (a 5xx) is thrown.
//
// A URL that ends in `/` names a folder, and neither removal removes one: it
// is refused `invalid-input` before the realm resolves anything, rather than
// resolved with the fallbacks to a file beside the folder (`Person/` to
// `Person.gts`) and answered as removed. A file's removal answers the URL of
// the file it removed, which the fallbacks may have resolved to.
//
// What stays HTTP-shaped belongs to the route's codec: reading the request's
// headers (`WriteCall`), and the response's status.

import { ANONYMOUS_CARD_DELETE } from '../../anonymous-admission.ts';
import type { Clearance } from '../clearance.ts';
import { PERMISSIONS_PATH_WRITE } from '../permissions-path.ts';
import { defineProcedure } from '../contract.ts';
import type { Refusal } from '../refusal.ts';
import { invalidInput } from '../work-refusal.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { WriteCall } from './card-write.ts';

// A card removal consumes the ACL's outcome, so a caller the ACL declined is
// handed to the realm's policy, whose gate decides the removal; it applies an
// archived realm's seal itself, once the gate has decided; a caller who isn't
// signed in is admitted where the policy opens the removal to one; and an
// automation run's removal is staged in its overlay.
export const DELETE_CARD: RealmDescriptor = {
  name: 'card.delete',
  level: 'write',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_CARD_DELETE,
    takesRunWrites: true,
    stagesRunWrites: 'removal',
  },
};

// A file removal is judged by the policy gate as the operation it amounts to
// on the path, for a caller the ACL declined, as the verbatim writes are.
export const DELETE_FILE: RealmDescriptor = {
  name: 'source.delete',
  level: 'write',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    takesRunWrites: true,
    stagesRunWrites: 'removal',
  },
};

export interface DeleteInput {
  // The card, by its URL or its document's, or the file, by its URL, which
  // resolves with the realm's fallbacks where it names no extension.
  url: string;
  // What the removal reads of the call.
  call: WriteCall;
}

// A card's removal answers nothing beyond having been done.
export type Deleted = Record<string, never>;

// A file's removal answers the file it removed.
export interface FileDeleted {
  url: string;
}

// What the procedures read of the realm.
type CardDeletes = Pick<RealmProcedureHost, 'deleteCard'>;
type FileDeletes = Pick<RealmProcedureHost, 'deleteFile'>;

export const deleteCard: RealmProcedure<DeleteInput, Deleted, CardDeletes> =
  defineProcedure(DELETE_CARD, cardDelete);

export const deleteFile: RealmProcedure<DeleteInput, FileDeleted, FileDeletes> =
  defineProcedure(DELETE_FILE, fileDelete);

// The same removals, at the level an HTTP request to the realm's permissions
// path asks for (ADR 055 §1.2). Only route choice serves them: `/mcp` names a
// card or a file, never an endpoint's URL (ADR 057 §1.1).
export const deleteCardPermissionsPath: RealmProcedure<
  DeleteInput,
  Deleted,
  CardDeletes
> = defineProcedure(PERMISSIONS_PATH_WRITE, cardDelete);
export const deleteFilePermissionsPath: RealmProcedure<
  DeleteInput,
  FileDeleted,
  FileDeletes
> = defineProcedure(PERMISSIONS_PATH_WRITE, fileDelete);

async function cardDelete(
  input: DeleteInput,
  clearance: Clearance,
  host: CardDeletes,
): Promise<Deleted | Refusal> {
  if (namesFolder(input.url)) {
    return invalidInput(
      clearance,
      `${input.url} names a folder, and a card removal removes only a card`,
    );
  }
  return await host.deleteCard(clearance, input);
}

async function fileDelete(
  input: DeleteInput,
  clearance: Clearance,
  host: FileDeletes,
): Promise<FileDeleted | Refusal> {
  if (namesFolder(input.url)) {
    return invalidInput(
      clearance,
      `${input.url} names a folder, and a file removal removes only a file`,
    );
  }
  return await host.deleteFile(clearance, input);
}

// Whether `url`'s path ends in `/`, its query and fragment aside.
function namesFolder(url: string): boolean {
  return new URL(url).pathname.endsWith('/');
}

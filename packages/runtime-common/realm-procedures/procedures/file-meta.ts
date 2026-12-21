// A file's metadata document, as a procedure (ADR 055 §1.1, §1.3): the work
// of the file-meta read (`GET <path>` with `application/vnd.card.file-meta+json`).
// The route serves it through `Realm.serve`, under the clearance the realm's
// Clear granted the call.
//
// The document describes the file as the index holds it, or as its bytes on
// disk do where the index has no row for it yet. It runs no operation, so the
// realm ACL alone decides who may read it (`RouteOptions.aclOnly`). A run
// reads its own writes (ADR 027 §1.3): a file it staged is described from its
// staged bytes, and one it staged the removal of isn't there.

import type { SingleFileMetaDocument } from '../../document-types.ts';
import type { LocalPath } from '../../paths.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import { PERMISSIONS_PATH_READ } from '../permissions-path.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export interface FileMetaInput {
  // The file's URL, in the realm the clearance is for.
  url: string;
}

export type FileMetaRead =
  // The run staged the removal of the path.
  | { kind: 'run-removed'; path: LocalPath }
  // The run's staged file, which no one else sees.
  | { kind: 'staged'; doc: SingleFileMetaDocument }
  | { kind: 'file'; doc: SingleFileMetaDocument }
  | { kind: 'missing' };

export const FILE_META: RealmDescriptor = {
  name: 'file-meta.read',
  level: 'read',
  posture: { aclOnly: true },
};

type Reads = Pick<
  RealmProcedureHost,
  'paths' | 'stagedFile' | 'stagedFileMeta' | 'fileMeta'
>;

export const fileMeta: RealmProcedure<FileMetaInput, FileMetaRead, Reads> =
  defineProcedure(FILE_META, read);

// The same read, at the level an HTTP read of the realm's permissions path
// asks for (ADR 055 §1.2), which route choice serves for that path.
export const fileMetaPermissionsPath: RealmProcedure<
  FileMetaInput,
  FileMetaRead,
  Reads
> = defineProcedure(PERMISSIONS_PATH_READ, read);

async function read(
  { url }: FileMetaInput,
  clearance: Clearance,
  host: Reads,
): Promise<FileMetaRead> {
  let localPath: LocalPath =
    host.paths.local(new URL(url)) || ('index' as LocalPath);
  let { run } = clearance;
  if (run) {
    let staged = await host.stagedFile(run, localPath);
    if (staged?.kind === 'removed') {
      return { kind: 'run-removed', path: localPath };
    }
    if (staged) {
      return {
        kind: 'staged',
        doc: await host.stagedFileMeta(localPath, staged.content),
      };
    }
  }
  let doc = await host.fileMeta(localPath);
  return doc ? { kind: 'file', doc } : { kind: 'missing' };
}

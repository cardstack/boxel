// `writeSource` and `writeBinary`: the card+source write and its
// octet-stream spelling, `POST` of a file's bytes to the path they are stored
// at, as procedures (ADR 055 §1.1, §1.3). The routes serve them through
// `Realm.serve`, and `/mcp`'s in-process access runs them through
// `Realm.execute`, under the clearance the realm's Clear granted the call.
//
// Both put whatever bytes they are given at whatever path they are given, and
// create the file where there is none. The realm carries the write out
// (`RealmProcedureHost.writeSource`, `writeBinary`): it judges the write with
// the policy gate where the caller is one the realm ACL declined, applies an
// archived realm's seal once the gate has decided, holds the bytes to the
// realm's size limit for the file's kind, and commits them, staged in the
// run's overlay for an automation run (ADR 027 §1.2). Where the path is a
// card's document whose type declares its own `create` or `update`, the write
// carries that declaration out instead of writing the bytes. A refusal it
// meets comes back as a `Refusal`, its own as `file-write-refused`; a failure
// (a 5xx) is thrown.
//
// The two differ only in how the realm reads the body: the card+source write
// reads it as text, and the octet-stream write streams a file that is no
// card's document to disk once the gate has admitted the write, so a caller
// no grant admits sends nothing there. So the body reaches the work unread.
//
// What stays HTTP-shaped belongs to the route's codec: reading the request's
// headers (`WriteCall`) and its body, and the response's status and headers.

import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type { Refusal } from '../refusal.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { WriteCall } from './card-write.ts';

// A verbatim write consumes the ACL's outcome, so a caller the ACL declined
// is handed to the realm's policy, whose gate judges the write as the
// operation it amounts to on the path; it applies an archived realm's seal
// itself, once the gate has decided; and an automation run's write is staged
// in its overlay, refused in Clear where the person the run acts as isn't a
// direct writer.
export const WRITE_SOURCE: RealmDescriptor = {
  name: 'source.write',
  level: 'write',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    takesRunWrites: true,
    stagesRunWrites: 'write',
  },
};

export const WRITE_BINARY: RealmDescriptor = {
  name: 'binary.write',
  level: 'write',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    takesRunWrites: true,
    stagesRunWrites: 'write',
  },
};

// The bytes a write stores, not yet read: the work reads them only once it
// has judged the write, and no further than the realm's size limit.
export interface WriteBody {
  // The bytes, or null for a write that sent none.
  stream: ReadableStream<Uint8Array> | null;
  // How many bytes the caller said it sends, as it said it (`Content-Length`),
  // or null where it didn't say.
  declaredLength: string | null;
}

export interface FileWriteInput {
  // The file written, in this realm.
  url: string;
  body: WriteBody;
  // What the write reads of the call beyond its bytes.
  call: WriteCall;
}

// What a write answers. A committed write carries the file's modification
// time, its creation time where the realm records one, and the content hash
// the realm recorded for the bytes now stored. A write an automation run
// staged carries none of them: nothing is committed until the run is. Where
// the card's type declared its own `create`, `minted` is where the card it
// minted is stored, which need not be the path written. `overridden` marks a
// write the card's type carried out with its own `create` or `update`, whose
// stored bytes need not be the ones sent.
export interface FileWritten {
  lastModified?: number;
  created?: number;
  contentHash?: string;
  minted?: string;
  overridden?: true;
}

// What the procedures read of the realm.
type SourceWrites = Pick<RealmProcedureHost, 'writeSource'>;
type BinaryWrites = Pick<RealmProcedureHost, 'writeBinary'>;

export const writeSource: RealmProcedure<
  FileWriteInput,
  FileWritten,
  SourceWrites
> = defineProcedure(WRITE_SOURCE, sourceWrite);

export const writeBinary: RealmProcedure<
  FileWriteInput,
  FileWritten,
  BinaryWrites
> = defineProcedure(WRITE_BINARY, binaryWrite);

async function sourceWrite(
  input: FileWriteInput,
  clearance: Clearance,
  host: SourceWrites,
): Promise<FileWritten | Refusal> {
  return await host.writeSource(clearance, input);
}

async function binaryWrite(
  input: FileWriteInput,
  clearance: Clearance,
  host: BinaryWrites,
): Promise<FileWritten | Refusal> {
  return await host.writeBinary(clearance, input);
}

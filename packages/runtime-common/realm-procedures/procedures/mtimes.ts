// `realmMtimes`: when each of a realm's files was last modified, as a
// procedure (ADR 055 §1.1, §1.3). The work of the mtimes route (`GET _mtimes`),
// which serves it through `Realm.serve`, under the clearance the realm's
// Clear granted the call.
//
// A run reads its own writes (ADR 027 §1.3): a file it staged has the
// modified time its file-meta read reports, which is now, and a file it
// staged the removal of isn't there.

import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

// Nothing beyond the URL the request names, which is the call's target.
export type MtimesInput = Record<string, never>;

// The modified times, as the route's document: each file's URL to its last
// modified time, in seconds.
export interface MtimesDocument {
  data: {
    id: string;
    type: 'mtimes';
    attributes: { mtimes: Record<string, number> };
  };
}

// The modified times answer for the whole realm at once, which no policy
// grant reaches, so the realm ACL alone decides who may read them
// (`RouteOptions.aclOnly`).
export const MTIMES: RealmDescriptor = {
  name: 'mtimes.read',
  level: 'read',
  posture: { aclOnly: true },
};

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'paths'
  | 'realmURL'
  | 'fileMtimes'
  | 'stagedPathsUnder'
  | 'stagedRemovalsUnder'
>;

export const realmMtimes: RealmProcedure<MtimesInput, MtimesDocument, Reads> =
  defineProcedure(MTIMES, read);

async function read(
  _input: MtimesInput,
  { run }: Clearance,
  host: Reads,
): Promise<MtimesDocument> {
  let mtimes = await host.fileMtimes();
  if (run) {
    let [files, removed] = await Promise.all([
      host.stagedPathsUnder(run, ''),
      host.stagedRemovalsUnder(run, ''),
    ]);
    for (let path of removed) {
      delete mtimes[host.paths.fileURL(path).href];
    }
    let now = Math.floor(Date.now() / 1000);
    for (let path of files) {
      mtimes[host.paths.fileURL(path).href] = now;
    }
  }
  return {
    data: { id: host.realmURL, type: 'mtimes', attributes: { mtimes } },
  };
}

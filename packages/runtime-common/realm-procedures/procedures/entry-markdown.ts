// A card's or a file's prerendered markdown, as a procedure (ADR 055 §1.1,
// §1.3): the work of the markdown read (`GET <path>` with `text/markdown`).
// The route serves it through `Realm.serve`, under the clearance the realm's
// Clear granted the call.
//
// The markdown is what indexing rendered, so it is served without running an
// operation, and the realm ACL alone decides who may read it
// (`RouteOptions.aclOnly`). A card's instance row holds it; for a file (a
// `.md`, `.csv` or `.gts`) its file row does. Where neither has any, the read
// answers why, which the adapter words: an indexing or rendering error, no
// markdown for the entry, a path holding bytes that aren't a card, or nothing
// at all. A run's read of a path it staged something for is answered as what
// it meets there (`StagedRendering`).

import type { LocalPath } from '../../paths.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import { PERMISSIONS_PATH_READ } from '../permissions-path.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { StagedRendering } from './staged-rendering.ts';

export interface EntryMarkdownInput {
  // The entry's URL, in the realm the clearance is for.
  url: string;
}

export type EntryMarkdownRead =
  | { kind: 'staged'; staged: StagedRendering }
  | { kind: 'markdown'; markdown: string }
  // The card failed to index.
  | { kind: 'index-error' }
  // The card's current render failed, so the markdown its row holds no
  // longer describes it.
  | { kind: 'render-error' }
  // The entry has no markdown.
  | { kind: 'no-markdown' }
  // The path holds bytes that are no card and no indexed file.
  | { kind: 'unsupported' }
  | { kind: 'missing' };

export const ENTRY_MARKDOWN: RealmDescriptor = {
  name: 'card-markdown.read',
  level: 'read',
  posture: { aclOnly: true },
};

type Reads = Pick<
  RealmProcedureHost,
  | 'paths'
  | 'stagedRendering'
  | 'instanceMarkdown'
  | 'fileMarkdown'
  | 'nonJsonFileExists'
>;

export const entryMarkdown: RealmProcedure<
  EntryMarkdownInput,
  EntryMarkdownRead,
  Reads
> = defineProcedure(ENTRY_MARKDOWN, read);

// The same read, at the level an HTTP read of the realm's permissions path
// asks for (ADR 055 §1.2), which route choice serves for that path.
export const entryMarkdownPermissionsPath: RealmProcedure<
  EntryMarkdownInput,
  EntryMarkdownRead,
  Reads
> = defineProcedure(PERMISSIONS_PATH_READ, read);

async function read(
  { url }: EntryMarkdownInput,
  clearance: Clearance,
  host: Reads,
): Promise<EntryMarkdownRead> {
  let localPath: LocalPath =
    host.paths.local(new URL(url)) || ('index' as LocalPath);
  let cardPath = localPath.replace(/\.json$/, '') as LocalPath;
  if (clearance.run) {
    let staged = await host.stagedRendering(clearance.run, [
      `${cardPath}.json` as LocalPath,
      localPath,
    ]);
    if (staged) {
      return { kind: 'staged', staged };
    }
  }
  let instance = await host.instanceMarkdown(host.paths.fileURL(cardPath));
  if (instance) {
    if (instance.indexError) {
      return { kind: 'index-error' };
    }
    if (instance.renderError) {
      return { kind: 'render-error' };
    }
    return instance.markdown == null
      ? { kind: 'no-markdown' }
      : { kind: 'markdown', markdown: instance.markdown };
  }
  // No instance row: a file's markdown lives on its file row instead, keyed
  // on the unstripped path.
  let file = await host.fileMarkdown(host.paths.fileURL(localPath));
  if (file) {
    return file.markdown == null
      ? { kind: 'no-markdown' }
      : { kind: 'markdown', markdown: file.markdown };
  }
  if (await host.nonJsonFileExists(localPath)) {
    return { kind: 'unsupported' };
  }
  return { kind: 'missing' };
}

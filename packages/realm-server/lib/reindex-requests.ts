import fs from 'fs';
import path from 'path';

// A reindex request is a file a PR adds to `reindex-requests/` at the repo
// root when its change would leave the prerendered HTML or indexed data of
// cards indexed before the deploy wrong or broken. The post-deployment hook
// queues one full reindex for every request this environment hasn't seen, and
// records them as seen in a file on the persistent volume (AWS EFS), so each
// request triggers one reindex per environment. An environment with no record
// has seen none, so the folder starts out holding only its README and
// introducing it queues nothing.

const README = 'README.md';

// Mutable so tests can point the hook at directories of their own.
export const reindexRequestPaths = {
  requestsDir: path.resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'reindex-requests',
  ),
  seenFile: path.join(
    process.cwd(),
    '/../../../persistent/reindex-requests-seen.json',
  ),
};

export function listReindexRequests(): string[] {
  let { requestsDir } = reindexRequestPaths;
  // The folder always holds its README, so a missing folder means the hook is
  // looking in the wrong place, and would otherwise never find a request.
  if (!fs.existsSync(path.join(requestsDir, README))) {
    throw new Error(`Expected reindex requests in ${requestsDir}`);
  }
  return fs
    .readdirSync(requestsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && entry.name.endsWith('.md') && entry.name !== README,
    )
    .map((entry) => entry.name)
    .sort();
}

export function readSeenReindexRequests(): Set<string> {
  let { seenFile } = reindexRequestPaths;
  if (!fs.existsSync(seenFile)) {
    return new Set();
  }
  let seen: unknown = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
  if (!Array.isArray(seen) || seen.some((name) => typeof name !== 'string')) {
    throw new Error(
      `Expected ${seenFile} to hold a JSON array of reindex request file names`,
    );
  }
  return new Set(seen);
}

// Names stay recorded after their files are removed, so a removed request's
// name never triggers again. The record is written to a temporary file, and the
// returned function renames it into place, so a write cut short never leaves
// one that can't parse. Writing it before the job is queued tells the hook
// whether it can record the requests at all: the temporary file is removed
// first, so writing it needs the same access to the directory the rename does.
export function stageSeenReindexRequests(names: Iterable<string>): () => void {
  let { seenFile } = reindexRequestPaths;
  let tmpFile = `${seenFile}.tmp`;
  fs.rmSync(tmpFile, { force: true });
  fs.writeFileSync(
    tmpFile,
    JSON.stringify([...new Set(names)].sort(), null, 2) + '\n',
  );
  return () => fs.renameSync(tmpFile, seenFile);
}

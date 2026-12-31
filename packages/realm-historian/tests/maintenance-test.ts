import QUnit from 'qunit';
const { module, test } = QUnit;
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  computeContentHash,
  type ChangeEvent,
  type ChangeEventChange,
} from '@cardstack/runtime-common';
import {
  beginObjectRemoval,
  BLOB_MODE,
  blobBody,
  hashObject,
  ObjectStore,
  TreeBuilder,
} from '../src/git-objects.ts';
import {
  initRepo,
  MAIN_REF,
  readMain,
  repoPath,
  updateMain,
} from '../src/repo-format.ts';
import {
  bloomFilterVersions,
  countObjects,
  isMaintained,
  maintainedHead,
  maintenanceKinds,
  maintainRepo,
  needsMaintenance,
  passLogLine,
  pruneRerunAt,
  revisionsPastCommitGraph,
  writeCommitGraph,
  type MaintenanceResult,
} from '../src/maintenance.ts';
import { BackgroundScheduler } from '../src/background.ts';
import {
  setRealmHistorySink,
  type MaintenanceRecord,
  type RealmHistoryRecord,
} from '../src/telemetry.ts';
import { JOURNAL_START } from '../src/consumer.ts';
import type { RecordedRealm } from '../src/realms.ts';
import { probeGit } from '../src/git-capabilities.ts';
import { Recorder } from '../src/recorder.ts';
import { Semaphore } from '../src/semaphore.ts';
import { DEFAULT_GROUPING_LIMITS } from '../src/grouper.ts';
import {
  appendEvent,
  insertRealm,
  setupTestDatabase,
  sleep,
  waitUntil,
  type TestRealm,
} from './helpers.ts';
import { fsck, git } from './git-objects-test.ts';

const IDENTITY = { name: 'test', email: 'test', timestamp: 0 };

// Writes `count` revisions as loose objects, each changing one of 200 files
// spread over 50 directories, and returns their ids, oldest first.
async function writeLooseHistory(
  gitDir: string,
  count: number,
  { from = 0, parent }: { from?: number; parent?: string } = {},
): Promise<string[]> {
  let store = new ObjectStore(gitDir);
  let tree = new TreeBuilder();
  if (parent) {
    for (let line of (await git(gitDir, 'ls-tree', '-r', parent))
      .trim()
      .split('\n')) {
      let [meta, path] = line.split('\t');
      tree.set(path, { mode: BLOB_MODE, id: meta.split(' ')[2] });
    }
  }
  let ids: string[] = [];
  for (let i = from; i < from + count; i++) {
    tree.set(pathOf(i), {
      mode: BLOB_MODE,
      id: (await store.writeBlob(`{"revision":${i}}\n`)).id,
    });
    let { id } = await store.writeCommit({
      tree: await tree.write(store),
      parents: parent ? [parent] : [],
      author: { ...IDENTITY, timestamp: i },
      committer: { ...IDENTITY, timestamp: i },
      message: `revision ${i}`,
    });
    await updateMain(gitDir, id, parent);
    ids.push(id);
    parent = id;
  }
  return ids;
}

function gitWritesVersion2Filters(): boolean {
  let [, major, minor] = /(\d+)\.(\d+)/.exec(
    execFileSync('git', ['--version'], { encoding: 'utf8' }),
  )!;
  return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 46);
}

// Every running process naming the repo in its command line.
function runningGits(gitDir: string): string[] {
  try {
    return execFileSync('pgrep', ['-f', gitDir], { encoding: 'utf8' })
      .trim()
      .split('\n');
  } catch (error: any) {
    // pgrep exits 1 when nothing matches; anything else, such as pgrep
    // missing, would pass the check without checking.
    if (error?.status === 1) {
      return [];
    }
    throw error;
  }
}

function pathOf(i: number): string {
  return `d${i % 50}/f${Math.floor(i / 50) % 4}.json`;
}

// Writes `count` revisions straight into a pack with `git fast-import`, each
// changing the one file of one of 500 directories, so a revision's root tree
// is wide, as a realm with many card types' directories is.
async function importHistory(gitDir: string, count: number): Promise<void> {
  let stream: string[] = [];
  for (let i = 0; i < count; i++) {
    let message = `revision ${i}\n`;
    let content = `{"revision":${i}}\n`;
    stream.push(
      `commit ${MAIN_REF}`,
      `mark :${i + 1}`,
      `committer test <test> ${i} +0000`,
      `data ${Buffer.byteLength(message)}`,
      message,
      ...(i > 0 ? [`from :${i}`] : []),
      `M 100644 inline ${importedPathOf(i)}`,
      `data ${Buffer.byteLength(content)}`,
      content,
    );
  }
  await gitWithInput(gitDir, ['fast-import', '--quiet'], stream.join('\n'));
}

function importedPathOf(i: number): string {
  return `d${i % 500}/card.json`;
}

// Runs git with `input` on its standard input, against the repo when one is
// given.
function gitWithInput(
  gitDir: string | undefined,
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let child = spawn('git', gitDir ? [`--git-dir=${gitDir}`, ...args] : args, {
      env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`git ${args[0]} exited ${code}: ${stderr}`));
      }
    });
    child.stdin.end(input);
  });
}

// Every object HEAD reaches: commits, trees and blobs.
async function reachableObjects(gitDir: string): Promise<string[]> {
  return (await git(gitDir, 'rev-list', '--objects', MAIN_REF))
    .trim()
    .split('\n')
    .map((line) => line.split(' ')[0]);
}

// The ids `git cat-file -e` doesn't find.
async function missingObjects(
  gitDir: string,
  ids: string[],
): Promise<string[]> {
  let missing: string[] = [];
  for (let id of ids) {
    try {
      await git(gitDir, 'cat-file', '-e', id);
    } catch {
      missing.push(id);
    }
  }
  return missing;
}

// The commits the commit-graph holds, read from each layer's OID Lookup
// chunk (`OIDL`) of 32-byte SHA-256 ids, with the layer's commit count from the last entry of its
// OID Fanout chunk (`OIDF`).
async function graphCommits(gitDir: string): Promise<Set<string>> {
  let directory = join(gitDir, 'objects', 'info', 'commit-graphs');
  let chain: string[];
  try {
    chain = (await readFile(join(directory, 'commit-graph-chain'), 'utf8'))
      .trim()
      .split('\n');
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return new Set();
    }
    throw error;
  }
  let commits = new Set<string>();
  for (let layer of chain) {
    let bytes = await readFile(join(directory, `graph-${layer}.graph`));
    if (bytes.toString('latin1', 0, 4) !== 'CGPH') {
      throw new Error(`graph-${layer}.graph is not a commit-graph`);
    }
    let chunkCount = bytes[6];
    let chunks = new Map<string, number>();
    for (let i = 0; i < chunkCount; i++) {
      let entry = 8 + i * 12;
      chunks.set(
        bytes.toString('latin1', entry, entry + 4),
        Number(bytes.readBigUInt64BE(entry + 4)),
      );
    }
    let count = bytes.readUInt32BE(chunks.get('OIDF')! + 255 * 4);
    let lookup = chunks.get('OIDL')!;
    for (let i = 0; i < count; i++) {
      commits.add(
        bytes.toString('hex', lookup + i * 32, lookup + (i + 1) * 32),
      );
    }
  }
  return commits;
}

// Serves the directory's files as they are, the way a static file server
// over the read-only EFS tunnel does: git's dumb HTTP protocol.
async function serveFiles(
  root: string,
): Promise<{ url: string; close(): Promise<void> }> {
  let server: Server = createServer((request, response) => {
    let path = normalize(
      join(
        root,
        decodeURIComponent(new URL(request.url!, 'http://x').pathname),
      ),
    );
    if (!path.startsWith(root)) {
      response.writeHead(403).end();
      return;
    }
    stat(path).then(
      (info) => {
        if (!info.isFile()) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        createReadStream(path).pipe(response);
      },
      () => response.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function cloneBare(source: string, destination: string): Promise<string> {
  await gitWithInput(
    undefined,
    ['clone', '--bare', '--quiet', source, destination],
    '',
    { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  );
  return (await readMain(destination))!;
}

// The best of `runs` wall-clock times of a path-filtered `git log`, and its
// output.
async function timeLog(
  gitDir: string,
  config: string[],
  path: string,
  runs = 5,
): Promise<{ bestMs: number; output: string }> {
  let bestMs = Infinity;
  let output = '';
  for (let run = 0; run < runs; run++) {
    let started = performance.now();
    output = await git(
      gitDir,
      ...config,
      'log',
      '--format=%H',
      MAIN_REF,
      '--',
      path,
    );
    bestMs = Math.min(bestMs, performance.now() - started);
  }
  return { bestMs, output };
}

// The `definitely_not` count of git's Bloom filter statistics for a
// path-filtered `git log`, or undefined when git used no Bloom filter.
async function bloomDefinitelyNot(
  gitDir: string,
  directory: string,
  path: string,
): Promise<number | undefined> {
  let trace = join(directory, 'trace.json');
  await rm(trace, { force: true });
  await gitWithInput(gitDir, ['log', '--format=%H', MAIN_REF, '--', path], '', {
    ...process.env,
    GIT_TRACE2_EVENT: trace,
  });
  for (let line of (await readFile(trace, 'utf8')).split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    let event = JSON.parse(line);
    if (event.category === 'bloom' && event.key === 'statistics') {
      return event.value.definitely_not;
    }
  }
  return undefined;
}

module('maintenance', (hooks) => {
  let root: string;
  let gitDir: string;

  hooks.beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'realm-maintenance-'));
    gitDir = join(root, 'realm.git');
    await initRepo(gitDir);
  });

  hooks.afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test('a pass packs every loose object HEAD reaches and prunes the ones it does not, once past the expiry', async (assert) => {
    let commits = await writeLooseHistory(gitDir, 20);
    let store = new ObjectStore(gitDir);
    let orphans: string[] = [];
    for (let i = 0; i < 5; i++) {
      orphans.push(
        (await store.writeBlob(`captured, never committed ${i}`)).id,
      );
    }
    let reachable = await reachableObjects(gitDir);

    let first = await maintainRepo(gitDir);
    assert.strictEqual(
      first.before.looseObjects,
      reachable.length + orphans.length,
      'every object starts loose',
    );
    assert.strictEqual(first.after.packs, 1);
    assert.strictEqual(first.after.packedObjects, reachable.length);
    assert.strictEqual(
      first.after.looseObjects,
      orphans.length,
      'objects younger than the expiry stay loose',
    );
    assert.strictEqual(first.pruned, 0);
    assert.deepEqual(await missingObjects(gitDir, orphans), []);

    // A temporary file a crashed object write left behind, which prune
    // removes too but which isn't an object.
    await writeFile(
      join(gitDir, 'objects', orphans[0].slice(0, 2), 'tmp_obj_left_behind'),
      'partial',
    );
    let second = await maintainRepo(gitDir, { pruneExpiryMs: 0 });
    assert.strictEqual(second.pruned, orphans.length, 'objects pruned');
    await assert.rejects(
      stat(
        join(gitDir, 'objects', orphans[0].slice(0, 2), 'tmp_obj_left_behind'),
      ),
      'the temporary file is gone',
    );
    assert.strictEqual(second.after.looseObjects, 0, 'no loose object is left');
    assert.deepEqual(
      await missingObjects(gitDir, orphans),
      orphans,
      'the objects no revision uses are gone',
    );
    assert.deepEqual(
      await missingObjects(gitDir, reachable),
      [],
      'every object a revision uses remains',
    );
    assert.strictEqual(await readMain(gitDir), commits[commits.length - 1]);
    assert.strictEqual(await fsck(gitDir), '');
  });

  test('an object captured again is kept past the expiry its first capture passed', async (assert) => {
    let [first] = await writeLooseHistory(gitDir, 1);
    let store = new ObjectStore(gitDir);
    let content = 'captured two hours ago, never committed';
    let { id } = await store.writeBlob(content);
    let twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    await utimes(store.pathOf(id), twoHoursAgo, twoHoursAgo);

    // The same bytes captured again, for a revision about to commit.
    let again = await store.writeBlob(content);
    assert.false(again.written, 'the object is not written twice');
    let result = await maintainRepo(gitDir);
    assert.strictEqual(result.pruned, 0, 'nothing is old enough to prune');

    let tree = new TreeBuilder();
    tree.set('card.json', { mode: BLOB_MODE, id });
    let { id: commit } = await store.writeCommit({
      tree: await tree.write(store),
      parents: [first],
      author: IDENTITY,
      committer: IDENTITY,
      message: 'uses the object captured again',
    });
    await updateMain(gitDir, commit, first);
    assert.deepEqual(await missingObjects(gitDir, [id]), []);
    assert.strictEqual(await fsck(gitDir), '');
  });

  test('a reader keeps answering while a pass repacks the repo', async (assert) => {
    await writeLooseHistory(gitDir, 300);
    let reachable = await reachableObjects(gitDir);
    let log = await git(gitDir, 'log', '--format=%H %T', MAIN_REF);
    let batch = `${reachable.join('\n')}\n`;
    let check = await gitWithInput(
      gitDir,
      ['cat-file', '--batch-check'],
      batch,
    );

    let done = false;
    let reads = 0;
    let failures: string[] = [];
    let reader = (async () => {
      while (!done) {
        try {
          if ((await git(gitDir, 'log', '--format=%H %T', MAIN_REF)) !== log) {
            failures.push('git log answered differently');
          }
          let answer = await gitWithInput(
            gitDir,
            ['cat-file', '--batch-check'],
            batch,
          );
          if (answer !== check) {
            failures.push('git cat-file answered differently');
          }
        } catch (error) {
          failures.push(String(error));
        }
        reads++;
      }
    })();
    let result = await maintainRepo(gitDir, { pruneExpiryMs: 0 }).finally(
      () => (done = true),
    );
    await reader;

    assert.strictEqual(result.before.looseObjects, reachable.length);
    assert.strictEqual(result.after.looseObjects, 0);
    assert.true(reads > 0, 'the reader read during the pass');
    assert.deepEqual(failures, [], 'every read answered, unchanged');
  });

  test('a path-filtered git log on a 1,000-revision repo uses the Bloom filters and is faster with the commit-graph', async (assert) => {
    await importHistory(gitDir, 1000);
    let path = importedPathOf(57);
    let without = await timeLog(gitDir, ['-c', 'core.commitGraph=false'], path);
    assert.strictEqual(
      await bloomDefinitelyNot(gitDir, root, path),
      undefined,
      'no Bloom filter before the commit-graph is written',
    );

    let result = await maintainRepo(gitDir);
    assert.strictEqual(
      (await graphCommits(gitDir)).size,
      1000,
      'the commit-graph holds every revision',
    );
    let definitelyNot = await bloomDefinitelyNot(gitDir, root, path);
    assert.notStrictEqual(definitelyNot, undefined, 'git used Bloom filters');
    assert.true(
      definitelyNot! >= 900,
      `the Bloom filters rule out at least 900 of 1,000 revisions without reading their trees (${definitelyNot})`,
    );
    let withGraph = await timeLog(gitDir, [], path);
    assert.strictEqual(
      withGraph.output,
      without.output,
      'the same revisions, newest first',
    );
    assert.strictEqual(withGraph.output.trim().split('\n').length, 2);
    assert.true(
      withGraph.bestMs < without.bestMs,
      `git log -- ${path}: ${withGraph.bestMs.toFixed(1)} ms with the commit-graph, ${without.bestMs.toFixed(1)} ms without (commit-graph written in ${result.durations.commitGraph.toFixed(0)} ms)`,
    );
  });

  test('the revisions past the commit-graph count a readable single graph file over the chain, and the chain only up to its first missing layer', async (assert) => {
    let info = join(gitDir, 'objects', 'info');
    let single = join(info, 'commit-graph');
    // A single graph file of 2 revisions, set aside while the chain is
    // written.
    let ids = await writeLooseHistory(gitDir, 2);
    await git(gitDir, 'commit-graph', 'write', '--reachable');
    let singleBytes = await readFile(single);
    await rm(single);
    // A chain of three layers of 3, 2 and 1 revisions, and one revision
    // past it.
    let parent = ids[1];
    let from = 2;
    for (let count of [1, 2, 1, 1]) {
      parent = (await writeLooseHistory(gitDir, count, { from, parent })).at(
        -1,
      )!;
      from += count;
      if (from < 7) {
        await git(
          gitDir,
          'commit-graph',
          'write',
          '--reachable',
          '--split=no-merge',
        );
      }
    }
    let directory = join(info, 'commit-graphs');
    let layers = (await readFile(join(directory, 'commit-graph-chain'), 'utf8'))
      .trim()
      .split('\n');
    assert.strictEqual(layers.length, 3, 'the chain has three layers');
    assert.strictEqual(await revisionsPastCommitGraph(gitDir), 1);

    await writeFile(single, singleBytes);
    assert.strictEqual(
      await revisionsPastCommitGraph(gitDir),
      5,
      'a readable single file is the graph git reads, though the chain holds more',
    );
    await writeFile(single, 'not a commit-graph');
    assert.strictEqual(
      await revisionsPastCommitGraph(gitDir),
      1,
      'an unreadable single file leaves the chain',
    );
    await rm(single);

    await rm(join(directory, `graph-${layers[1]}.graph`));
    assert.strictEqual(
      await revisionsPastCommitGraph(gitDir),
      4,
      'only the layer before the missing one counts',
    );
    await rm(join(directory, `graph-${layers[0]}.graph`));
    assert.strictEqual(
      await revisionsPastCommitGraph(gitDir),
      7,
      'a chain whose first layer is missing holds nothing',
    );
  });

  test('the commit-graph gains the revisions since its last write as a new layer', async (assert) => {
    let first = await writeLooseHistory(gitDir, 10);
    await writeCommitGraph(gitDir);
    let second = await writeLooseHistory(gitDir, 10, {
      from: 10,
      parent: first[first.length - 1],
    });
    assert.strictEqual((await graphCommits(gitDir)).size, 10);
    await writeCommitGraph(gitDir);
    assert.deepEqual(
      [...(await graphCommits(gitDir))].sort(),
      [...first, ...second].sort(),
    );
    assert.strictEqual(await fsck(gitDir), '');
  });

  // A git before 2.46 writes only version 1 filters.
  QUnit.test.if(
    'a commit-graph with version 1 Bloom filters, or a chain with a missing or unreadable layer, is rewritten as one version 2 layer',
    gitWritesVersion2Filters(),
    async (assert) => {
      let first = await writeLooseHistory(gitDir, 50);
      await git(
        gitDir,
        '-c',
        'commitGraph.changedPathsVersion=1',
        'commit-graph',
        'write',
        '--reachable',
        '--changed-paths',
      );
      assert.deepEqual(await bloomFilterVersions(gitDir), [1]);
      let second = await writeLooseHistory(gitDir, 5, {
        from: 50,
        parent: first[first.length - 1],
      });
      await writeCommitGraph(gitDir);
      assert.deepEqual(
        await bloomFilterVersions(gitDir),
        [2],
        'one layer, of version 2 filters',
      );
      assert.deepEqual(
        [...(await graphCommits(gitDir))].sort(),
        [...first, ...second].sort(),
      );
      let third = await writeLooseHistory(gitDir, 5, {
        from: 55,
        parent: second[second.length - 1],
      });
      await writeCommitGraph(gitDir);
      assert.deepEqual(
        await bloomFilterVersions(gitDir),
        [2, 2],
        'a version 2 chain gains a layer rather than being rewritten',
      );
      assert.strictEqual((await graphCommits(gitDir)).size, 60);

      let graphs = join(gitDir, 'objects', 'info', 'commit-graphs');
      let [oldest] = (
        await readFile(join(graphs, 'commit-graph-chain'), 'utf8')
      )
        .trim()
        .split('\n');
      await rm(join(graphs, `graph-${oldest}.graph`));
      let fourth = await writeLooseHistory(gitDir, 5, {
        from: 60,
        parent: third[third.length - 1],
      });
      assert.deepEqual(await bloomFilterVersions(gitDir), [0, 2]);
      await writeCommitGraph(gitDir);
      assert.deepEqual(
        await bloomFilterVersions(gitDir),
        [2],
        'a chain missing a layer file is rewritten whole',
      );
      assert.deepEqual(
        [...(await graphCommits(gitDir))].sort(),
        [...first, ...second, ...third, ...fourth].sort(),
      );

      let [layer] = (await readFile(join(graphs, 'commit-graph-chain'), 'utf8'))
        .trim()
        .split('\n');
      let layerPath = join(graphs, `graph-${layer}.graph`);
      let header = (await readFile(layerPath)).subarray(0, 12);
      await rm(layerPath);
      await writeFile(layerPath, header);
      let fifth = await writeLooseHistory(gitDir, 5, {
        from: 65,
        parent: fourth[fourth.length - 1],
      });
      assert.deepEqual(await bloomFilterVersions(gitDir), [0]);
      await writeCommitGraph(gitDir);
      assert.deepEqual(
        await bloomFilterVersions(gitDir),
        [2],
        'a chain with a truncated layer is rewritten whole',
      );
      assert.deepEqual(
        [...(await graphCommits(gitDir))].sort(),
        [...first, ...second, ...third, ...fourth, ...fifth].sort(),
      );
    },
  );

  test('after a pass the repo clones over a file URL and over dumb HTTP from a static file server', async (assert) => {
    let commits = await writeLooseHistory(gitDir, 5);
    let head = commits[commits.length - 1];
    let server = await serveFiles(root);
    try {
      let viaHTTP = `${server.url}/realm.git`;
      await assert.rejects(
        cloneBare(viaHTTP, join(root, 'before.git')),
        'without info/refs a dumb HTTP clone finds nothing to clone',
      );

      await maintainRepo(gitDir);
      await stat(join(gitDir, 'info', 'refs'));
      await stat(join(gitDir, 'objects', 'info', 'packs'));
      assert.strictEqual(
        await cloneBare(`file://${gitDir}`, join(root, 'file-clone.git')),
        head,
      );
      let httpClone = join(root, 'http-clone.git');
      assert.strictEqual(await cloneBare(viaHTTP, httpClone), head);
      assert.strictEqual(await fsck(httpClone), '');
    } finally {
      await server.close();
    }
  });

  test('a pass puts every pack into one once the repo has as many packs as the threshold', async (assert) => {
    let parent: string | undefined;
    let packs: number[] = [];
    let consolidated: boolean[] = [];
    for (let pass = 0; pass < 4; pass++) {
      let ids = await writeLooseHistory(gitDir, 3, { from: pass * 3, parent });
      parent = ids[ids.length - 1];
      let result = await maintainRepo(gitDir, { consolidateAtPacks: 3 });
      packs.push(result.after.packs);
      consolidated.push(result.consolidated);
    }
    assert.deepEqual(packs, [1, 2, 3, 1]);
    assert.deepEqual(consolidated, [false, false, false, true]);
    assert.deepEqual(
      await missingObjects(gitDir, await reachableObjects(gitDir)),
      [],
    );
    assert.strictEqual(await fsck(gitDir), '');
  });

  test("a consolidating pass leaves loose, for the prune, an object of an old pack that HEAD doesn't reach", async (assert) => {
    await writeLooseHistory(gitDir, 3);
    await maintainRepo(gitDir);
    // A pack written for a revision that hasn't committed yet, 10 minutes
    // ago, holding an object nothing reaches.
    let store = new ObjectStore(gitDir);
    let { id } = await store.writeBlob('for a revision not yet committed');
    let packDir = join(gitDir, 'objects', 'pack');
    let name = execFileSync(
      'git',
      [`--git-dir=${gitDir}`, 'pack-objects', '-q', join(packDir, 'pack')],
      { input: `${id}\n`, encoding: 'utf8' },
    ).trim();
    await git(gitDir, 'prune-packed');
    let tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
    for (let file of (await readdir(packDir)).filter((file) =>
      file.includes(name),
    )) {
      await utimes(join(packDir, file), tenMinutesAgo, tenMinutesAgo);
    }

    let result = await maintainRepo(gitDir, { consolidateAtPacks: 2 });
    assert.true(result.consolidated);
    assert.strictEqual(result.after.packs, 1);
    assert.strictEqual(
      await git(gitDir, 'cat-file', 'blob', id),
      'for a revision not yet committed',
      'the object is kept, loose, while it is younger than the expiry',
    );
    assert.strictEqual(result.after.looseObjects, 1);

    let later = await maintainRepo(gitDir, { pruneExpiryMs: 0 });
    assert.strictEqual(later.pruned, 1, 'and pruned once past it');
  });

  test('a consolidating pass drops an unreachable object of a pack older than the expiry', async (assert) => {
    await writeLooseHistory(gitDir, 3);
    await maintainRepo(gitDir);
    let store = new ObjectStore(gitDir);
    let { id } = await store.writeBlob('abandoned long ago');
    let packDir = join(gitDir, 'objects', 'pack');
    let name = execFileSync(
      'git',
      [`--git-dir=${gitDir}`, 'pack-objects', '-q', join(packDir, 'pack')],
      { input: `${id}\n`, encoding: 'utf8' },
    ).trim();
    await git(gitDir, 'prune-packed');
    let twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    for (let file of (await readdir(packDir)).filter((file) =>
      file.includes(name),
    )) {
      await utimes(join(packDir, file), twoHoursAgo, twoHoursAgo);
    }

    let result = await maintainRepo(gitDir, { consolidateAtPacks: 2 });
    assert.true(result.consolidated);
    assert.strictEqual(result.after.packs, 1);
    assert.strictEqual(result.after.looseObjects, 0, 'never written out loose');
    assert.strictEqual(result.pruned, 0);
    await assert.rejects(git(gitDir, 'cat-file', '-e', id), 'it is gone');
  });

  test('a pass whose info/refs names a revision committed after its count leaves a rerun due', async (assert) => {
    await writeLooseHistory(gitDir, 3);
    // A git that commits a revision with a loose object just before it
    // writes info/refs, as the recorder can during a pass.
    let bin = join(root, 'bin');
    await mkdir(bin);
    let realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    await writeFile(
      join(bin, 'git'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *update-server-info*)',
        `    g="$1"; r='${realGit}'`,
        '    export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t',
        '    p=$("$r" "$g" rev-parse refs/heads/main)',
        '    b=$(echo late | "$r" "$g" hash-object -w --stdin)',
        `    t=$(printf '100644 blob %s\\tlate.json\\n' "$b" | "$r" "$g" mktree)`,
        '    c=$("$r" "$g" commit-tree "$t" -p "$p" -m late)',
        '    "$r" "$g" update-ref refs/heads/main "$c" "$p" ;;',
        'esac',
        `exec '${realGit}' "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    let path = process.env.PATH;
    let result: MaintenanceResult;
    process.env.PATH = `${bin}:${path}`;
    try {
      result = await maintainRepo(gitDir);
    } finally {
      process.env.PATH = path;
    }
    let head = await readMain(gitDir);
    assert.strictEqual(
      await maintainedHead(gitDir),
      head,
      'info/refs names the late revision',
    );
    assert.strictEqual(
      result.after.looseObjects,
      0,
      'none were loose at the count',
    );
    assert.true(result.pruneRerun);
    assert.notStrictEqual(await pruneRerunAt(gitDir), undefined);
    assert.true(await needsMaintenance(gitDir), 'so another pass is due');
  });

  test('a commit-graph lock left by a killed git is removed once stale, and a current one is left alone', async (assert) => {
    await writeLooseHistory(gitDir, 3);
    let lock = join(
      gitDir,
      'objects',
      'info',
      'commit-graphs',
      'commit-graph-chain.lock',
    );
    await mkdir(dirname(lock), { recursive: true });
    await writeFile(lock, '');
    await assert.rejects(
      writeCommitGraph(gitDir),
      /File exists/,
      'a lock another git may hold fails the write',
    );
    await stat(lock);

    let twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    await utimes(lock, twoHoursAgo, twoHoursAgo);
    await writeCommitGraph(gitDir);
    assert.strictEqual((await graphCommits(gitDir)).size, 3);
    await assert.rejects(stat(lock), 'the stale lock is gone');
  });

  test('an aborted commit-graph write whose git ignores SIGTERM is killed five seconds later, and the lock it took is removed', async (assert) => {
    await writeLooseHistory(gitDir, 3);
    let lock = join(
      gitDir,
      'objects',
      'info',
      'commit-graphs',
      'commit-graph-chain.lock',
    );
    // A git that takes the lock and then never ends on SIGTERM, as git
    // blocked on a stalled file system doesn't.
    let bin = join(root, 'bin');
    await mkdir(bin);
    let realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    await writeFile(
      join(bin, 'git'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *"commit-graph write"*)',
        '    lock="${1#--git-dir=}/objects/info/commit-graphs/commit-graph-chain.lock"',
        '    mkdir -p "$(dirname "$lock")"',
        '    : > "$lock"',
        "    trap '' TERM",
        '    while :; do sleep 0.1; done ;;',
        'esac',
        `exec '${realGit}' "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    let path = process.env.PATH;
    let controller = new AbortController();
    let write: Promise<void>;
    process.env.PATH = `${bin}:${path}`;
    try {
      write = writeCommitGraph(gitDir, { signal: controller.signal });
      write.catch(() => undefined);
      await waitUntil(
        () =>
          stat(lock).then(
            () => true,
            () => false,
          ),
        { timeoutMs: 5000, intervalMs: 5, what: 'git to take the lock' },
      );
    } finally {
      process.env.PATH = path;
    }

    let aborted = performance.now();
    controller.abort();
    await assert.rejects(write, (error: any) => error?.name === 'AbortError');
    let endedMs = performance.now() - aborted;
    assert.true(
      endedMs >= 4500,
      `the write ended ${Math.round(endedMs)} ms after the abort`,
    );
    assert.true(
      endedMs < 7000,
      `the write ended ${Math.round(endedMs)} ms after the abort`,
    );
    await waitUntil(() => runningGits(gitDir).length === 0, {
      timeoutMs: 1000,
      intervalMs: 10,
      what: 'the git to exit',
    });
    await assert.rejects(stat(lock), 'the lock is gone');
    await writeCommitGraph(gitDir);
    assert.strictEqual((await graphCommits(gitDir)).size, 3);
  });

  test('a pass aborted while git pack-objects writes ends within a second, stops every git it ran, and leaves a repo the next pass cleans up', async (assert) => {
    // Incompressible blobs and no delta search, so pack-objects spends
    // seconds writing the pack.
    let store = new ObjectStore(gitDir);
    let tree = new TreeBuilder();
    for (let i = 0; i < 192; i++) {
      tree.set(pathOf(i), {
        mode: BLOB_MODE,
        id: (await store.writeBlob(randomBytes(512 * 1024))).id,
      });
    }
    let { id: head } = await store.writeCommit({
      tree: await tree.write(store),
      parents: [],
      author: IDENTITY,
      committer: IDENTITY,
      message: 'large files',
    });
    await updateMain(gitDir, head, undefined);
    await git(gitDir, 'config', 'pack.window', '0');
    await git(gitDir, 'config', 'pack.compression', '9');
    let packDir = join(gitDir, 'objects', 'pack');
    let gits = () => runningGits(gitDir);

    let controller = new AbortController();
    let pass = maintainRepo(gitDir, {
      signal: controller.signal,
      pruneExpiryMs: 0,
    });
    let rejected = false;
    pass.catch(() => (rejected = true));
    await waitUntil(
      async () =>
        (await readdir(packDir)).some((name) => name.startsWith('tmp_pack_')),
      { timeoutMs: 15_000, intervalMs: 5, what: 'pack-objects to write' },
    );
    assert.false(rejected, 'the pass is still running');
    let aborted = performance.now();
    controller.abort();
    await assert.rejects(pass, (error: any) => error?.name === 'AbortError');
    let endedMs = performance.now() - aborted;
    assert.true(
      endedMs < 1000,
      `the pass ended ${Math.round(endedMs)} ms after the abort`,
    );
    await waitUntil(() => gits().length === 0, {
      timeoutMs: 2000,
      intervalMs: 10,
      what: 'every git the pass ran to exit',
    });
    assert.true(
      (await readdir(packDir)).every((name) => !name.startsWith('pack-')),
      'no pack was completed',
    );
    assert.true(
      (await readdir(packDir)).some((name) => name.startsWith('tmp_pack_')),
      'the stopped pack-objects left its temporary pack',
    );
    assert.false(await isMaintained(gitDir));

    await git(gitDir, 'config', '--unset', 'pack.compression');
    let result = await maintainRepo(gitDir, { pruneExpiryMs: 0 });
    assert.strictEqual(result.after.looseObjects, 0);
    assert.deepEqual(
      (await readdir(packDir)).filter((name) => !name.startsWith('pack-')),
      [],
      'the stopped pack-objects left nothing once it passed the expiry',
    );
    assert.true(await isMaintained(gitDir));
    let server = await serveFiles(root);
    try {
      assert.strictEqual(
        await cloneBare(`${server.url}/realm.git`, join(root, 'clone.git')),
        head,
      );
    } finally {
      await server.close();
    }
    assert.strictEqual(await fsck(gitDir), '');
  });

  test('a pass that leaves the temporary files of a stopped pack-objects runs again once they pass the expiry', async (assert) => {
    await writeLooseHistory(gitDir, 2);
    let packDir = join(gitDir, 'objects', 'pack');
    await mkdir(packDir, { recursive: true });
    let leftover = join(packDir, 'tmp_pack_AbCdEf');
    await writeFile(leftover, 'part of a pack');

    await maintainRepo(gitDir, { pruneExpiryMs: 60_000 });
    assert.true(await isMaintained(gitDir));
    await stat(leftover);
    assert.notStrictEqual(
      await pruneRerunAt(gitDir),
      undefined,
      'a rerun is due for the file the expiry kept',
    );
    let [maintain] = maintenanceKinds({
      historyRoot: root,
      pruneExpiryMs: 60_000,
    });
    assert.deepEqual(
      await maintain.run(
        { id: 'realm', url: 'http://localhost:4201/test-user/realm/' } as any,
        {
          gitDir,
          head: undefined,
          signal: new AbortController().signal,
        } as any,
      ),
      { againAfterMs: 60_000 },
      'the pass asks the scheduler to run again at the expiry',
    );

    let twoMinutesAgo = new Date(Date.now() - 2 * 60_000);
    await utimes(leftover, twoMinutesAgo, twoMinutesAgo);
    await maintainRepo(gitDir, { pruneExpiryMs: 60_000 });
    await assert.rejects(stat(leftover), 'the rerun pruned it');
    assert.strictEqual(await pruneRerunAt(gitDir), undefined);
  });

  test('a pass removes a pack whose index a stopped repack left under a temporary name, once it is an hour old', async (assert) => {
    let ids = await writeLooseHistory(gitDir, 5);
    await maintainRepo(gitDir);
    let more = await writeLooseHistory(gitDir, 2, { from: 5, parent: ids[4] });
    // A repack stopped between its renames: the pack under its final name,
    // its index under the temporary one, and the loose copies still there.
    let packDir = join(gitDir, 'objects', 'pack');
    let hash = (
      await gitWithInput(
        gitDir,
        ['pack-objects', '--all', '--revs', '-q', join(packDir, 'pack')],
        '',
      )
    ).trim();
    let temporaryIndex = join(packDir, `.tmp-99999-pack-${hash}.idx`);
    await rename(join(packDir, `pack-${hash}.idx`), temporaryIndex);
    // A commit after it, so the next pass writes a different pack.
    await writeLooseHistory(gitDir, 1, { from: 7, parent: more[1] });

    let recent = await maintainRepo(gitDir);
    assert.false(recent.consolidated);
    assert.true(
      (await readdir(packDir)).includes(`pack-${hash}.pack`),
      'a recent temporary index may be a running git, so its pack is left alone',
    );

    let twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    await utimes(temporaryIndex, twoHoursAgo, twoHoursAgo);
    let stale = await maintainRepo(gitDir);
    assert.true(stale.consolidated);
    assert.deepEqual(
      (await readdir(packDir)).filter(
        (name) => name.includes(hash) || !name.startsWith('pack-'),
      ),
      [],
      'the pack and its temporary index are gone',
    );
    assert.true(
      (await git(gitDir, 'count-objects', '-v')).includes('\ngarbage: 0\n'),
      'nothing in the repo is garbage',
    );
    assert.deepEqual(
      await missingObjects(gitDir, await reachableObjects(gitDir)),
      [],
    );
    assert.strictEqual(await fsck(gitDir), '');
  });

  test('a pass replaces a temporary pack left by a killed repack, once it is an hour old', async (assert) => {
    let ids = await writeLooseHistory(gitDir, 5);
    await maintainRepo(gitDir);
    // The pack as a `git pack-objects` that outlived its repack leaves it:
    // under a temporary name, with the objects' loose copies gone.
    let packDir = join(gitDir, 'objects', 'pack');
    let temporary: string[] = [];
    for (let name of await readdir(packDir)) {
      let renamed = name.replace(/^pack-/, '.tmp-99999-pack-');
      await rename(join(packDir, name), join(packDir, renamed));
      temporary.push(renamed);
    }
    await writeLooseHistory(gitDir, 2, { from: 5, parent: ids[4] });

    let recent = await maintainRepo(gitDir);
    assert.false(
      recent.consolidated,
      'a recent temporary pack may be a running git, so it is left alone',
    );
    assert.deepEqual(
      (await readdir(packDir)).filter((name) => name.startsWith('.tmp-')),
      temporary.sort(),
    );

    let twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    for (let name of temporary) {
      await utimes(join(packDir, name), twoHoursAgo, twoHoursAgo);
    }
    let stale = await maintainRepo(gitDir);
    assert.true(stale.consolidated, 'the pass repacks everything into one');
    assert.deepEqual(
      (await readdir(packDir)).filter((name) => !name.startsWith('pack-')),
      [],
      'the temporary pack is gone',
    );
    assert.strictEqual(stale.after.packs, 1);
    assert.deepEqual(
      await missingObjects(gitDir, await reachableObjects(gitDir)),
      [],
    );
    let server = await serveFiles(root);
    try {
      assert.strictEqual(
        await cloneBare(`${server.url}/realm.git`, join(root, 'clone.git')),
        await readMain(gitDir),
      );
    } finally {
      await server.close();
    }
    assert.strictEqual(await fsck(gitDir), '');
  });

  test('info/refs records the HEAD the last pass saw', async (assert) => {
    assert.true(
      await isMaintained(join(root, 'absent.git')),
      'no repo, nothing to maintain',
    );
    assert.true(await isMaintained(gitDir), 'no revision, nothing to maintain');
    let [first] = await writeLooseHistory(gitDir, 1);
    assert.false(await isMaintained(gitDir));
    await maintainRepo(gitDir);
    assert.strictEqual(await maintainedHead(gitDir), first);
    assert.true(await isMaintained(gitDir));
    await writeLooseHistory(gitDir, 1, { from: 1, parent: first });
    assert.false(
      await isMaintained(gitDir),
      'a later revision is unmaintained',
    );
  });

  test('a pass that fails after its repack leaves the repo unmaintained', async (assert) => {
    let [first] = await writeLooseHistory(gitDir, 1);
    await maintainRepo(gitDir);
    await writeLooseHistory(gitDir, 3, { from: 1, parent: first });
    // A lock another git holds fails the commit-graph step, which follows
    // the repack.
    let lock = join(
      gitDir,
      'objects',
      'info',
      'commit-graphs',
      'commit-graph-chain.lock',
    );
    await writeFile(lock, '');
    await assert.rejects(maintainRepo(gitDir), /File exists/);
    assert.strictEqual(
      (await countObjects(gitDir)).packs,
      2,
      'the repack step ran',
    );
    assert.strictEqual(
      await maintainedHead(gitDir),
      first,
      'info/refs still names the HEAD of the last complete pass',
    );
    assert.false(await isMaintained(gitDir));
  });

  test("a pass's log line carries its realm, trigger, outcome, durations and object counts", async (assert) => {
    let [head] = await writeLooseHistory(gitDir, 1);
    let result = await maintainRepo(gitDir);
    let fields = Object.fromEntries(
      passLogLine({
        realm: 'http://localhost:4201/test-user/realm/',
        head,
        trigger: 'head-moved',
        outcome: 'done',
        result,
      })
        .split(' ')
        .slice(2)
        .map((pair) => pair.split('=')),
    );
    assert.deepEqual(Object.keys(fields), [
      'realm',
      'head',
      'trigger',
      'outcome',
      'totalMs',
      'repackMs',
      'commitGraphMs',
      'pruneMs',
      'updateServerInfoMs',
      'looseBefore',
      'looseAfter',
      'looseBytesBefore',
      'looseBytesAfter',
      'packsBefore',
      'packsAfter',
      'packBytesBefore',
      'packBytesAfter',
      'consolidated',
      'pruned',
    ]);
    assert.strictEqual(fields.realm, 'http://localhost:4201/test-user/realm/');
    assert.strictEqual(fields.head, head);
    assert.strictEqual(fields.trigger, 'head-moved');
    assert.strictEqual(fields.outcome, 'done');
    assert.strictEqual(fields.looseBefore, String(result.before.looseObjects));
    assert.strictEqual(fields.looseAfter, '0');
    assert.strictEqual(fields.packsAfter, '1');
    assert.strictEqual(fields.consolidated, 'false');
    assert.strictEqual(fields.pruned, '0');
    assert.true(
      /^\d+$/.test(fields.totalMs),
      'durations are whole milliseconds',
    );

    assert.true(
      passLogLine({
        realm: 'http://localhost:4201/test-user/realm/',
        head,
        trigger: 'prune-rerun',
        outcome: 'failed',
        error: new Error('fatal: Unable to create lock'),
      }).endsWith(
        'trigger=prune-rerun outcome=failed error="fatal: Unable to create lock"',
      ),
      'a value with spaces is quoted',
    );
  });

  test('counting objects reports loose and packed objects', async (assert) => {
    await writeLooseHistory(gitDir, 2);
    let loose = await countObjects(gitDir);
    assert.strictEqual(loose.packs, 0);
    assert.true(loose.looseObjects > 0);
    assert.true(loose.looseBytes > 0);
    await maintainRepo(gitDir);
    let packed = await countObjects(gitDir);
    assert.strictEqual(packed.looseObjects, 0);
    assert.strictEqual(packed.packedObjects, loose.looseObjects);
    assert.true(packed.packBytes > 0);
  });
});

module('git capabilities', () => {
  test('the probe reports the version and whether Bloom filters serve one path filter and several', async (assert) => {
    let capabilities = await probeGit();
    let version = (await gitWithInput(undefined, ['--version'], ''))
      .trim()
      .replace(/^git version /, '');
    assert.strictEqual(capabilities.version, version);
    let [major, minor] = version.split('.').map(Number);
    let from251 = major > 2 || (major === 2 && minor >= 51);
    assert.true(capabilities.bloomWithOnePath, 'git 2.27 or later');
    assert.strictEqual(
      capabilities.bloomWithSeveralPaths,
      from251,
      `git ${version} ${capabilities.bloomWithSeveralPaths ? 'uses' : "doesn't use"} Bloom filters with several path filters`,
    );
  });
});

module('maintenance of a recorded repo', (hooks) => {
  let database = setupTestDatabase(hooks);
  let root: string;
  let realmDir: string;
  let historyRoot: string;
  let realm: TestRealm;
  let recorders: Recorder[];
  let fatals: Error[];
  const AUTHOR = '@test-author:localhost';
  const PATH = 'Author/jane.json';
  const T0 = Date.parse('2026-11-11T10:00:00.000Z');
  const { quietPeriodMs } = DEFAULT_GROUPING_LIMITS;

  hooks.beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'realm-maintenance-'));
    realmDir = join(root, 'realm');
    historyRoot = join(root, 'history');
    await mkdir(realmDir, { recursive: true });
    realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/realm/',
    });
    await database.db.execute(
      `INSERT INTO realm_historian_leases (shard, holder, expires_at)
       VALUES ('0', 'maintenance-test-task', now() + interval '1 hour')`,
    );
    recorders = [];
    fatals = [];
  });

  hooks.afterEach(async (assert) => {
    for (let recorder of recorders.splice(0)) {
      await recorder.stop();
    }
    assert.deepEqual(fatals, [], 'no recorder failed');
    await rm(root, { recursive: true, force: true });
  });

  function recorder(): Recorder {
    let created = new Recorder({
      db: database.db,
      realm: { id: realm.id, url: realm.url, directory: realmDir, shard: 0 },
      historyRoot,
      holder: 'maintenance-test-task',
      io: new Semaphore(4),
      onFatal: (error) => fatals.push(error),
    });
    recorders.push(created);
    return created;
  }

  async function save(content: string, offsetMs: number): Promise<ChangeEvent> {
    let full = join(realmDir, PATH);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    let change: ChangeEventChange = {
      path: PATH,
      status: 'M',
      contentHash: computeContentHash(Buffer.from(content)),
      size: Buffer.byteLength(content),
    };
    return appendEvent(database.db, realm, {
      author: AUTHOR,
      changes: [change],
      occurredAt: new Date(T0 + offsetMs),
    });
  }

  test("after an autosave burst, a pass prunes the burst's intermediate captures and keeps every object a revision uses", async (assert) => {
    let target = recorder();
    let saves = Array.from({ length: 8 }, (_, i) => `{"v":${i}}`);
    // Each save is captured before the next lands, as saves seconds apart
    // are, so every intermediate state is written to the repo.
    for (let [i, content] of saves.entries()) {
      await target.record(await save(content, i * 1000));
      await target.settled();
    }
    target.tick(T0 + 7000 + quietPeriodMs);
    await target.settled();

    let gitDir = repoPath(historyRoot, realm.id);
    let revisions = (await git(gitDir, 'rev-list', MAIN_REF))
      .trim()
      .split('\n');
    assert.strictEqual(revisions.length, 1, 'the burst is one revision');
    let intermediates = saves
      .slice(0, -1)
      .map((content) => hashObject('blob', blobBody(content)));
    assert.deepEqual(
      await missingObjects(gitDir, intermediates),
      [],
      'each intermediate save was captured',
    );

    let result = await maintainRepo(gitDir, { pruneExpiryMs: 0 });
    assert.strictEqual(result.pruned, intermediates.length);
    assert.strictEqual(result.after.looseObjects, 0);
    assert.deepEqual(
      await missingObjects(gitDir, intermediates),
      intermediates,
      'the intermediate captures are gone',
    );
    let blobs = (await git(gitDir, 'ls-tree', '-r', MAIN_REF))
      .trim()
      .split('\n')
      .map((line) => line.split(/\s+/)[2]);
    assert.deepEqual(
      blobs,
      [hashObject('blob', blobBody(saves[saves.length - 1]))],
      'the revision holds the last save',
    );
    assert.deepEqual(
      await missingObjects(gitDir, await reachableObjects(gitDir)),
      [],
      'every object the revision uses remains',
    );
    assert.strictEqual(await fsck(gitDir), '');
  });
});

module('maintenance as background work', (hooks) => {
  let database = setupTestDatabase(hooks);
  let root: string;
  let historyRoot: string;
  let realm: TestRealm;
  let realmDir: string;
  let gitDir: string;
  let recorders: Recorder[];
  let schedulers: BackgroundScheduler[];
  let fatals: Error[];
  const AUTHOR = '@test-author:localhost';
  const PATH = 'Author/jane.json';
  const T0 = Date.parse('2026-11-11T10:00:00.000Z');
  const { quietPeriodMs } = DEFAULT_GROUPING_LIMITS;

  hooks.beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'realm-maintenance-'));
    historyRoot = join(root, 'history');
    realmDir = join(root, 'realm');
    await mkdir(realmDir, { recursive: true });
    realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/realm/',
    });
    gitDir = repoPath(historyRoot, realm.id);
    await database.db.execute(
      `INSERT INTO realm_historian_leases (shard, holder, expires_at)
       VALUES ('0', 'maintenance-test-task', now() + interval '1 hour')`,
    );
    recorders = [];
    schedulers = [];
    fatals = [];
  });

  hooks.afterEach(async (assert) => {
    for (let scheduler of schedulers.splice(0)) {
      await scheduler.stop();
    }
    for (let recorder of recorders.splice(0)) {
      await recorder.stop();
    }
    assert.deepEqual(fatals, [], 'no recorder failed');
    for (let repo of await readdir(historyRoot).catch(() => [] as string[])) {
      assert.strictEqual(await fsck(join(historyRoot, repo)), '');
    }
    await rm(root, { recursive: true, force: true });
  });

  function recordedRealm(
    target: TestRealm = realm,
    directory = realmDir,
  ): RecordedRealm {
    return {
      id: target.id,
      url: target.url,
      kind: 'source',
      shard: 0,
      directory,
      cursor: JOURNAL_START,
      head: undefined,
    };
  }

  function recorderFor(
    target: RecordedRealm,
    onCommits?: (count: number) => void,
  ): Recorder {
    let created = new Recorder({
      db: database.db,
      realm: target,
      historyRoot,
      holder: 'maintenance-test-task',
      io: new Semaphore(4),
      onFatal: (error) => fatals.push(error),
      onCommits,
    });
    recorders.push(created);
    return created;
  }

  // A scheduler of the maintenance kinds over the test's realm, whose one
  // recorder reports its revisions to it, as the task's recorders do.
  function schedule(options: {
    quietMs?: number;
    everyMs?: number;
    pruneExpiryMs?: number;
  }): {
    scheduler: BackgroundScheduler;
    recorder: Recorder;
  } {
    let scheduler: BackgroundScheduler;
    let target = recordedRealm();
    let recorder = recorderFor(target, (count) =>
      scheduler.commitsRecorded(realm.id, count),
    );
    scheduler = new BackgroundScheduler({
      kinds: maintenanceKinds({ historyRoot, ...options }),
      recorderFor: () => recorder,
    });
    scheduler.setRealms(new Map([[realm.id, target]]));
    schedulers.push(scheduler);
    return { scheduler, recorder };
  }

  // Dispatches due work, as the task's loop does on every turn, until
  // `condition` holds.
  async function dispatchUntil(
    scheduler: BackgroundScheduler,
    condition: () => Promise<boolean>,
    what: string,
  ): Promise<void> {
    await waitUntil(
      async () => {
        scheduler.dispatch();
        return scheduler.running === 0 && (await condition());
      },
      { timeoutMs: 15_000, intervalMs: 20, what },
    );
  }

  async function save(content: string, offsetMs: number): Promise<ChangeEvent> {
    let full = join(realmDir, PATH);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    let change: ChangeEventChange = {
      path: PATH,
      status: 'M',
      contentHash: computeContentHash(Buffer.from(content)),
      size: Buffer.byteLength(content),
    };
    return appendEvent(database.db, realm, {
      author: AUTHOR,
      changes: [change],
      occurredAt: new Date(T0 + offsetMs),
    });
  }

  // Records one revision of `content`, its group closed by the clock.
  async function revision(
    recorder: Recorder,
    content: string,
    offsetMs: number,
  ): Promise<void> {
    await recorder.record(await save(content, offsetMs));
    recorder.tick(T0 + offsetMs + quietPeriodMs);
    await recorder.settled();
  }

  test('a pass never runs while the recorder holds a group open, and runs once the group commits', async (assert) => {
    let { scheduler, recorder } = schedule({ quietMs: 0, pruneExpiryMs: 0 });
    await revision(recorder, '{"v":0}', 0);
    // A save captured into a group the clock hasn't closed.
    await recorder.record(await save('{"v":1}', 60_000));
    await recorder.settled();

    scheduler.dispatch();
    await waitUntil(() => scheduler.running === 0, { what: 'the job to end' });
    assert.strictEqual(
      await maintainedHead(gitDir),
      undefined,
      'no pass has completed',
    );
    assert.strictEqual(
      (await countObjects(gitDir)).packs,
      0,
      'nothing was packed',
    );

    recorder.tick(T0 + 60_000 + quietPeriodMs);
    await recorder.settled();
    let head = await readMain(gitDir);
    await dispatchUntil(
      scheduler,
      async () => (await maintainedHead(gitDir)) === head,
      'a pass at the new HEAD',
    );
    assert.strictEqual(
      (await git(gitDir, 'rev-list', '--count', MAIN_REF)).trim(),
      '2',
    );
    assert.strictEqual((await countObjects(gitDir)).looseObjects, 0);
  });

  // A scheduler of the maintenance kinds whose realm gets a recorder of its
  // own that hasn't loaded, as a task that has just started gives it.
  function scheduleAfterRestart(pruneExpiryMs: number): {
    scheduler: BackgroundScheduler;
    recorder: Recorder;
  } {
    let target = recordedRealm();
    let recorder = recorderFor(target);
    let scheduler = new BackgroundScheduler({
      kinds: maintenanceKinds({ historyRoot, pruneExpiryMs }),
      recorderFor: () => recorder,
    });
    scheduler.setRealms(new Map([[realm.id, target]]));
    schedulers.push(scheduler);
    return { scheduler, recorder };
  }

  async function looseObjectPaths(): Promise<string[]> {
    let paths: string[] = [];
    for (let fanout of await readdir(join(gitDir, 'objects'))) {
      if (/^[0-9a-f]{2}$/.test(fanout)) {
        for (let name of await readdir(join(gitDir, 'objects', fanout))) {
          paths.push(join(gitDir, 'objects', fanout, name));
        }
      }
    }
    return paths.sort();
  }

  test('a pass after a restart on a repo that has lost its ref stalls the realm and removes nothing', async (assert) => {
    let first = recorderFor(recordedRealm());
    await revision(first, '{"v":0}', 0);
    await revision(first, '{"v":1}', 60_000);
    await first.stop();
    let head = (await readMain(gitDir))!;
    // The ref is gone, the objects are older than the expiry, and the last
    // pass asked for a prune rerun, which is due.
    await git(gitDir, 'update-ref', '-d', MAIN_REF);
    let loose = await looseObjectPaths();
    let twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    for (let path of loose) {
      await utimes(path, twoHoursAgo, twoHoursAgo);
    }
    await writeFile(join(gitDir, 'realm-historian-prune-after'), '0\n');

    let { scheduler, recorder } = scheduleAfterRestart(60 * 60_000);
    scheduler.dispatch();
    await waitUntil(() => recorder.state === 'stalled', {
      what: 'the load to stall the realm',
    });
    await waitUntil(() => scheduler.running === 0, { what: 'the job to end' });
    assert.deepEqual(
      await looseObjectPaths(),
      loose,
      'every object is still there',
    );
    let [row] = await database.db.execute(
      `SELECT status FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    assert.strictEqual(row.status, 'stalled');
    await git(gitDir, 'update-ref', MAIN_REF, head);
  });

  test('a pass leaves alone the repo of a realm whose row says stalled', async (assert) => {
    let first = recorderFor(recordedRealm());
    await revision(first, '{"v":0}', 0);
    await first.stop();
    await database.db.execute(
      `UPDATE realm_history_state SET status = 'stalled' WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    let loose = await looseObjectPaths();

    let { scheduler, recorder } = scheduleAfterRestart(0);
    scheduler.dispatch();
    await waitUntil(() => recorder.state === 'stalled', {
      what: 'the load to find the realm stalled',
    });
    await waitUntil(() => scheduler.running === 0, { what: 'the job to end' });
    assert.deepEqual(await looseObjectPaths(), loose, 'nothing was packed');
    assert.strictEqual((await countObjects(gitDir)).packs, 0);
    assert.strictEqual(await maintainedHead(gitDir), undefined);
  });

  test('a realm records revisions while its pass repacks', async (assert) => {
    let { scheduler, recorder } = schedule({ quietMs: 0, pruneExpiryMs: 0 });
    await revision(recorder, '{"v":0}', 0);
    let first = await readMain(gitDir);

    // A git whose repack waits for the test to remove a gate, as a repack of
    // a large repo on EFS runs for minutes.
    let bin = join(root, 'bin');
    await mkdir(bin);
    let gate = join(root, 'repack-gate');
    let repacking = join(root, 'repacking');
    await writeFile(gate, '');
    let realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    await writeFile(
      join(bin, 'git'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *" repack "*)',
        `    : > '${repacking}'`,
        `    while [ -e '${gate}' ]; do sleep 0.05; done ;;`,
        'esac',
        `exec '${realGit}' "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    let path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      scheduler.dispatch();
      await waitUntil(
        () =>
          stat(repacking).then(
            () => true,
            () => false,
          ),
        { timeoutMs: 5000, what: 'the repack to start' },
      );

      // Without the fix this revision waits for the repack, which waits
      // for the gate.
      let recorded = revision(recorder, '{"v":1}', 60_000).then(() => true);
      assert.true(
        await Promise.race([recorded, sleep(10_000).then(() => false)]),
        'the revision committed while the repack ran',
      );
      assert.strictEqual(
        (await git(gitDir, 'rev-list', '--count', MAIN_REF)).trim(),
        '2',
      );
      assert.strictEqual(scheduler.running, 1, 'the pass is still running');
      assert.strictEqual(await maintainedHead(gitDir), undefined);
    } finally {
      await rm(gate, { force: true });
      process.env.PATH = path;
    }

    await waitUntil(() => scheduler.running === 0, { what: 'the pass to end' });
    let second = await readMain(gitDir);
    assert.notStrictEqual(second, first);
    assert.strictEqual(
      await maintainedHead(gitDir),
      second,
      'info/refs names the HEAD when the pass ended',
    );
    assert.strictEqual(
      (await git(gitDir, 'cat-file', '-p', `${MAIN_REF}:${PATH}`)).trim(),
      '{"v":1}',
    );
  });

  test('a pass keeps an object the realm used after the pass began, even once it is older than the expiry', async (assert) => {
    let recorder = recorderFor(recordedRealm());
    await revision(recorder, '{"v":0}', 0);
    let store = new ObjectStore(gitDir);
    let { id } = await store.writeBlob('captured long ago, used again now');
    let old = new Date(Date.now() - 2 * 60 * 60_000);
    await utimes(store.pathOf(id), old, old);

    let removal = beginObjectRemoval(gitDir);
    try {
      // A capture of the same bytes during the pass, for a revision that
      // hasn't committed yet. The object is then made old again, as a task
      // whose clock is behind would leave it.
      await store.writeBlob('captured long ago, used again now');
      await utimes(store.pathOf(id), old, old);
      let result = await maintainRepo(gitDir, { removal, pruneExpiryMs: 0 });
      assert.strictEqual(result.pruned, 0);
    } finally {
      removal.end();
    }
    assert.strictEqual(
      await git(gitDir, 'cat-file', 'blob', id),
      'captured long ago, used again now',
    );

    let again = await maintainRepo(gitDir, { pruneExpiryMs: 0 });
    assert.strictEqual(again.pruned, 1, 'a pass begun after the use prunes it');
  });

  test('after every 100 revisions the commit-graph covers them all, without waiting for a pass', async (assert) => {
    let { scheduler, recorder } = schedule({});
    // The realm is loaded before it has a repo, so the pass due at load
    // finds nothing to do.
    await dispatchUntil(scheduler, async () => true, 'the load check');

    for (let i = 0; i < 99; i++) {
      await revision(recorder, `{"v":${i}}`, i * 60_000);
    }
    scheduler.dispatch();
    await waitUntil(() => scheduler.running === 0, { what: 'no job' });
    assert.strictEqual((await graphCommits(gitDir)).size, 0, 'no graph yet');

    await revision(recorder, '{"v":99}', 99 * 60_000);
    let commits = (await git(gitDir, 'rev-list', MAIN_REF)).trim().split('\n');
    assert.strictEqual(commits.length, 100);
    await dispatchUntil(
      scheduler,
      async () => (await graphCommits(gitDir)).size > 0,
      'the commit-graph',
    );
    assert.deepEqual(
      [...(await graphCommits(gitDir))].sort(),
      commits.sort(),
      'the graph covers every revision',
    );
    assert.strictEqual(
      await maintainedHead(gitDir),
      undefined,
      'no pass ran: the realm has not been quiet long enough',
    );
  });

  test('a realm that never goes quiet still gets a pass every `everyMs`, between its revisions', async (assert) => {
    let { scheduler, recorder } = schedule({ everyMs: 300 });
    // The realm is loaded before it has a repo, so the pass due at load
    // finds nothing to do, and the next comes due `everyMs` later.
    await dispatchUntil(scheduler, async () => true, 'the load check');

    // A revision every 100 ms: never the 5 quiet minutes a pass otherwise
    // waits for.
    let i = 0;
    let passed = false;
    while (!passed && i < 50) {
      await revision(recorder, `{"v":${i}}`, i * 1000);
      scheduler.dispatch();
      await sleep(100);
      passed = (await maintainedHead(gitDir)) !== undefined;
      i++;
    }
    assert.true(
      passed,
      `a pass ran while revisions kept coming (${i} revisions)`,
    );
    await waitUntil(() => scheduler.running === 0, { what: 'the pass to end' });
    assert.strictEqual(await fsck(gitDir), '');
  });

  test('a pass that leaves captures younger than the prune expiry runs again once they have passed it', async (assert) => {
    let { scheduler, recorder } = schedule({ quietMs: 0, pruneExpiryMs: 1500 });
    let saves = ['{"v":0}', '{"v":1}', '{"v":2}', '{"v":3}'];
    for (let [i, content] of saves.entries()) {
      await recorder.record(await save(content, i * 1000));
      await recorder.settled();
    }
    recorder.tick(T0 + 3000 + quietPeriodMs);
    await recorder.settled();
    let head = await readMain(gitDir);
    let intermediates = saves
      .slice(0, -1)
      .map((content) => hashObject('blob', blobBody(content)));

    await dispatchUntil(
      scheduler,
      async () => (await maintainedHead(gitDir)) === head,
      'the first pass',
    );
    assert.strictEqual(
      (await countObjects(gitDir)).looseObjects,
      intermediates.length,
      'the first pass keeps captures younger than the expiry',
    );

    await dispatchUntil(
      scheduler,
      async () => (await countObjects(gitDir)).looseObjects === 0,
      'the pass after the expiry',
    );
    assert.deepEqual(
      await missingObjects(gitDir, intermediates),
      intermediates,
      'the captures are pruned',
    );
  });

  test('a pass writes a maintenance record of its steps, what it pruned and the repo after it, and a failed pass one with its error', async (assert) => {
    let records: RealmHistoryRecord[] = [];
    setRealmHistorySink((record) => records.push(record));
    let lock = join(
      gitDir,
      'objects',
      'info',
      'commit-graphs',
      'commit-graph-chain.lock',
    );
    try {
      let { scheduler, recorder } = schedule({ quietMs: 0, pruneExpiryMs: 0 });
      let saves = ['{"v":0}', '{"v":1}', '{"v":2}'];
      for (let [i, content] of saves.entries()) {
        await recorder.record(await save(content, i * 1000));
        await recorder.settled();
      }
      recorder.tick(T0 + 2000 + quietPeriodMs);
      await recorder.settled();
      let intermediates = saves
        .slice(0, -1)
        .map((content) => hashObject('blob', blobBody(content)));
      let maintenance = () =>
        records.filter(
          (record): record is MaintenanceRecord =>
            record.kind === 'maintenance',
        );
      await dispatchUntil(
        scheduler,
        async () => maintenance().length === 1,
        'the first pass',
      );
      assert.deepEqual(
        await missingObjects(gitDir, intermediates),
        intermediates,
        'the pass pruned the intermediate captures',
      );
      let after = await countObjects(gitDir);
      let [done] = maintenance();
      let {
        totalMs,
        repackMs,
        commitGraphMs,
        pruneMs,
        updateServerInfoMs,
        ...fields
      } = done;
      assert.deepEqual(
        fields,
        {
          kind: 'maintenance',
          realm: realm.url,
          trigger: 'head-moved',
          outcome: 'done',
          pruned: intermediates.length,
          consolidated: false,
          looseObjects: after.looseObjects,
          looseBytes: after.looseBytes,
          packs: after.packs,
          packBytes: after.packBytes,
          revisionsPastCommitGraph: 1,
        },
        'the pass is recorded with the repo as it left it',
      );
      assert.deepEqual(
        { looseObjects: after.looseObjects, packs: after.packs },
        { looseObjects: 0, packs: 1 },
      );
      assert.true(
        [totalMs, repackMs, commitGraphMs, pruneMs, updateServerInfoMs].every(
          (ms) => typeof ms === 'number' && ms >= 0,
        ),
        'each step is timed',
      );

      // A lock another git holds fails the next pass's commit-graph step.
      await writeFile(lock, '');
      await revision(recorder, '{"v":3}', 60_000);
      await dispatchUntil(
        scheduler,
        async () => maintenance().length === 2,
        'the failing pass',
      );
      let failed = maintenance()[1];
      assert.deepEqual(
        {
          outcome: failed.outcome,
          trigger: failed.trigger,
          revisionsPastCommitGraph: failed.revisionsPastCommitGraph,
          timed: failed.totalMs !== undefined,
        },
        {
          outcome: 'failed',
          trigger: 'head-moved',
          revisionsPastCommitGraph: 1,
          timed: false,
        },
        'the failed pass is recorded, with the revision the graph lacks',
      );
      assert.true(
        /File exists/.test(failed.error ?? ''),
        `with its error: ${failed.error}`,
      );
      await scheduler.stop();
    } finally {
      await rm(lock, { force: true });
      setRealmHistorySink(undefined);
    }
  });

  test('a pending prune rerun survives a restart', async (assert) => {
    let { scheduler, recorder } = schedule({
      quietMs: 0,
      pruneExpiryMs: 1500,
    });
    let saves = ['{"v":0}', '{"v":1}', '{"v":2}'];
    for (let [i, content] of saves.entries()) {
      await recorder.record(await save(content, i * 1000));
      await recorder.settled();
    }
    recorder.tick(T0 + 2000 + quietPeriodMs);
    await recorder.settled();
    let head = await readMain(gitDir);
    await dispatchUntil(
      scheduler,
      async () => (await maintainedHead(gitDir)) === head,
      'the first pass',
    );
    assert.true(
      (await countObjects(gitDir)).looseObjects > 0,
      'the first pass keeps the young captures',
    );
    assert.notStrictEqual(await pruneRerunAt(gitDir), undefined);

    // A new task: its scheduler and recorder know nothing of the first's.
    await scheduler.stop();
    await recorder.stop();
    let restarted = new BackgroundScheduler({
      kinds: maintenanceKinds({ historyRoot, pruneExpiryMs: 1500 }),
      recorderFor: (target) => recorderFor(target),
    });
    schedulers.push(restarted);
    restarted.setRealms(new Map([[realm.id, recordedRealm()]]));
    await dispatchUntil(
      restarted,
      async () => (await countObjects(gitDir)).looseObjects === 0,
      'the rerun after the restart',
    );
    assert.strictEqual(
      await pruneRerunAt(gitDir),
      undefined,
      'the rerun clears its record',
    );
  });

  test('a loaded realm whose repo a crash left unmaintained gets a pass, and one with nothing to maintain gets no recorder', async (assert) => {
    let first = recorderFor(recordedRealm());
    await revision(first, '{"v":0}', 0);
    await first.stop();
    let other = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/other/',
      diskId: 'test-user/other',
    });
    let otherDir = join(root, 'other');
    await mkdir(otherDir, { recursive: true });

    let started: string[] = [];
    let scheduler = new BackgroundScheduler({
      kinds: maintenanceKinds({ historyRoot }),
      recorderFor: (target) => {
        started.push(target.id);
        return recorderFor(target);
      },
    });
    schedulers.push(scheduler);
    scheduler.setRealms(
      new Map([
        [realm.id, recordedRealm()],
        [other.id, recordedRealm(other, otherDir)],
      ]),
    );
    let head = await readMain(gitDir);
    await dispatchUntil(
      scheduler,
      async () => (await maintainedHead(gitDir)) === head,
      'the pass on the unmaintained repo',
    );
    assert.deepEqual(started, [realm.id], 'only that realm got a recorder');
  });

  test('a realm enabled while the task runs, before its repo exists, fails no pass', async (assert) => {
    let records: RealmHistoryRecord[] = [];
    setRealmHistorySink((record) => records.push(record));
    try {
      let scheduler: BackgroundScheduler;
      let target = recordedRealm();
      let recorder = recorderFor(target, (count) =>
        scheduler.commitsRecorded(realm.id, count),
      );
      scheduler = new BackgroundScheduler({
        kinds: maintenanceKinds({ historyRoot, quietMs: 0 }),
        recorderFor: () => recorder,
      });
      schedulers.push(scheduler);
      scheduler.setRealms(new Map());
      scheduler.dispatch();

      // The realm loads while its first recorder creates the repo, which
      // has made its directories but not its config. Its HEAD is empty, as a
      // process killed while creating it could leave it, which git reads as
      // no repo at all.
      for (let directory of [
        ['objects', 'info'],
        ['objects', 'pack'],
        ['refs', 'heads'],
        ['refs', 'tags'],
      ]) {
        await mkdir(join(gitDir, ...directory), { recursive: true });
      }
      await writeFile(join(gitDir, 'HEAD'), '');
      scheduler.setRealms(new Map([[realm.id, target]]));
      let outcomes = () =>
        records.flatMap((record) =>
          record.kind === 'background' && record.job === 'maintain'
            ? [record.outcome]
            : [],
        );
      await dispatchUntil(
        scheduler,
        async () => outcomes().length > 0,
        'the pass due at load',
      );
      assert.deepEqual(
        outcomes(),
        ['ran'],
        'the pass due at load needs nothing',
      );

      await revision(recorder, '{"v":0}', 0);
      let head = await readMain(gitDir);
      await dispatchUntil(
        scheduler,
        async () => (await maintainedHead(gitDir)) === head,
        'the pass after the first revision',
      );
      assert.deepEqual(outcomes(), ['ran', 'ran'], 'no pass failed');
    } finally {
      setRealmHistorySink(undefined);
    }
  });
});

import QUnit from 'qunit';
const { module, test } = QUnit;
import { readFileSync } from 'fs';
import { basename, join } from 'path';

// A deploy's start script rsyncs some realms' content straight onto their
// disks, and after each of those setup steps it appends a scan event for the
// realms the step rsynced, authored by the realm's bot, so realm history
// attributes the rsync's changes to the deploy. Each scan names its realm's
// directory and bot by hand, and nothing at run time checks them against the
// setup steps or the mounts: a realm left unscanned records its deploy
// changes unattributed, a scan that waits for later copies leaves a sweep
// time to commit the copied files unattributed first, and a wrong bot records
// them under someone else. These tests hold the scans to the start scripts.
const SCRIPTS_DIR = join(import.meta.dirname, '..', 'scripts');
const START_SCRIPTS = ['start-staging.sh', 'start-production.sh'];

const PACKAGE_SCRIPTS: Record<string, string> = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
).scripts;

const SETUP_STEP = /^pnpm (setup:[\w-]+-in-deployment)$/;
const SCAN = /^scan_deployed_realm '([^']+)'$/;

function read(script: string): string {
  return readFileSync(join(SCRIPTS_DIR, script), 'utf8');
}

// The directories a setup step rsyncs into: the destination of each `rsync`
// in its package.json command.
function rsyncedDirectories(startScript: string, step: string): string[] {
  let command = PACKAGE_SCRIPTS[step];
  if (!command) {
    throw new Error(`${startScript} runs ${step}, which package.json lacks`);
  }
  let directories = new Set<string>();
  for (let part of command.split('&&')) {
    let words = part.trim().split(/\s+/);
    if (words[0] === 'rsync') {
      directories.add(words[words.length - 1].replace(/\/+$/, ''));
    }
  }
  return [...directories].sort();
}

// The `<directory>:<bot>` a scan line passes, split in two. A Matrix
// localpart can't hold a colon, so the last one separates them.
function parseScan(value: string): { directory: string; bot: string } {
  let separator = value.lastIndexOf(':');
  return {
    directory: value.slice(0, separator),
    bot: value.slice(separator + 1),
  };
}

// Each setup step the start script runs, with the scans on the lines right
// after it, and every scan line in the script.
function setupSteps(startScript: string) {
  let lines = read(startScript).split('\n');
  let steps: { step: string; scanned: string[] }[] = [];
  for (let [index, line] of lines.entries()) {
    let match = SETUP_STEP.exec(line);
    if (!match) {
      continue;
    }
    let scanned: string[] = [];
    for (let next of lines.slice(index + 1)) {
      let scan = SCAN.exec(next);
      if (!scan) {
        break;
      }
      scanned.push(parseScan(scan[1]).directory);
    }
    steps.push({ step: match[1], scanned: scanned.sort() });
  }
  let scans = lines.flatMap((line) => {
    let scan = SCAN.exec(line);
    return scan ? [parseScan(scan[1])] : [];
  });
  return { steps, scans };
}

// Each realm the start script mounts: its `--path` and the `--username`
// that follows it.
function mountedBots(startScript: string): Map<string, string> {
  return new Map(
    [
      ...read(startScript).matchAll(
        /--path='([^']+)'\s*\\\s*--username='([^']+)'/g,
      ),
    ].map(([, path, username]) => [path, username]),
  );
}

module(basename(import.meta.filename), function () {
  for (let startScript of START_SCRIPTS) {
    test(`${startScript}: each setup step is followed directly by a scan of every realm it rsyncs, and nothing else is scanned`, function (assert) {
      let { steps, scans } = setupSteps(startScript);
      let rsynced = steps.flatMap(({ step }) =>
        rsyncedDirectories(startScript, step),
      );
      assert.ok(rsynced.length > 0, 'the start script rsyncs some realms');
      for (let { step, scanned } of steps) {
        assert.deepEqual(
          scanned,
          rsyncedDirectories(startScript, step),
          `the scans right after ${step} are of the directories it rsyncs`,
        );
      }
      assert.deepEqual(
        scans.map(({ directory }) => directory).sort(),
        rsynced.sort(),
        'the start script scans no directory beyond those',
      );
    });

    test(`${startScript}: each scanned realm is scanned by the bot it is mounted with`, function (assert) {
      let mounted = mountedBots(startScript);
      let { scans } = setupSteps(startScript);
      assert.ok(scans.length > 0, 'the start script scans some realms');
      for (let { directory, bot } of scans) {
        assert.strictEqual(
          bot,
          mounted.get(directory),
          `${directory} is mounted with --username='${mounted.get(directory)}'`,
        );
      }
    });
  }
});

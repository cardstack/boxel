// node --test scripts/measure-boxel-ui-usage/measure.test.mts
//
// Runs measure.mts on made-up database output, the way run.sh feeds it, to
// check how rows are matched to realms and groups.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { COMPLETE_MARKER, EXPECTED_SANITY } from './psql.mts';

const dir = mkdtempSync(join(tmpdir(), 'measure-cli-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// COPY text format: tab-separated fields, newlines escaped as `\n`
function stream(name: string, rows: string[][], complete = true): string {
  let file = join(dir, name);
  let lines = [
    EXPECTED_SANITY,
    ...rows.map((fields) =>
      fields
        .map((f) => f.replace(/\\/g, '\\\\').replace(/\n/g, '\\n'))
        .join('\t'),
    ),
    ...(complete ? [COMPLETE_MARKER] : []),
  ];
  writeFileSync(file, lines.map((l) => `${l}\n`).join(''));
  return file;
}

function measure(args: string[]) {
  return spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, 'measure.mts'),
      '--boxel-ui-src',
      join(import.meta.dirname, 'tests', 'fixture-boxel-ui'),
      ...args,
    ],
    { encoding: 'utf8' },
  );
}

const registry = [
  ['https://r.test/example-user/one/', 'source', 'example-user/one'],
  ['https://r.test/published/x/', 'published', 'x'],
  ['https://r.test/catalog/', 'bootstrap', '/persistent/catalog'],
  ['https://r.test/base/', 'bootstrap', '/persistent/base'],
];

const pill = `import { Pill } from '@cardstack/boxel-ui/components';
el.style.setProperty('--boxel-pill-gap', '1px');
export const p = Pill;`;
const button = `import { Button } from '@cardstack/boxel-ui/components';
export const b = Button;`;

test('database rows are counted under their realm and group', () => {
  let result = measure([
    '--json',
    '--registry',
    stream('registry', registry),
    '--cache',
    stream('cache', [
      [
        'https://r.test/example-user/one/',
        'https://r.test/example-user/one/card.gts',
        pill,
      ],
      [
        'https://r.test/published/x',
        'https://r.test/published/x/my%20card.gts',
        button,
      ],
      ['https://r.test/catalog/', 'https://r.test/catalog/c.gts', button],
      ['https://r.test/base/', 'https://r.test/base/b.gts', button],
      ['https://r.test/gone/', 'https://r.test/gone/g.gts', button],
      [
        'https://r.test/example-user/one/',
        'https://elsewhere.test/e.gts',
        button,
      ],
      [
        'https://r.test/example-user/one/',
        'https://r.test/example-user/one/bad%zz.gts',
        button,
      ],
    ]),
    '--spec-refs',
    stream('spec', [
      ['https://r.test/base/', '@cardstack/boxel-ui/components', 'Button'],
    ]),
  ]);
  assert.equal(result.status, 0, result.stderr);
  let report = JSON.parse(result.stdout);
  assert.deepEqual(report.user.export, {
    'components#Pill': { runtime: { modules: 1, realms: 1 } },
  });
  assert.deepEqual(report.user.knob, {
    '--boxel-pill-gap': { set: { modules: 1, realms: 1 } },
  });
  assert.deepEqual(report.published.export, {
    'components#Button': { runtime: { modules: 1, realms: 1 } },
  });
  assert.deepEqual(report.catalog.export, {
    'components#Button': { runtime: { modules: 1, realms: 1 } },
  });
  let run = report.run;
  assert.equal(run['transpile cache rows'], '7');
  assert.equal(run['cache rows from excluded realms'], '1');
  assert.equal(run['cache rows from realms not in the registry'], '1');
  assert.equal(run["cache rows whose path isn't under their realm"], '1');
  assert.equal(run['modules that failed analysis'], '1');
  assert.equal(run['spec rows from excluded realms'], '1');
});

test('a stream without its completion marker stops the run', () => {
  let result = measure(['--registry', stream('registry-cut', registry, false)]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /didn't finish/);
});

// The read-only file browser: a directory's JSON listing (`null` when it's
// empty, its index.html when it has one), a file's text, or a 404.
function fileBrowser(root: string): Promise<Server> {
  let server = createServer((request, response) => {
    let path = join(
      root,
      decodeURIComponent(new URL(request.url!, 'http://x').pathname),
    );
    if (!existsSync(path)) {
      response.writeHead(404).end();
    } else if (statSync(path).isDirectory()) {
      if (existsSync(join(path, 'index.html'))) {
        response.end(readFileSync(join(path, 'index.html')));
        return;
      }
      let entries = readdirSync(path, { withFileTypes: true }).map((e) => ({
        name: e.isDirectory() ? `${e.name}/` : e.name,
        is_dir: e.isDirectory(),
        size: e.isDirectory() ? 0 : statSync(join(path, e.name)).size,
      }));
      response.end(JSON.stringify(entries.length ? entries : null));
    } else {
      response.end(readFileSync(path));
    }
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(server)),
  );
}

// measure.mts, without blocking the server above
function measureAsync(
  args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  let child = spawn(process.execPath, [
    join(import.meta.dirname, 'measure.mts'),
    '--boxel-ui-src',
    join(import.meta.dirname, 'tests', 'fixture-boxel-ui'),
    ...args,
  ]);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  return new Promise((resolve) =>
    child.on('close', (status) => resolve({ status, stdout, stderr })),
  );
}

function write(file: string, text: string) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

test("realms' files are read through the file browser", async () => {
  let root = join(dir, 'efs');
  write(join(root, 'realms', 'example-user', 'one', 'card.gts'), pill);
  mkdirSync(join(root, 'realms', 'example-user', 'one', 'empty'), {
    recursive: true,
  });
  write(
    join(root, 'realms', 'example-user', 'one', 'site', 'index.html'),
    '<html></html>',
  );
  write(join(root, 'catalog', 'c.gts'), button);
  // nothing for the published realm
  let server = await fileBrowser(root);
  try {
    let { port } = server.address() as { port: number };
    let result = await measureAsync([
      '--json',
      '--fs-url',
      `http://127.0.0.1:${port}`,
      '--registry',
      stream('registry-walk', registry),
    ]);
    assert.equal(result.status, 0, result.stderr);
    let report = JSON.parse(result.stdout);
    let coverage = Object.fromEntries(
      report.coverage.map(([label, ...counts]: string[]) => [
        label,
        counts.join(' '),
      ]),
    );
    assert.equal(coverage['realms'], '1 1 1');
    assert.equal(coverage['realms read from disk'], '1 0 1');
    assert.equal(
      coverage["realms with directories the file browser wouldn't list"],
      '1 0 0',
    );
    assert.equal(coverage['modules read from files'], '1 0 1');
    assert.equal(report.run["realms whose directory wasn't found"], '1');
    assert.deepEqual(report.user.export, {
      'components#Pill': { runtime: { modules: 1, realms: 1 } },
    });
    assert.deepEqual(report.catalog.export, {
      'components#Button': { runtime: { modules: 1, realms: 1 } },
    });
  } finally {
    server.close();
  }
});

test('a file browser that sends no listing stops the run', async () => {
  let root = join(dir, 'not-a-listing');
  write(join(root, 'index.html'), '<html></html>');
  let server = await fileBrowser(root);
  try {
    let { port } = server.address() as { port: number };
    let result = await measureAsync([
      '--fs-url',
      `http://127.0.0.1:${port}`,
      '--registry',
      stream('registry-nolisting', registry),
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /didn't answer with a directory listing/);
  } finally {
    server.close();
  }
});

test('a file and its cached copy count what either shows', async () => {
  let root = join(dir, 'efs-both');
  write(join(root, 'realms', 'example-user', 'one', 'card.gts'), button);
  let server = await fileBrowser(root);
  try {
    let { port } = server.address() as { port: number };
    let result = await measureAsync([
      '--json',
      '--fs-url',
      `http://127.0.0.1:${port}`,
      '--registry',
      stream('registry-both', registry.slice(0, 1)),
      '--cache',
      stream('cache-both', [
        [
          'https://r.test/example-user/one/',
          'https://r.test/example-user/one/card.gts',
          pill,
        ],
      ]),
    ]);
    assert.equal(result.status, 0, result.stderr);
    let report = JSON.parse(result.stdout);
    assert.deepEqual(report.user.export, {
      'components#Button': { runtime: { modules: 1, realms: 1 } },
      'components#Pill': { runtime: { modules: 1, realms: 1 } },
    });
    assert.deepEqual(report.user.knob, {
      '--boxel-pill-gap': { set: { modules: 1, realms: 1 } },
    });
    let coverage = Object.fromEntries(
      report.coverage.map(([label, ...counts]: string[]) => [
        label,
        counts.join(' '),
      ]),
    );
    assert.equal(coverage['modules in both'], '1 0 0');
    assert.equal(
      coverage['…whose cached module shows uses its file lacks'],
      '1 0 0',
    );
    assert.equal(coverage['modules using boxel-ui'], '1 0 0');
  } finally {
    server.close();
  }
});

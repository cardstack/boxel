// `boxel_docs` and the docs it serves: the topic index, a topic and its
// pages, a query's passages, which skills are left out, the server's
// instructions, and the server's own `boxel-mcp` skill. Most tests read small
// skill folders written for the test; the last reads the boxel-skills release
// the marketplace pins.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import {
  boxelSkillsDir,
  boxelSkillsPin,
  boxelSkillsPresent,
} from '../../boxel-cli/scripts/boxel-skills.mts';
import {
  jsonBytes,
  loadDocs,
  NO_DOCS,
  pagesOf,
  readFrontMatter,
  type Docs,
} from '../src/docs.ts';
import { createMcpHandler } from '../src/handler.ts';
import {
  MCP_INSTRUCTIONS_MAX_CHARACTERS,
  MCP_READ_INSTRUCTIONS,
  MCP_WRITE_INSTRUCTIONS,
} from '../src/instructions.ts';
import { DEFAULT_LIMITS, resultTextBytes } from '../src/limits.ts';
import { realmAccessWith } from '../src/realm-access.ts';
import { DOCS_TOOL_NAME, docsTool } from '../src/tools/docs.ts';
import { MCP_TOOLS } from '../src/tools.ts';
import type { Limits, McpCallReport, McpCaller } from '../src/types.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };
const OWN_SKILLS_DIR = resolve(import.meta.dirname, '../plugin/skills');

// Writes `files` (path → text) under a new temporary folder and returns it.
function folder(files: Record<string, string>): string {
  let root = mkdtempSync(join(tmpdir(), 'mcp-docs-'));
  for (let [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function skill(name: string, description: string, body: string, extra = '') {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n${body}`;
}

const OWN = folder({
  'boxel-mcp/SKILL.md': skill(
    'boxel-mcp',
    'The connector skill.',
    '# Boxel MCP\n\nUse the tools.\n',
  ),
});

function release(tag: string): string {
  return folder({
    'catalog-reuse/SKILL.md': skill(
      'catalog-reuse',
      'Search the catalog first, says quokkaflux.',
      `# Catalog reuse (${tag})\n\nSee [the guide](references/guide.md).\n\n## Specs\n\nA spec names a card definition to reuse.\n`,
    ),
    'catalog-reuse/references/guide.md':
      '# Guide\n\nFind a Spec before writing a definition.\n',
    'catalog-reuse/references/example.gts': 'export class Example {}\n',
    'catalog-reuse/references/picture.png': 'not served',
    'boxel/SKILL.md': skill(
      'boxel',
      '>-\n  Write card definitions\n  in .gts files.',
      '# Boxel\n\n## Fields\n\nA `contains` field holds a value; a linksTo field links a card.\n',
    ),
    'boxel-environment/SKILL.md': skill(
      'boxel-environment',
      'Drive the app.',
      '# Environment\n\nThe app-only secret word: zebracorn.\n',
      'boxel:\n  kind: skill\n  surface: app\n',
    ),
    [`only-in-${tag}/SKILL.md`]: skill(
      `only-in-${tag}`,
      `A skill only ${tag} has.`,
      '# Only here\n',
    ),
    'glossary.md': '# Glossary\n\n**Card**: a typed record.\n',
    'index.md': '# Boxel Skills Index\n\nUse realm.ask in the app.\n',
    'index.json': '{}',
  });
}

function docsFor(tag = 'v1.0.0'): Docs {
  return loadDocs({
    ownSkillsDir: OWN,
    boxelSkills: { dir: release(tag), source: `boxel-skills ${tag}` },
  });
}

async function call(
  docs: Docs,
  args: Record<string, unknown>,
  limits: Limits = DEFAULT_LIMITS,
): Promise<{ result: CallToolResult; value: any; report: McpCallReport }> {
  let report: McpCallReport = {};
  let result = await docsTool.call(args, READER, report, {
    realmAccess: realmAccessWith({}),
    limits,
    docs,
    deadline: Infinity,
  });
  return { result, value: result.structuredContent, report };
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(docsTool));
  assert.equal(docsTool.scope, 'boxel:read');
  assert.equal(docsTool.definition.name, DOCS_TOOL_NAME);
  assert.deepEqual(docsTool.definition.annotations, {
    title: 'Read the Boxel docs',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.match(docsTool.definition.description!, /topic `boxel-mcp`/);
});

test('with no input, lists the topics: boxel-mcp first, app-only skills left out', async () => {
  let { result, value } = await call(docsFor(), {});
  assert.equal(result.isError, undefined);
  assert.equal(value.source, 'boxel-skills v1.0.0');
  assert.deepEqual(
    value.topics.map((topic: { topic: string }) => topic.topic),
    ['boxel-mcp', 'boxel', 'catalog-reuse', 'only-in-v1.0.0', 'glossary'],
  );
  assert.equal(
    value.topics[1].description,
    'Write card definitions in .gts files.',
  );
  assert.equal(value.truncated, false);
  assert.match(value.next, /boxel-mcp/);
});

test('picks up the skills of whichever release it is given', async () => {
  for (let tag of ['v1.0.0', 'v2.0.0']) {
    let { value } = await call(docsFor(tag), {});
    assert.equal(value.source, `boxel-skills ${tag}`);
    let topics = value.topics.map((topic: { topic: string }) => topic.topic);
    assert.ok(topics.includes(`only-in-${tag}`), `${tag} lists its own skill`);
    let { value: read } = await call(docsFor(tag), { topic: 'catalog-reuse' });
    assert.match(read.text, new RegExp(`Catalog reuse \\(${tag}\\)`));
  }
});

test('without the Boxel skills, serves only its own skill and says so', async () => {
  let docs = loadDocs({
    ownSkillsDir: OWN,
    boxelSkills: { dir: '/nowhere/skills', source: 'boxel-skills v9' },
  });
  let { value } = await call(docs, {});
  assert.equal(value.source, undefined);
  assert.match(value.message, /not installed/);
  assert.deepEqual(
    value.topics.map((topic: { topic: string }) => topic.topic),
    ['boxel-mcp'],
  );
});

test('with a topic, returns its text: a skill, a file it links to, another skill as a skill links to it, the glossary', async () => {
  let docs = docsFor();
  let { value } = await call(docs, { topic: 'catalog-reuse' });
  assert.equal(value.topic, 'catalog-reuse');
  assert.equal(value.path, 'catalog-reuse/SKILL.md');
  assert.equal(value.page, 1);
  assert.equal(value.pages, 1);
  assert.match(value.text, /^---\nname: catalog-reuse/);
  assert.equal(value.next, undefined);
  for (let topic of ['../catalog-reuse/SKILL.md', '../catalog-reuse']) {
    let { value: linked } = await call(docs, { topic });
    assert.equal(linked.path, 'catalog-reuse/SKILL.md', topic);
  }

  for (let topic of [
    'catalog-reuse/references/guide.md',
    'catalog-reuse/../catalog-reuse/references/guide.md',
    // As another skill links to it, relative to that skill's folder.
    '../catalog-reuse/references/guide.md',
    '../../catalog-reuse/references/guide.md',
    // A link to a section reads the whole file.
    '../catalog-reuse/references/guide.md#find-a-spec',
  ]) {
    let { value: linked } = await call(docs, { topic });
    assert.equal(linked.path, 'catalog-reuse/references/guide.md', topic);
    assert.match(linked.text, /Find a Spec/);
  }
  let { value: code } = await call(docs, {
    topic: 'catalog-reuse/references/example.gts',
  });
  assert.equal(code.text, 'export class Example {}\n');

  let { value: glossary } = await call(docs, { topic: 'glossary' });
  assert.equal(glossary.path, 'glossary.md');
  // boxel-skills' own index is for the app: readable by path, never listed.
  let { value: index } = await call(docs, { topic: 'index.md' });
  assert.match(index.text, /Boxel Skills Index/);
});

test('refuses a topic it does not serve: unknown, app-only, binary or naming no file', async () => {
  let docs = docsFor();
  for (let topic of [
    'no-such-skill',
    '../no-such-skill/SKILL.md',
    '..',
    'catalog-reuse/references/picture.png',
    'index.json',
  ]) {
    let { result, value, report } = await call(docs, { topic });
    assert.equal(result.isError, true, topic);
    assert.equal(value.refused, 'not-found', topic);
    assert.match(value.next, /no arguments/);
    assert.equal(report.refused, 'not-found');
  }
  // A topic in an app-only skill says so, and points at the connector's own
  // skill; a skill's link into one resolves to it too.
  for (let topic of [
    'boxel-environment',
    'boxel-environment/SKILL.md',
    'catalog-reuse/../boxel-environment/references/x.md',
    '../../boxel-environment/SKILL.md',
  ]) {
    let { result, value, report } = await call(docs, { topic });
    assert.equal(result.isError, true, topic);
    assert.equal(value.refused, 'not-found', topic);
    assert.match(
      value.message,
      /`boxel-environment` is a skill for the Boxel app/,
    );
    assert.equal(
      value.message.includes('is in `boxel-environment`'),
      topic !== 'boxel-environment',
      topic,
    );
    assert.match(value.next, /`boxel-mcp`/);
    assert.equal(report.refused, 'not-found');
  }
});

test('a long topic comes in pages cut at headings, each within the size limit', async () => {
  let sections = Array.from(
    { length: 40 },
    (_, i) => `## Section ${i}\n\n${'Some "quoted" text.\n'.repeat(30)}\n`,
  );
  let long = `# Long\n\n${sections.join('')}`;
  let docs = loadDocs({
    ownSkillsDir: folder({
      'long/SKILL.md': skill('long', 'A long skill.', long),
    }),
  });
  let limits = { ...DEFAULT_LIMITS, resultBytes: 8_000 };
  let first = await call(docs, { topic: 'long' }, limits);
  let pages: number = first.value.pages;
  assert.ok(pages > 1);
  assert.match(first.value.next, /topic `long` and page 2/);
  let texts: string[] = [];
  for (let page = 1; page <= pages; page++) {
    let { result, value } = await call(docs, { topic: 'long', page }, limits);
    assert.ok(resultTextBytes(result) <= limits.resultBytes, `page ${page}`);
    if (page > 1) {
      assert.match(
        value.text,
        /^## Section/,
        `page ${page} starts at a heading`,
      );
    }
    texts.push(value.text);
  }
  assert.equal(texts.join(''), docs.files.get('long/SKILL.md'));
  let { value } = await call(docs, { topic: 'long', page: pages + 1 }, limits);
  assert.equal(value.refused, 'invalid-input');
});

test('a section longer than a page is cut at its lines, and a line at its characters', () => {
  let text = `# One\n${'x'.repeat(50)}\n${'y'.repeat(30)}\n`;
  let pages = pagesOf(text, 32);
  assert.equal(pages.join(''), text);
  for (let page of pages) {
    assert.ok(jsonBytes(page) <= 32);
  }
});

test('with a query, returns the passages that hold the most of its words', async () => {
  let docs = docsFor();
  let { value } = await call(docs, { query: 'linksTo field' });
  assert.equal(value.passages[0].topic, 'boxel');
  assert.equal(value.passages[0].heading, 'Fields');
  assert.match(value.passages[0].text, /linksTo field links a card/);
  let { value: guide } = await call(docs, { query: 'Spec' });
  let topics = guide.passages.map((p: { topic: string }) => p.topic);
  assert.ok(topics.includes('catalog-reuse/references/guide.md'));
  assert.ok(topics.includes('catalog-reuse'));
});

test('a question in full sentences ranks the section about its subject first, not a long one full of common words', async () => {
  let filler =
    'How do I do this? You can use it for one thing or another, and my card is here.\n'.repeat(
      60,
    );
  let docs = loadDocs({
    ownSkillsDir: folder({
      'long/SKILL.md': skill('long', 'Long.', `# Everything\n\n${filler}`),
      'links/SKILL.md': skill(
        'links',
        'Links.',
        '# Links\n\n## Link a card to another\n\nA `linksTo` field links one card to another card.\n',
      ),
    }),
  });
  let { value } = await call(docs, {
    query: 'how do I link one card to another',
  });
  assert.equal(value.passages[0].topic, 'links');
  assert.equal(value.passages[0].heading, 'Link a card to another');
});

test('a query matches whole words, a plural matching its singular', async () => {
  let docs = loadDocs({
    ownSkillsDir: folder({
      'docs/SKILL.md': skill(
        'docs',
        'Docs.',
        '# Documents\n\nA document holds cards.\n',
      ),
    }),
  });
  let { value: partial } = await call(docs, { query: 'doc' });
  assert.deepEqual(partial.passages, [], '"doc" is not "document"');
  let { value: plural } = await call(docs, { query: 'card' });
  assert.equal(plural.passages.length, 1, '"card" matches "cards"');
});

test('a topic that names a folder reads its README.md or SKILL.md', async () => {
  let docs = loadDocs({
    ownSkillsDir: folder({
      'patterns/SKILL.md': skill('patterns', 'Patterns.', '# Patterns\n'),
      'patterns/list-view/README.md': '# List view\n',
    }),
  });
  for (let [topic, path] of [
    ['patterns/list-view/', 'patterns/list-view/README.md'],
    ['patterns/list-view', 'patterns/list-view/README.md'],
    ['patterns/', 'patterns/SKILL.md'],
  ]) {
    let { value } = await call(docs, { topic });
    assert.equal(value.path, path, topic);
  }
});

test('a query finds nothing in app-only skills, boxel-skills’ index or front matter', async () => {
  let docs = docsFor();
  for (let query of ['zebracorn', 'realm.ask', 'quokkaflux']) {
    let { value } = await call(docs, { query });
    assert.deepEqual(value.passages, [], query);
    assert.match(value.next, /Nothing matched/);
  }
});

test('refuses input it does not take', async () => {
  let docs = docsFor();
  for (let args of [
    { topic: 'boxel', query: 'x' },
    { page: 2 },
    { topic: 'boxel', page: 0 },
    { topic: 'boxel', page: 1.5 },
    { topic: 3 },
    { query: ['x'] },
    { name: 'boxel' },
  ]) {
    let { result, value } = await call(docs, args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(value.refused, 'invalid-input', JSON.stringify(args));
  }
});

test('reads front matter as Claude Code does: a plain value may hold ": "', () => {
  assert.deepEqual(
    readFrontMatter(
      '---\nname: x\ndescription: Use it: always, even here.\nboxel:\n  kind: skill\n  tools:\n    - surface: no\n  surface: "app"\n---\nbody',
    ),
    { name: 'x', description: 'Use it: always, even here.', surface: 'app' },
  );
  assert.deepEqual(
    readFrontMatter("---\nname: 'y'\ndescription: |\n  one\n  two\n---\n"),
    { name: 'y', description: 'one\ntwo' },
  );
  assert.deepEqual(readFrontMatter('# no front matter'), {});
});

test('a handler built without docs serves an empty index', async () => {
  let { value } = await call(NO_DOCS, {});
  assert.deepEqual(value.topics, []);
});

// --- The server's instructions and its own skill ---

// What a connection with `caller`'s scopes is told when it connects, and the
// tools it is listed.
async function connect(
  caller: McpCaller,
): Promise<{ instructions?: string; tools: string[] }> {
  let handler = createMcpHandler({
    realmAccess: realmAccessWith({}),
    outcomes: {},
    limits: DEFAULT_LIMITS,
    telemetry: { toolCall() {}, toolThrew() {} },
    docs: NO_DOCS,
  });
  let rpc = async (method: string, params: Record<string, unknown>) => {
    let response = await handler(
      new Request('https://boxel.example/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
      caller,
    );
    assert.ok(response instanceof Response);
    return ((await response.json()) as { result: any }).result;
  };
  let { instructions } = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  let { tools } = await rpc('tools/list', {});
  return {
    instructions,
    tools: (tools as { name: string }[]).map(({ name }) => name),
  };
}

test('initialize carries instructions within 512 characters, pointing to topic boxel-mcp', async () => {
  for (let text of [MCP_READ_INSTRUCTIONS, MCP_WRITE_INSTRUCTIONS]) {
    assert.ok(
      text.length <= MCP_INSTRUCTIONS_MAX_CHARACTERS,
      `${text.length} characters`,
    );
    assert.match(text, /boxel_docs topic boxel-mcp/);
  }
  assert.equal((await connect(READER)).instructions, MCP_READ_INSTRUCTIONS);
  assert.equal((await connect(WRITER)).instructions, MCP_WRITE_INSTRUCTIONS);
});

// Clients put the instructions in the model's context as soon as it
// connects, so a connection is told of writing exactly when it is listed a
// tool that writes, and of no tool it isn't listed.
test('each connection is told of writing only when it can write, and only of tools it is listed', async () => {
  for (let caller of [READER, WRITER]) {
    let { instructions = '', tools } = await connect(caller);
    let canWrite = MCP_TOOLS.some(
      (tool) =>
        tools.includes(tool.definition.name) &&
        tool.definition.annotations?.readOnlyHint !== true,
    );
    assert.equal(
      /\b(writes?|batch|saved?)\b/i.test(instructions),
      canWrite,
      `${caller.scopes.join(' ')}: ${canWrite ? 'can write, so is told how' : 'may only read, so is told nothing of writing'}`,
    );
    for (let name of instructions.match(/\bboxel_[a-z_]+/g) ?? []) {
      assert.ok(tools.includes(name), `${name} is listed for ${caller.scopes}`);
    }
  }
});

test('the boxel-mcp skill names exactly the tools the server serves', () => {
  let text = readFileSync(join(OWN_SKILLS_DIR, 'boxel-mcp/SKILL.md'), 'utf8');
  let table = /^## Tools\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1];
  assert.ok(table, 'the skill has a Tools section');
  let named = [...table.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((m) => m[1]);
  assert.deepEqual(
    named.sort(),
    MCP_TOOLS.map((tool) => tool.definition.name).sort(),
  );
});

// The skill is read before the tools it names are tried, so no section of it
// names a `boxel_*` tool the server doesn't serve.
test('the boxel-mcp skill names only tools the server serves', () => {
  let served = new Set(MCP_TOOLS.map((tool) => tool.definition.name));
  let text = readFileSync(join(OWN_SKILLS_DIR, 'boxel-mcp/SKILL.md'), 'utf8');
  for (let name of text.match(/\bboxel_[a-z_]+/g) ?? []) {
    assert.ok(served.has(name), `${name} is served`);
  }
});

// `pnpm build:plugin` writes the map; this fails when a tool lacks what the
// map needs, or the map wasn't regenerated after a tool or runner call was added.
test('the runner map covers every tool and every runner call it replaces', () => {
  let map = readFileSync(
    join(OWN_SKILLS_DIR, 'boxel-mcp/references/runner-map.md'),
    'utf8',
  );
  for (let tool of MCP_TOOLS) {
    let name = tool.definition.name;
    assert.ok(tool.differs, `${name} has a \`differs\``);
    assert.ok(map.includes(`| \`${name}\``), `the map names ${name}`);
    for (let call of tool.replaces ?? []) {
      assert.match(
        map,
        new RegExp(
          `\\| \`realm\\.${call.replace('.', '\\.')}\`\\s*\\| \`${name}\``,
        ),
        `the map has realm.${call} → ${name}`,
      );
    }
  }
});

test('the boxel-mcp skill lists no runner call as having no tool when a tool replaces it', () => {
  let text = readFileSync(join(OWN_SKILLS_DIR, 'boxel-mcp/SKILL.md'), 'utf8');
  let section =
    /^### Runner calls with no tool\n([\s\S]*?)(?=^#|(?![\s\S]))/m.exec(
      text,
    )?.[1];
  assert.ok(section, 'the skill has a "Runner calls with no tool" section');
  for (let tool of MCP_TOOLS) {
    for (let call of tool.replaces ?? []) {
      let group = call.split('.')[0];
      assert.ok(
        !section.includes(`\`realm.${call}\``) &&
          !section.includes(`\`realm.${group}.*\``),
        `${tool.definition.name} does realm.${call}`,
      );
    }
  }
});

// The runner's calls, read as text from the host's `METHOD_REACH` rather than
// imported, so the package takes no dependency on the host (ADR 053 §1.2).
function runnerCalls(): string[] {
  let source = readFileSync(
    resolve(import.meta.dirname, '../../host/app/lib/realm-runner/surfaces.ts'),
    'utf8',
  );
  let start = source.indexOf('export const METHOD_REACH');
  let body = source.slice(start, source.indexOf('\n};', start));
  let calls = [...body.matchAll(/^\s+'?([\w.$]+)'?:\s*'/gm)].map((m) => m[1]!);
  assert.ok(calls.length > 40, 'METHOD_REACH lists the runner calls');
  return calls;
}

test('the boxel-mcp skill maps every runner call or names it as having no tool', () => {
  let calls = runnerCalls();
  let replaced = new Set(MCP_TOOLS.flatMap((tool) => tool.replaces ?? []));
  for (let call of replaced) {
    assert.ok(calls.includes(call), `realm.${call} is a runner call`);
  }
  let text = readFileSync(join(OWN_SKILLS_DIR, 'boxel-mcp/SKILL.md'), 'utf8');
  let section =
    /^### Runner calls with no tool\n([\s\S]*?)(?=^#|(?![\s\S]))/m.exec(
      text,
    )?.[1];
  assert.ok(section, 'the skill has a "Runner calls with no tool" section');
  // As `realm.x.y`, `room.y`, `console.*` or a family such as `realm.web.*`.
  let named = [...section.matchAll(/`((?:realm\.)?[\w.$]+\*?)`/g)].map((m) =>
    m[1]!.replace(/^realm\./, ''),
  );
  let missing = calls.filter(
    (call) =>
      !replaced.has(call) &&
      !named.some((name) =>
        name.endsWith('.*')
          ? call.startsWith(name.slice(0, -1))
          : name === call,
      ),
  );
  assert.deepEqual(missing, [], 'runner calls neither mapped nor named');
});

test('every tool that writes points to topic boxel-mcp', () => {
  for (let tool of MCP_TOOLS) {
    if (tool.definition.annotations?.readOnlyHint !== true) {
      assert.match(
        tool.definition.description ?? '',
        /`boxel-mcp`/,
        `${tool.definition.name} names topic boxel-mcp`,
      );
    }
  }
});

// --- The release the marketplace pins ---

// CI fetches the pinned release before the suite runs; a checkout without it
// skips this test (`pnpm --dir packages/boxel-cli fetch:skills` fetches it).
test(
  'serves the pinned boxel-skills release within the size limit',
  { skip: !process.env.CI && !boxelSkillsPresent() },
  async () => {
    let docs = loadDocs({
      ownSkillsDir: OWN_SKILLS_DIR,
      boxelSkills: {
        dir: boxelSkillsDir(),
        source: `boxel-skills ${boxelSkillsPin()}`,
      },
    });
    let index = await call(docs, {});
    assert.equal(index.value.source, `boxel-skills ${boxelSkillsPin()}`);
    assert.equal(index.value.topics[0].topic, 'boxel-mcp');
    assert.equal(index.value.truncated, false);
    assert.ok(index.value.topics.length > 10);
    for (let { topic } of index.value.topics as { topic: string }[]) {
      let first = await call(docs, { topic });
      assert.equal(first.result.isError, undefined, topic);
      for (let page = 1; page <= first.value.pages; page++) {
        let { result } = await call(docs, { topic, page });
        assert.ok(
          resultTextBytes(result) <= DEFAULT_LIMITS.resultBytes,
          `${topic} page ${page}`,
        );
      }
    }
    let search = await call(docs, { query: 'linksToMany relationship' });
    assert.ok(search.value.passages.length > 0);
    assert.ok(resultTextBytes(search.result) <= DEFAULT_LIMITS.resultBytes);
    let question = await call(docs, {
      query: 'how do I link one card to another',
    });
    // No passage answers this question directly, so the first that names
    // linksTo ranks behind passages that only mention links.
    assert.ok(
      question.value.passages
        .slice(0, 5)
        .some((p: { text: string }) => /linksTo/.test(p.text)),
      'a question about linking finds a passage about linksTo in its top 5',
    );
  },
);

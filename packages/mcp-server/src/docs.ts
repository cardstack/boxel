// The documentation `boxel_docs` serves: the server's own skill, `boxel-mcp`
// (`plugin/skills/boxel-mcp/`), and the Boxel skills from the boxel-skills
// release whoever mounts the handler names, which it reads from a folder and
// passes in as the handler's `docs` (ADR 053 §1.2). The realm server reads the
// release the marketplace pins, cloned when its image is built.
//
// A topic is a skill, by its name, which gives its `SKILL.md`; a file inside
// a skill, by its path, so the model can follow a skill's links to its
// references; or a file at the top of the release (`glossary`). A skill whose
// front matter says `boxel.surface: app` is written for the Boxel app's own
// assistant, so none of its files is served.
//
// Everything here is read once, when the docs are loaded, and no call reaches
// a realm.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, posix } from 'node:path';

// The name of the server's own skill, which the index lists first.
export const OWN_SKILL_NAME = 'boxel-mcp';

// The files of a skill that are served: its text, and the code its patterns
// show. Images and other binary files are left out.
const SERVED_EXTENSIONS = new Set(['.md', '.gts', '.ts', '.js', '.json']);

// The skill folders' entry file.
const SKILL_FILE = 'SKILL.md';

// The files at the top of the release that the index lists as topics.
const LISTED_TOP_FILES: readonly DocsListedFile[] = [
  {
    topic: 'glossary',
    path: 'glossary.md',
    description: 'What the words the skills use mean.',
  },
];

// A file at the top of the release that is readable by its path but neither
// listed nor searched: boxel-skills' `index.md` routes the Boxel app's own
// assistant, and names tools only the app has.
const UNLISTED_TOP_FILES = ['index.md'];

export interface DocsSkill {
  // The skill's folder name, which is also its topic.
  name: string;
  // What its front matter says it is for.
  description: string;
}

export interface Docs {
  // Where the Boxel skills came from, such as `boxel-skills v0.1.30`, or
  // undefined when this server has none and serves only its own skill.
  source: string | undefined;
  // The skills, the server's own first, then the others by name.
  skills: readonly DocsSkill[];
  // Each served file's text, by its path from the top of the release: a
  // skill's `catalog-reuse/SKILL.md`, a top file's `glossary.md`.
  files: ReadonlyMap<string, string>;
  // The top files the index lists.
  listedFiles: readonly DocsListedFile[];
  // The release's skills marked `boxel.surface: app`, which are not served,
  // so a topic in one can be refused with where to look instead.
  appOnlySkills: ReadonlySet<string>;
}

export interface DocsListedFile {
  topic: string;
  path: string;
  description: string;
}

// The docs with nothing in them: what a handler built without any serves.
export const NO_DOCS: Docs = {
  source: undefined,
  skills: [],
  files: new Map(),
  listedFiles: [],
  appOnlySkills: new Set(),
};

export interface LoadDocsOptions {
  // The folder that holds the server's own skill folders (`boxel-mcp/`).
  ownSkillsDir: string;
  // The Boxel skills: the `skills/` folder of a boxel-skills release, and
  // what to call it. Left out, or a folder that isn't there, and only the
  // server's own skill is served.
  boxelSkills?: { dir: string; source: string };
}

// Reads both folders and returns what `boxel_docs` serves. A skill in the
// server's own folder wins over one of the same name in the release.
export function loadDocs({ ownSkillsDir, boxelSkills }: LoadDocsOptions): Docs {
  let files = new Map<string, string>();
  let skills: DocsSkill[] = [];
  let appOnlySkills = new Set<string>();
  let own = readSkills(ownSkillsDir, files, new Set(), appOnlySkills);
  let ownNames = new Set(own.map((skill) => skill.name));
  skills.push(...own.sort(byName));
  let listedFiles: DocsListedFile[] = [];
  let source: string | undefined;
  if (boxelSkills && existsSync(boxelSkills.dir)) {
    source = boxelSkills.source;
    skills.push(
      ...readSkills(boxelSkills.dir, files, ownNames, appOnlySkills).sort(
        byName,
      ),
    );
    for (let file of LISTED_TOP_FILES) {
      if (readTopFile(boxelSkills.dir, file.path, files)) {
        listedFiles.push(file);
      }
    }
    for (let path of UNLISTED_TOP_FILES) {
      readTopFile(boxelSkills.dir, path, files);
    }
  }
  return { source, skills, files, listedFiles, appOnlySkills };
}

// Adds a file at the top of the release to `files`, if it is there.
function readTopFile(
  dir: string,
  path: string,
  files: Map<string, string>,
): boolean {
  let file = join(dir, path);
  if (!existsSync(file)) {
    return false;
  }
  files.set(path, readFileSync(file, 'utf8'));
  return true;
}

function byName(a: DocsSkill, b: DocsSkill): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// The skills in `dir`, one per folder holding a `SKILL.md`, with each served
// file of theirs added to `files`. A skill marked for the app only, and one
// named in `skip`, is left out with all its files; the app-only ones are
// added to `appOnly`.
function readSkills(
  dir: string,
  files: Map<string, string>,
  skip: ReadonlySet<string>,
  appOnly: Set<string>,
): DocsSkill[] {
  if (!existsSync(dir)) {
    return [];
  }
  let skills: DocsSkill[] = [];
  for (let name of readdirSync(dir).sort()) {
    let folder = join(dir, name);
    let entry = join(folder, SKILL_FILE);
    if (
      skip.has(name) ||
      !statSync(folder).isDirectory() ||
      !existsSync(entry)
    ) {
      continue;
    }
    let text = readFileSync(entry, 'utf8');
    let frontMatter = readFrontMatter(text);
    if (frontMatter.surface === 'app') {
      appOnly.add(name);
      continue;
    }
    skills.push({ name, description: frontMatter.description ?? '' });
    for (let path of servedFiles(folder)) {
      files.set(
        posix.join(name, path),
        readFileSync(join(folder, path), 'utf8'),
      );
    }
  }
  return skills;
}

// The served files under `folder`, by their paths from it, `/`-separated.
function servedFiles(folder: string, prefix = ''): string[] {
  let found: string[] = [];
  for (let name of readdirSync(join(folder, prefix)).sort()) {
    if (name.startsWith('.')) {
      continue;
    }
    let path = prefix ? `${prefix}/${name}` : name;
    if (statSync(join(folder, path)).isDirectory()) {
      found.push(...servedFiles(folder, path));
    } else if (SERVED_EXTENSIONS.has(extname(name))) {
      found.push(path);
    }
  }
  return found;
}

// A file's front matter: what lies between its opening `---` line and the
// next.
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

export interface FrontMatter {
  name?: string;
  description?: string;
  // `boxel.surface`: `app` for a skill only the Boxel app's assistant reads.
  surface?: string;
}

// The front matter keys `boxel_docs` reads. It is read line by line rather
// than as YAML: Claude Code reads a skill's front matter leniently, and the
// skills rely on it (a plain `description` holding `: ` is not valid YAML).
// It reads a top-level `name` and `description`, plain, quoted or as a `>` or
// `|` block, and `surface` under the top-level `boxel` map.
export function readFrontMatter(text: string): FrontMatter {
  let match = FRONT_MATTER.exec(text);
  if (!match) {
    return {};
  }
  let lines = match[1].split(/\r?\n/);
  let found: FrontMatter = {};
  for (let i = 0; i < lines.length; i++) {
    let top = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[i]);
    if (!top) {
      continue;
    }
    let [, key, rest] = top;
    let block: string[] = [];
    while (i + 1 < lines.length && /^(\s|$)/.test(lines[i + 1])) {
      block.push(lines[++i]);
    }
    if (key === 'name' || key === 'description') {
      found[key] = scalar(rest, block);
    } else if (key === 'boxel') {
      let surface = childValue(block, 'surface');
      if (surface !== undefined) {
        found.surface = surface;
      }
    }
  }
  return found;
}

// A scalar's value from the rest of its key's line and the indented lines
// after it.
function scalar(rest: string, block: string[]): string {
  let indicator = /^([>|])([+-]?)\s*$/.exec(rest.trim());
  let body = block.map((line) => line.trim());
  if (indicator) {
    let [, style] = indicator;
    if (style === '|') {
      return trimEnd(stripCommonIndent(block).join('\n'));
    }
    return trimEnd(fold(body));
  }
  let value = [rest.trim(), ...body].filter((line) => line !== '').join(' ');
  return unquote(value);
}

// The value of a direct child key of a map from its indented lines.
function childValue(block: string[], key: string): string | undefined {
  let indent = /^(\s+)\S/.exec(block.find((line) => line.trim() !== '') ?? '');
  if (!indent) {
    return undefined;
  }
  let width = indent[1].length;
  for (let line of block) {
    let child = /^(\s*)([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line);
    if (child && child[1].length === width && child[2] === key) {
      return unquote(child[3].trim());
    }
  }
  return undefined;
}

// A `>` block: lines joined with a space, a blank line kept as a line break.
function fold(lines: string[]): string {
  let paragraphs: string[][] = [[]];
  for (let line of lines) {
    if (line === '') {
      paragraphs.push([]);
    } else {
      paragraphs[paragraphs.length - 1].push(line);
    }
  }
  return paragraphs
    .map((paragraph) => paragraph.join(' '))
    .filter((paragraph) => paragraph !== '')
    .join('\n');
}

function stripCommonIndent(lines: string[]): string[] {
  let widths = lines
    .filter((line) => line.trim() !== '')
    .map((line) => /^\s*/.exec(line)![0].length);
  let width = widths.length ? Math.min(...widths) : 0;
  return lines.map((line) => line.slice(width));
}

function trimEnd(text: string): string {
  return text.replace(/\s+$/, '');
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

// The path of the file a topic names, or undefined for one that names none:
// a skill's name gives its `SKILL.md`, a listed top file's topic its file,
// and anything else is read as a path from the top of the release, with `.`
// and `..` resolved, so a link a skill makes relative to itself
// (`catalog-reuse/../boxel/SKILL.md`) works too. A `..` left at the start
// climbs above the top of the release, which only a link copied from inside
// a skill's folder does, so it is dropped: another skill's link
// `../boxel/SKILL.md` reads `boxel/SKILL.md`. A link that stays within its
// own skill, such as `../SKILL.md` from `references/`, then names a top-level
// path, which is refused unless a skill or top file happens to sit there.
// A folder's path gives its `README.md`, or its `SKILL.md`. A link's
// `#section` is dropped, so the topic reads the whole file it is in.
export function topicPath(docs: Docs, topic: string): string | undefined {
  let name = topic
    .trim()
    .replace(/#.*$/, '')
    .replace(/^\/+|\/+$/g, '');
  if (hasSkill(docs, name)) {
    return `${name}/${SKILL_FILE}`;
  }
  let listed = docs.listedFiles.find((file) => file.topic === name);
  if (listed) {
    return listed.path;
  }
  let path = posix.normalize(name).replace(/^(\.\.(\/|$))+/, '');
  if (path === '' || path === '.' || path.startsWith('/')) {
    return undefined;
  }
  // A link to a folder reads the file that introduces it.
  return [path, `${path}/README.md`, `${path}/${SKILL_FILE}`].find((file) =>
    docs.files.has(file),
  );
}

// The app-only skill a topic names or lies in, such as `source-code-editing`
// for `source-code-editing/SKILL.md`, `boxel/../source-code-editing`, or a
// link as another skill writes it, `../source-code-editing/SKILL.md`; or
// undefined when it names none.
export function appOnlySkillOf(docs: Docs, topic: string): string | undefined {
  let path = posix.normalize(topic.trim().replace(/^\/+|\/+$/g, ''));
  let skill = path.split('/').find((part) => part !== '..' && part !== '.');
  return skill !== undefined && docs.appOnlySkills.has(skill)
    ? skill
    : undefined;
}

// A file's text cut into pages, each at most `budget` bytes once written as
// a JSON string. A page ends before a heading where it can, else before a
// line, else inside one.
export function pagesOf(text: string, budget: number): string[] {
  if (jsonBytes(text) <= budget) {
    return [text];
  }
  let pages: string[] = [];
  let page = '';
  let add = (piece: string) => {
    if (page !== '' && jsonBytes(page + piece) > budget) {
      pages.push(page);
      page = '';
    }
    page += piece;
  };
  for (let section of sectionsOf(text).map((s) => s.text)) {
    if (jsonBytes(section) <= budget) {
      add(section);
      continue;
    }
    for (let line of section.split(/(?<=\n)/)) {
      if (jsonBytes(line) <= budget) {
        add(line);
        continue;
      }
      for (let piece of piecesOf(line, budget)) {
        add(piece);
      }
    }
  }
  if (page !== '') {
    pages.push(page);
  }
  return pages;
}

// A line too long for a page, cut into pieces that each fit.
function piecesOf(line: string, budget: number): string[] {
  let pieces: string[] = [];
  let piece = '';
  for (let character of line) {
    if (jsonBytes(piece + character) > budget) {
      pieces.push(piece);
      piece = '';
    }
    piece += character;
  }
  if (piece !== '') {
    pieces.push(piece);
  }
  return pieces;
}

export function jsonBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8');
}

interface Section {
  // The heading it starts with, without its `#`s, or '' for the text before
  // a file's first heading.
  heading: string;
  // The whole section, its heading line included.
  text: string;
}

// A markdown file cut before each heading. A `#` line inside a fenced code
// block is not a heading.
function sectionsOf(text: string): Section[] {
  let sections: Section[] = [{ heading: '', text: '' }];
  let fence: string | undefined;
  for (let line of text.split(/(?<=\n)/)) {
    let fenceMark = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMark) {
      let mark = fenceMark[1][0];
      if (fence === undefined) {
        fence = mark;
      } else if (fence === mark) {
        fence = undefined;
      }
    }
    let heading = fence === undefined && /^#{1,6}\s+(.*)$/.exec(line.trimEnd());
    if (heading) {
      sections.push({ heading: heading[1].trim(), text: line });
    } else {
      sections[sections.length - 1].text += line;
    }
  }
  return sections.filter((section) => section.text !== '');
}

export interface DocsPassage {
  // The topic to read the whole file with: a skill's name for its
  // `SKILL.md`, a listed top file's topic, else the file's path.
  topic: string;
  // The heading of the section it comes from.
  heading: string;
  text: string;
}

// The most characters of a section a passage carries.
export const PASSAGE_CHARACTERS = 1500;

// The words of a query that are searched for: at most this many.
const MAX_QUERY_WORDS = 12;

// Words a question is full of that say nothing about what it asks: a query
// isn't matched on them.
const STOP_WORDS = new Set(
  (
    'a an and are as at be but by can do does for from how i if in into is ' +
    'it its me my of on one or should so that the their them then there ' +
    'these this to use using want was we what when where which who why will ' +
    'with would you your'
  ).split(' '),
);

// How much a word's count in a section counts, and how much a long section
// is discounted (BM25's `k1` and `b`).
const COUNT_SATURATION = 1.2;
const LENGTH_DISCOUNT = 0.75;

// A word in a section's heading counts as this many in its text.
const HEADING_WEIGHT = 3;

interface SearchIndex {
  sections: SearchSection[];
  // How many sections hold each word.
  sectionsWith: Map<string, number>;
  averageLength: number;
}

interface SearchSection extends Section {
  path: string;
  // How often each word is in the section, its heading counted
  // `HEADING_WEIGHT` times.
  counts: Map<string, number>;
  // How many words the section holds.
  length: number;
}

const indexByDocs = new WeakMap<Docs, SearchIndex>();

// The markdown sections that best match the query's words, best first. Each
// word is matched whole (a plural matching its singular), and counts by how
// rare it is in the docs, how often the section holds it and how short the
// section is (BM25), so a long section full of common words doesn't win.
// Only markdown files are searched, and not the top files left unlisted.
export function searchDocs(
  docs: Docs,
  query: string,
  limit: number,
): DocsPassage[] {
  let words = [...new Set(wordsOf(query))]
    .filter((word) => !STOP_WORDS.has(word))
    .slice(0, MAX_QUERY_WORDS);
  if (words.length === 0) {
    return [];
  }
  let { sections, sectionsWith, averageLength } = searchIndex(docs);
  let total = sections.length;
  let scored: { section: SearchSection; score: number }[] = [];
  for (let section of sections) {
    let score = 0;
    for (let word of words) {
      let count = section.counts.get(word);
      if (!count) {
        continue;
      }
      let holding = sectionsWith.get(word) ?? 0;
      let rarity = Math.log(1 + (total - holding + 0.5) / (holding + 0.5));
      let lengthFactor =
        1 -
        LENGTH_DISCOUNT +
        LENGTH_DISCOUNT * (section.length / averageLength);
      score +=
        (rarity * (count * (COUNT_SATURATION + 1))) /
        (count + COUNT_SATURATION * lengthFactor);
    }
    if (score > 0) {
      scored.push({ section, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ section }) => ({
    topic: topicOf(docs, section.path),
    heading: section.heading,
    text: excerpt(section, words),
  }));
}

// A text's words, lowercased, each plural made singular, so `cards` matches
// `card`.
function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_]*/gu) ?? []).map(
    singular,
  );
}

function singular(word: string): string {
  return word.length > 3 && word.endsWith('s') && !word.endsWith('ss')
    ? word.slice(0, -1)
    : word;
}

function searchIndex(docs: Docs): SearchIndex {
  let cached = indexByDocs.get(docs);
  if (cached) {
    return cached;
  }
  let sections: SearchSection[] = [];
  let sectionsWith = new Map<string, number>();
  let totalLength = 0;
  for (let [path, text] of docs.files) {
    if (!path.endsWith('.md') || UNLISTED_TOP_FILES.includes(path)) {
      continue;
    }
    for (let section of sectionsOf(withoutFrontMatter(text))) {
      let counts = new Map<string, number>();
      let textWords = wordsOf(section.text);
      for (let word of textWords) {
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
      for (let word of wordsOf(section.heading)) {
        counts.set(word, (counts.get(word) ?? 0) + HEADING_WEIGHT - 1);
      }
      for (let word of counts.keys()) {
        sectionsWith.set(word, (sectionsWith.get(word) ?? 0) + 1);
      }
      totalLength += textWords.length;
      sections.push({ ...section, path, counts, length: textWords.length });
    }
  }
  let index = {
    sections,
    sectionsWith,
    averageLength: sections.length ? totalLength / sections.length : 1,
  };
  indexByDocs.set(docs, index);
  return index;
}

function withoutFrontMatter(text: string): string {
  return text.replace(FRONT_MATTER, '');
}

// The topic index: each skill, the server's own first, then each listed top
// file, with what it is for.
export function docsTopics(
  docs: Docs,
): { topic: string; description: string }[] {
  return [
    ...docs.skills.map(({ name, description }) => ({
      topic: name,
      description,
    })),
    ...docs.listedFiles.map(({ topic, description }) => ({
      topic,
      description,
    })),
  ];
}

function hasSkill(docs: Docs, name: string): boolean {
  return docs.skills.some((skill) => skill.name === name);
}

// The topic that reads the file at `path`.
export function topicOf(docs: Docs, path: string): string {
  let skill = /^([^/]+)\/SKILL\.md$/.exec(path)?.[1];
  if (skill && hasSkill(docs, skill)) {
    return skill;
  }
  return docs.listedFiles.find((file) => file.path === path)?.topic ?? path;
}

// A section's text, cut to `PASSAGE_CHARACTERS` around the first place it
// holds one of the words: from its start when that is near the top, else
// from the line a little before it.
function excerpt(section: SearchSection, words: string[]): string {
  let { text } = section;
  if (text.length <= PASSAGE_CHARACTERS) {
    return text.trimEnd();
  }
  let first = firstWordAt(text, new Set(words));
  let start = 0;
  if (first > PASSAGE_CHARACTERS / 2) {
    let lineStart = text.lastIndexOf('\n', first - PASSAGE_CHARACTERS / 4);
    start = lineStart === -1 ? 0 : lineStart + 1;
  }
  let cut = text.slice(start, start + PASSAGE_CHARACTERS).trimEnd();
  return `${start > 0 ? '…' : ''}${cut}…`;
}

// Where in `text` the first of `words` is, or 0 when none is.
function firstWordAt(text: string, words: Set<string>): number {
  for (let match of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_]*/gu)) {
    if (words.has(singular(match[0].toLowerCase()))) {
      return match.index;
    }
  }
  return 0;
}

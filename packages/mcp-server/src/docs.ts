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

// A file at the top of the release that the index lists as a topic, by its
// name without `.md`.
const LISTED_TOP_FILES = ['glossary.md'];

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
  // The top files the index lists, by topic (`glossary`) and path.
  listedFiles: readonly { topic: string; path: string }[];
}

// The docs with nothing in them: what a handler built without any serves.
export const NO_DOCS: Docs = {
  source: undefined,
  skills: [],
  files: new Map(),
  listedFiles: [],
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
  let own = readSkills(ownSkillsDir, files, new Set());
  let ownNames = new Set(own.map((skill) => skill.name));
  skills.push(...own.sort(byName));
  let listedFiles: { topic: string; path: string }[] = [];
  let source: string | undefined;
  if (boxelSkills && existsSync(boxelSkills.dir)) {
    source = boxelSkills.source;
    skills.push(...readSkills(boxelSkills.dir, files, ownNames).sort(byName));
    for (let name of [...LISTED_TOP_FILES, ...UNLISTED_TOP_FILES]) {
      let path = join(boxelSkills.dir, name);
      if (existsSync(path)) {
        files.set(name, readFileSync(path, 'utf8'));
        if (LISTED_TOP_FILES.includes(name)) {
          listedFiles.push({ topic: name.replace(/\.md$/, ''), path: name });
        }
      }
    }
  }
  return { source, skills, files, listedFiles };
}

function byName(a: DocsSkill, b: DocsSkill): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// The skills in `dir`, one per folder holding a `SKILL.md`, with each served
// file of theirs added to `files`. A skill marked for the app only, and one
// named in `skip`, is left out with all its files.
function readSkills(
  dir: string,
  files: Map<string, string>,
  skip: ReadonlySet<string>,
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
  let match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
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
// (`catalog-reuse/../boxel/SKILL.md`) works too.
export function topicPath(docs: Docs, topic: string): string | undefined {
  let name = topic.trim().replace(/^\/+|\/+$/g, '');
  if (docs.skills.some((skill) => skill.name === name)) {
    return `${name}/${SKILL_FILE}`;
  }
  let listed = docs.listedFiles.find((file) => file.topic === name);
  if (listed) {
    return listed.path;
  }
  let path = posix.normalize(name);
  if (path.startsWith('..') || path.startsWith('/')) {
    return undefined;
  }
  return docs.files.has(path) ? path : undefined;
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

const sectionsByDocs = new WeakMap<Docs, SearchSection[]>();

interface SearchSection extends Section {
  path: string;
  lowerHeading: string;
  lowerText: string;
}

// The markdown sections that hold the most of the query's words, best first:
// a section holding more of the words ranks first, then one holding them
// more often, a word in its heading counting more. Only markdown files are
// searched, and not the top files left unlisted.
export function searchDocs(
  docs: Docs,
  query: string,
  limit: number,
): DocsPassage[] {
  let words = queryWords(query);
  if (words.length === 0) {
    return [];
  }
  let scored: { section: SearchSection; score: number }[] = [];
  for (let section of searchSections(docs)) {
    let matched = 0;
    let hits = 0;
    for (let word of words) {
      let inHeading = occurrences(section.lowerHeading, word);
      let inText = occurrences(section.lowerText, word);
      if (inText > 0) {
        matched++;
        hits += Math.min(inText, 20) + inHeading * 5;
      }
    }
    if (matched > 0) {
      scored.push({ section, score: matched * 10_000 + hits });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ section }) => ({
    topic: topicOf(docs, section.path),
    heading: section.heading,
    text: excerpt(section, words),
  }));
}

function queryWords(query: string): string[] {
  let words = query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu) ?? [];
  return [...new Set(words.map((word) => word.replace(/[.-]+$/, '')))]
    .filter((word) => word.length >= 2)
    .slice(0, MAX_QUERY_WORDS);
}

function occurrences(text: string, word: string): number {
  let count = 0;
  for (
    let at = text.indexOf(word);
    at !== -1;
    at = text.indexOf(word, at + word.length)
  ) {
    count++;
  }
  return count;
}

function searchSections(docs: Docs): SearchSection[] {
  let cached = sectionsByDocs.get(docs);
  if (cached) {
    return cached;
  }
  let sections: SearchSection[] = [];
  for (let [path, text] of docs.files) {
    if (!path.endsWith('.md') || UNLISTED_TOP_FILES.includes(path)) {
      continue;
    }
    for (let section of sectionsOf(withoutFrontMatter(text))) {
      sections.push({
        ...section,
        path,
        lowerHeading: section.heading.toLowerCase(),
        lowerText: section.text.toLowerCase(),
      });
    }
  }
  sectionsByDocs.set(docs, sections);
  return sections;
}

function withoutFrontMatter(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
}

// The topic that reads the file at `path`.
export function topicOf(docs: Docs, path: string): string {
  let skill = /^([^/]+)\/SKILL\.md$/.exec(path)?.[1];
  if (skill && docs.skills.some((s) => s.name === skill)) {
    return skill;
  }
  return docs.listedFiles.find((file) => file.path === path)?.topic ?? path;
}

// A section's text, cut to `PASSAGE_CHARACTERS` around the first line that
// holds one of the words: from its heading when that line is near the top,
// else from a little before the line.
function excerpt(section: SearchSection, words: string[]): string {
  let { text, lowerText } = section;
  if (text.length <= PASSAGE_CHARACTERS) {
    return text.trimEnd();
  }
  let first = Math.min(
    ...words.map((word) => lowerText.indexOf(word)).filter((at) => at !== -1),
  );
  let start = 0;
  if (first > PASSAGE_CHARACTERS / 2) {
    let lineStart = text.lastIndexOf('\n', first - PASSAGE_CHARACTERS / 4);
    start = lineStart === -1 ? 0 : lineStart + 1;
  }
  let cut = text.slice(start, start + PASSAGE_CHARACTERS).trimEnd();
  return `${start > 0 ? '…' : ''}${cut}…`;
}

// Skill routing: for each prompt of an evaluation, whether the assistant
// opened a skill file that covers it. The card names the acceptable files per
// prompt (`expectedReads`); the room says which files were read after each
// prompt (`RoomAnalysis.readsByPrompt`). Pure: the spec calls it, and
// routing.test.ts covers it.

import { RealmPaths } from '@cardstack/runtime-common/paths';
import { SKILLS_REALM_PREFIX } from '@cardstack/runtime-common/realm-prefixes';
import { ri, rri } from '@cardstack/runtime-common/realm-identifiers';

// One prompt's expectation: skills-realm paths, any one of which covers the
// question. A path ending in `/` stands for every file under it. An empty list
// means the answer needs no read: it is in the room's context or the
// always-loaded index.
export type ExpectedReads = string[];

export type RoutingOutcome =
  // Read after this prompt.
  | 'opened'
  // Read after an earlier prompt, so already in context.
  | 'already-read'
  // Expected, and never read.
  | 'missed'
  // No read needed, and none made.
  | 'not-needed'
  // No read needed, but the model read anyway.
  | 'read-anyway'
  // None of the expected paths can be checked: each is missing from the
  // skills the stack serves, or belongs to a feature the run turned off.
  | 'unchecked';

export interface PromptRouting {
  prompt: string;
  expected: string[];
  // Skill files read after this prompt, as paths in the skills realm. Reads
  // outside the skills realm, such as workspace cards, aren't listed.
  opened: string[];
  // Expected paths the skills don't have.
  notFound: string[];
  // Expected paths left unchecked because the run turned their feature off.
  featureOff: string[];
  outcome: RoutingOutcome;
}

export interface RoutingResult {
  // Prompts whose expectation holds, out of the prompts that could be
  // checked.
  met: number;
  checked: number;
  prompts: PromptRouting[];
  // Set when the room's prompts don't line up with the evaluation's, so the
  // reads may be credited to the wrong question.
  mismatch?: string;
}

// A read's path inside the skills realm. A model names a skill file by the
// realm's prefix (`@cardstack/skills/api-keys/SKILL.md`) or by the URL
// the stack serves it at (`skillsRealmURL`); either way the path is
// `api-keys/SKILL.md`. A read in neither form, or by URL when the URL isn't
// known, is outside the skills realm and has no path.
export function skillsPath(
  read: string,
  skillsRealmURL: string | undefined,
): string | undefined {
  let id = rri(read);
  let realms = [new RealmPaths(ri(SKILLS_REALM_PREFIX))];
  if (skillsRealmURL) {
    realms.push(new RealmPaths(new URL(skillsRealmURL)));
  }
  for (let realm of realms) {
    if (realm.inRealm(id)) {
      return realm.local(id);
    }
  }
  return undefined;
}

// An expected path as the match reads it: no surrounding whitespace and no
// leading slash, so `/catalog-reuse/` and ` api-keys/SKILL.md` match like
// `catalog-reuse/` and `api-keys/SKILL.md`.
export function normalizeExpected(path: string): string {
  return path.trim().replace(/^\/+/, '');
}

const INDEX_PATH = 'index.md';

function covers(expected: string, path: string): boolean {
  return expected.endsWith('/') ? path.startsWith(expected) : path === expected;
}

// Whether an expected path belongs to `feature`, whose skill is the
// `<feature>/` folder of the skills realm.
export function underFeature(path: string, feature: string): boolean {
  return normalizeExpected(path).startsWith(`${feature}/`);
}

export interface RoutingOptions {
  // Where the stack serves the skills realm, for reads by URL. Without it,
  // only reads by prefix are recognized.
  skillsRealmURL?: string;
  // Whether the served skills have an expected path. Every path counts as
  // present when omitted.
  exists?: (path: string) => boolean;
  // Features the run turned off. The index doesn't point to their skills, so
  // their paths aren't expected.
  featuresOff?: string[];
}

export function scoreRouting(
  prompts: string[],
  expectedReads: ExpectedReads[],
  readsByPrompt: string[][],
  {
    skillsRealmURL,
    exists = () => true,
    featuresOff = [],
  }: RoutingOptions = {},
): RoutingResult {
  // Only skill files count. The index is in every room's context from the
  // start, so reading it again is not a read.
  let reads = readsByPrompt.map((list) =>
    list
      .map((read) => skillsPath(read, skillsRealmURL))
      .filter(
        (path): path is string => path !== undefined && path !== INDEX_PATH,
      ),
  );
  let rows = prompts.map((prompt, index): PromptRouting => {
    let expected = (expectedReads[index] ?? [])
      .map(normalizeExpected)
      .filter(Boolean);
    let opened = reads[index] ?? [];
    let earlier = reads.slice(0, index).flat();
    let featureOff = expected.filter((path) =>
      featuresOff.some((feature) => underFeature(path, feature)),
    );
    let notFound = expected.filter(
      (path) => !featureOff.includes(path) && !exists(path),
    );
    let checkable = expected.filter(
      (path) => !featureOff.includes(path) && !notFound.includes(path),
    );
    let outcome: RoutingOutcome;
    if (expected.length === 0) {
      outcome = opened.length ? 'read-anyway' : 'not-needed';
    } else if (checkable.length === 0) {
      outcome = 'unchecked';
    } else if (
      checkable.some((path) => opened.some((read) => covers(path, read)))
    ) {
      outcome = 'opened';
    } else if (
      checkable.some((path) => earlier.some((read) => covers(path, read)))
    ) {
      outcome = 'already-read';
    } else {
      outcome = 'missed';
    }
    return { prompt, expected, opened, notFound, featureOff, outcome };
  });
  let checkedRows = rows.filter((row) => row.outcome !== 'unchecked');
  let result: RoutingResult = {
    met: checkedRows.filter((row) => row.outcome !== 'missed').length,
    checked: checkedRows.length,
    prompts: rows,
  };
  if (readsByPrompt.length !== prompts.length) {
    result.mismatch = `the room has ${readsByPrompt.length} prompt(s) from the user, the evaluation ${prompts.length}`;
  }
  return result;
}

const OUTCOME_TEXT: Record<RoutingOutcome, string> = {
  opened: 'opened an expected skill',
  'already-read': 'an expected skill was already read',
  missed: 'missed: opened no expected skill',
  'not-needed': 'no read needed, none made',
  'read-anyway': 'no read needed, but read anyway',
  unchecked: 'unchecked: no expected skill can be checked',
};

export function routingSummary(result: RoutingResult): string {
  return `routing: ${result.met} of ${result.checked} questions opened an expected skill or needed none`;
}

export function routingLines(result: RoutingResult): string[] {
  return result.prompts.map((row) => {
    let question =
      row.prompt.length > 60 ? `${row.prompt.slice(0, 57)}...` : row.prompt;
    let parts = [`"${question}": ${OUTCOME_TEXT[row.outcome]}`];
    if (row.opened.length) {
      parts.push(`read ${row.opened.join(', ')}`);
    }
    if (row.notFound.length) {
      parts.push(`not in the skills: ${row.notFound.join(', ')}`);
    }
    if (row.featureOff.length) {
      parts.push(`feature off: ${row.featureOff.join(', ')}`);
    }
    return parts.join('; ');
  });
}

// Read before the first write: for each group of an evaluation's
// `readBeforeFirstWrite`, whether one of its files was in the model's context
// when it first wrote. A group is a list of skills-realm paths, any one of
// which meets it; every group must be met.
export type ReadBeforeWriteOutcome =
  // Read on a turn before the first write.
  | 'before'
  // Read, but only on the turn of the first write or later.
  | 'after'
  // Never read.
  | 'missed'
  // None of the group's paths can be checked (missing from the served
  // skills, or its feature is off).
  | 'unchecked';

export interface ReadBeforeWriteGroup {
  expected: string[];
  outcome: ReadBeforeWriteOutcome;
}

export interface ReadBeforeWriteResult {
  met: number;
  checked: number;
  // The first turn that asked for a write, applied or not.
  firstWriteRequestTurn: number | undefined;
  groups: ReadBeforeWriteGroup[];
}

export function scoreReadBeforeWrite(
  groups: ExpectedReads[],
  readsBeforeFirstWrite: string[],
  filesRead: string[],
  firstWriteRequestTurn: number | undefined,
  {
    skillsRealmURL,
    exists = () => true,
    featuresOff = [],
    enabledSkills = [],
  }: RoutingOptions & {
    // Skill files enabled on the room: in the model's context from its
    // first turn, so they count as read before any write.
    enabledSkills?: string[];
  } = {},
): ReadBeforeWriteResult {
  let toPaths = (reads: string[]) =>
    reads
      .map((read) => skillsPath(read, skillsRealmURL))
      .filter((path): path is string => path !== undefined);
  let enabled = toPaths(enabledSkills);
  let before = [...enabled, ...toPaths(readsBeforeFirstWrite)];
  let all = [...before, ...toPaths(filesRead)];
  let rows = groups.map((group): ReadBeforeWriteGroup => {
    let expected = group.map(normalizeExpected).filter(Boolean);
    let checkable = expected.filter(
      (path) =>
        exists(path) &&
        !featuresOff.some((feature) => underFeature(path, feature)),
    );
    let outcome: ReadBeforeWriteOutcome;
    if (checkable.length === 0) {
      outcome = 'unchecked';
    } else if (checkable.some((path) => before.some((r) => covers(path, r)))) {
      outcome = 'before';
    } else if (checkable.some((path) => all.some((r) => covers(path, r)))) {
      outcome = 'after';
    } else {
      outcome = 'missed';
    }
    return { expected, outcome };
  });
  let checked = rows.filter((row) => row.outcome !== 'unchecked');
  return {
    met: checked.filter((row) => row.outcome === 'before').length,
    checked: checked.length,
    firstWriteRequestTurn,
    groups: rows,
  };
}

// The verdict once the read-before-write check is applied. A run that would
// pass but wrote before a group was met fails. The check can't overturn a
// pass when the skills realm's URL is unknown, since reads made by URL can't
// be matched then, nor when the run wrote nothing or no group was checkable.
// Any other verdict stands.
export function readBeforeWriteVerdict<V extends string>(
  verdict: V | 'pass',
  result: ReadBeforeWriteResult,
  skillsRealmURL: string | undefined,
): V | 'pass' | 'model-failure' {
  if (
    verdict !== 'pass' ||
    skillsRealmURL === undefined ||
    result.firstWriteRequestTurn === undefined ||
    result.met >= result.checked
  ) {
    return verdict;
  }
  return 'model-failure';
}

const READ_BEFORE_WRITE_TEXT: Record<ReadBeforeWriteOutcome, string> = {
  before: 'read before the first write',
  after: 'read only on or after the first write',
  missed: 'never read',
  unchecked: 'unchecked: not in the served skills, or its feature is off',
};

export function readBeforeWriteLines(result: ReadBeforeWriteResult): string[] {
  let summary =
    result.firstWriteRequestTurn === undefined
      ? 'read before first write: n/a (no write)'
      : `read before first write: ${result.met} of ${result.checked} groups (first write on turn ${result.firstWriteRequestTurn})`;
  return [
    summary,
    ...result.groups.map(
      (group) =>
        `  ${group.expected.join(' or ')}: ${READ_BEFORE_WRITE_TEXT[group.outcome]}`,
    ),
  ];
}

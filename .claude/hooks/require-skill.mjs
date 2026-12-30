#!/usr/bin/env node
// PreToolUse hook: refuses a tool call that needs a skill until the session
// has loaded that skill. Some procedures go wrong in ways no check catches
// in time — a catalog pin that only exists in a local checkout, a generated
// copy edited in place — so the skill that describes them is required
// reading, not a suggestion.
//
// Each rule names a skill and says which tool calls need it. A call that
// matches a rule is allowed once the transcript of the session or subagent
// making it shows the skill was loaded (through the Skill tool or its slash
// command), and refused with the skill's name otherwise. The UI-lens rules
// also accept a Read of a file of the skill, for a copy the Skill tool can't
// load, and for a skill the session can't load at all, a review body that
// says it wasn't reviewed; they read the transcript (the skill listing, the
// loads) to decide whether they match, so a review of a UI change reads it
// even when the rule ends up not matching. A call no other rule matches
// never reads a transcript. Rules err toward matching: a needless refusal
// costs one skill load, and a miss is the mistake the rule exists for.
//
// The hook fails open: input it can't parse, or a transcript it can't find or
// read, allows the call rather than wedging the session.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  GH_REPO_FLAG,
  fileText,
  UI_FILE,
  TEST_FILE,
  reviewTarget,
  NODE_PULL_REQUEST,
  gh,
  publishedBody,
} from '../../scripts/ui-lens-gate/commands.mjs';

const MANIFEST = /(^|\/)packages\/catalog\/test-subset\.json$/;
// Any shell command that names the manifest, the sync that writes from it, or
// the variable that swaps what the sync reads. However the command touches
// them (an interpreter one-liner, a continued line, a redirect), it is pin
// work.
const PIN_IN_COMMAND =
  /test-subset\.json|catalog:test-subset|sync-test-subset|CATALOG_TEST_SUBSET_SOURCE/;

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// A host test file, and a call that builds a test realm in it. The helpers'
// own definitions aren't calls.
const HOST_TEST = /(^|\/)packages\/host\/tests\//;
const BUILDS_TEST_REALM =
  /(?<!function\s+)\b(?:setupAcceptanceTestRealm|setupIntegrationTestRealm)\s*\(/;

// The text an edit leaves in a file, as far as the hook can tell without
// applying it: the file as it is, and the text the edit writes.
function editedText({ file_path, content, new_string, edits }) {
  let texts = [fileText(file_path), content, new_string];
  if (Array.isArray(edits)) {
    texts.push(...edits.map((edit) => edit?.new_string));
  }
  return texts.filter((text) => typeof text === 'string').join('\n');
}

// A pull request created or edited from the shell or the GitHub MCP tools.
// Its description pairs it with a pull request in the other repository when it
// has a `Merges before:` or `Merges after:` line, inline or in a --body-file;
// and any boxel-catalog pull request may need a pair, so creating or editing
// one counts too. gh takes its repository flag before or after `pr`, and
// `new` is an alias of `create`.
const GH_PR = new RegExp(
  String.raw`\bgh${GH_REPO_FLAG}\s+pr${GH_REPO_FLAG}\s+(?:create|new|edit)\b`,
);
// The same, through the GitHub MCP server's pull request tools.
const MCP_PR_TOOLS = new Set([
  'mcp__github__create_pull_request',
  'mcp__github__update_pull_request',
]);
const PAIRING_KEY = /merges\s+(before|after)\s*:/i;
const BODY_FILE = /(?:--body-file[=\s]+|-F\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/;
// The command names the catalog repository: a repository flag in any form, a
// GH_REPO, or a cd into a checkout of it.
const NAMES_CATALOG = /\bboxel-catalog\b/;

function bodyFileText(command, cwd) {
  let match = BODY_FILE.exec(command);
  return fileText(match?.[1] ?? match?.[2] ?? match?.[3], cwd);
}

function inCatalogCheckout(cwd) {
  if (!cwd) {
    return false;
  }
  try {
    let remote = execFileSync(
      'git',
      ['-C', cwd, 'remote', 'get-url', 'origin'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    return /cardstack\/boxel-catalog(\.git)?\s*$/.test(remote);
  } catch {
    return false;
  }
}

// The UI files the reviewed pull request changes. Every UI-lens rule asks,
// so the diff is read once. A pull request or diff that can't be read allows
// the review rather than refusing every one.
let uiFiles;
function changedUIFiles(input) {
  if (uiFiles) {
    return uiFiles;
  }
  uiFiles = [];
  let target = reviewTarget(input);
  if (!target) {
    return uiFiles;
  }
  try {
    if (target.nodeId) {
      let [repo, number] = gh(
        [
          'api',
          'graphql',
          '-f',
          `query=${NODE_PULL_REQUEST}`,
          '-f',
          `id=${target.nodeId}`,
          '--jq',
          '.data.node | (.pullRequest // .) | "\\(.repository.nameWithOwner) \\(.number)"',
        ],
        target.cwd,
      )
        .trim()
        .split(' ');
      target = { ...target, repo, selector: number };
    }
    let args = ['pr', 'diff', '--name-only'];
    if (target.selector) {
      args.push(target.selector);
    }
    if (target.repo) {
      args.push('--repo', target.repo);
    }
    let names;
    try {
      names = gh(args, target.cwd);
    } catch {
      // gh pr diff refuses a diff too large to render; the files endpoint
      // still lists up to 3000.
      let url = gh(
        ['pr', 'view', ...args.slice(3), '--json', 'url', '--jq', '.url'],
        target.cwd,
      );
      let [, repo, number] =
        /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url) ?? [];
      names = gh(
        [
          'api',
          '--paginate',
          `repos/${repo}/pulls/${number}/files`,
          '--jq',
          '.[].filename',
        ],
        target.cwd,
      );
    }
    uiFiles = names
      .split('\n')
      .map((file) => file.trim())
      .filter((file) => UI_FILE.test(file) && !TEST_FILE.test(file));
  } catch {
    uiFiles = [];
  }
  return uiFiles;
}

// The skills in this session's skill listing, which the transcript records.
// undefined when it can't say: no listing was found.
let listed;
function canLoad(input, skill) {
  if (!listed) {
    listed = new Set();
    // A subagent's listing may be only in the main session's transcript,
    // which a fork's already includes.
    let texts = [sessionTranscript(input) ?? ''];
    if (input.agent_id && input.agent_type !== 'fork') {
      try {
        texts.push(readFileSync(input.transcript_path, 'utf8'));
      } catch {
        // The subagent's own transcript still counts.
      }
    }
    for (let line of texts.join('\n').split('\n')) {
      if (!line.includes('"skill_listing"')) {
        continue;
      }
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      let content = entry?.attachment?.content;
      if (
        entry?.attachment?.type !== 'skill_listing' ||
        typeof content !== 'string'
      ) {
        continue;
      }
      for (let [, name] of content.matchAll(/^- (\S+?):?(?:\s|$)/gm)) {
        listed.add(name);
      }
    }
  }
  return listed.size ? listed.has(skill) : undefined;
}

// The review's body, read once: every UI-lens rule asks, and a pending
// review's body comes from GitHub.
let body;
function reviewBody(input) {
  body ??= { text: publishedBody(input) };
  return body.text;
}

// A sentence of the body that names the skill and says it didn't run.
const NOT_REVIEWED = /\bnot\b|n't\b|\bskipped\b/i;
function namesAsNotReviewed(text, skill) {
  return text
    .split(/(?<=[.!?])\s+|\n/)
    .some(
      (sentence) => sentence.includes(skill) && NOT_REVIEWED.test(sentence),
    );
}

// The plugin a lens skill comes from, for the install hint.
const LENS_PLUGINS = {
  'boxel-skills': 'boxel-skills@cardstack-boxel',
  interfaces: 'interfaces@interfaces',
};

// `load` is the name the Skill tool loads the skill by. A `.gts`-only rule
// applies when the change has a `.gts` file.
function uiLensRule(load, { gtsOnly = false } = {}) {
  let skill = load.split(':').pop();
  return {
    skill,
    load,
    why: 'A review of a UI change runs the UI lens in .claude/skills/pr-review/references/ui-lens.md, which loads these skills and runs them in full.',
    matches(input) {
      let files = changedUIFiles(input);
      if (!files.length) {
        return false;
      }
      if (gtsOnly && !files.some((file) => file.endsWith('.gts'))) {
        return false;
      }
      let available = canLoad(input, load);
      if (available) {
        return 'posting a review of a UI change';
      }
      // A skill this session can't load can't be required. Reading another
      // copy of it (boxel-ui-guidelines from the fetch:skills cache) stands
      // in for it; otherwise the review's body says it wasn't reviewed,
      // naming better-interface for the whole interfaces plugin when that is
      // what's missing.
      let transcript = sessionTranscript(input);
      if (
        transcript === undefined ||
        loaded(transcript, skill) ||
        readSkillFile(transcript, skill)
      ) {
        return false;
      }
      let [prefix] = load.split(':');
      let named =
        prefix === 'interfaces' &&
        !canLoad(input, 'interfaces:better-interface')
          ? 'better-interface'
          : skill;
      // Only the call that publishes has to carry the statement.
      let text = reviewBody(input);
      if (text === undefined || namesAsNotReviewed(text, named)) {
        return false;
      }
      let plugin = LENS_PLUGINS[prefix];
      if (available === undefined) {
        // No skill listing was found, so whether the session can load the
        // skill is unknown: either answer satisfies the rule.
        return {
          refusal: `Posting a review of a UI change needs the \`${skill}\` skill. Load it with the Skill tool (skill: "${load}") and run it, or, if this session can't load it, say in the review's opening sentence that \`${named}\` wasn't reviewed, then retry.`,
        };
      }
      return {
        refusal:
          `This session can't load \`${named}\`` +
          (plugin
            ? `: the \`${plugin}\` plugin isn't installed here, or wasn't when this session started. Ask the user to run \`claude plugin install ${plugin} --scope local\` and /reload-plugins, then load the skill and run the lens. Only when it can't be installed here, say in the review's opening sentence that \`${named}\` wasn't reviewed, then retry.`
            : `, so the review's opening sentence has to say \`${named}\` wasn't reviewed, and this one doesn't. Say so, then retry.`),
      };
    },
  };
}

const rules = [
  {
    skill: 'catalog-test-subset',
    why: 'It says how to move the catalog test subset pin for local tests, for a commit you can push, and for merge.',
    matches({ tool_name, tool_input }) {
      if (EDIT_TOOLS.has(tool_name)) {
        let path = tool_input?.file_path ?? tool_input?.notebook_path ?? '';
        return (
          MANIFEST.test(path) && 'editing packages/catalog/test-subset.json'
        );
      }
      if (tool_name === 'Bash') {
        return (
          PIN_IN_COMMAND.test(tool_input?.command ?? '') &&
          'a shell command on the catalog test subset pin'
        );
      }
      return false;
    },
  },
  {
    skill: 'catalog-pairing',
    why: 'It says when a boxel and a boxel-catalog pull request must be paired, how to declare the pair in both descriptions, and which merges first.',
    matches({ tool_name, tool_input, cwd }) {
      if (MCP_PR_TOOLS.has(tool_name)) {
        if (PAIRING_KEY.test(tool_input?.body ?? '')) {
          return 'a pull request description with a pairing line';
        }
        return (
          /^boxel-catalog$/i.test(tool_input?.repo ?? '') &&
          'opening or editing a boxel-catalog pull request'
        );
      }
      if (tool_name !== 'Bash') {
        return false;
      }
      let command = tool_input?.command ?? '';
      if (!GH_PR.test(command)) {
        return false;
      }
      if (
        PAIRING_KEY.test(command) ||
        PAIRING_KEY.test(bodyFileText(command, cwd))
      ) {
        return 'a pull request description with a pairing line';
      }
      if (NAMES_CATALOG.test(command) || inCatalogCheckout(cwd)) {
        return 'opening or editing a boxel-catalog pull request';
      }
      return false;
    },
  },
  {
    skill: 'host-test-setup',
    why: 'It says how a host test module indexes its realm once with withCachedRealmSetup, what stays per test, and where a fixture that only some tests use goes.',
    matches({ tool_name, tool_input }) {
      if (!EDIT_TOOLS.has(tool_name) || tool_name === 'NotebookEdit') {
        return false;
      }
      let path = tool_input?.file_path ?? '';
      return (
        HOST_TEST.test(path) &&
        BUILDS_TEST_REALM.test(editedText(tool_input ?? {})) &&
        'editing a host test module that builds a test realm'
      );
    },
  },
  uiLensRule('gts-component-conventions', { gtsOnly: true }),
  uiLensRule('boxel-skills:boxel-ui-guidelines'),
  // better-interface, then each of its domains in its order.
  ...[
    'better-interface',
    'better-accessibility',
    'better-layout',
    'better-writing',
    'better-typography',
    'better-colors',
    'better-ui',
  ].map((skill) => uiLensRule(`interfaces:${skill}`)),
];

// A loaded skill is a user message whose text block opens with "Base
// directory for this skill: <dir>", whether the Skill tool or the slash
// command loaded it, and <dir> ends in the skill's name (a worktree-scoped
// copy ends the same way). Tool output that happens to print the phrase isn't
// a text block, so it doesn't count.
function loaded(transcript, skill) {
  for (let line of transcript.split('\n')) {
    if (!line.includes('Base directory for this skill: ')) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== 'user') {
      continue;
    }
    let content = entry.message?.content;
    let blocks =
      typeof content === 'string'
        ? [{ type: 'text', text: content }]
        : Array.isArray(content)
          ? content
          : [];
    for (let block of blocks) {
      if (block?.type !== 'text' || typeof block.text !== 'string') {
        continue;
      }
      let first = block.text.split('\n', 1)[0];
      if (
        first.startsWith('Base directory for this skill: ') &&
        first.endsWith(`/${skill}`)
      ) {
        return true;
      }
    }
  }
  return false;
}

// Whether the session read a file of the skill with the Read tool, as it
// does for a copy the Skill tool can't load: its SKILL.md, or one of its
// references, which is where boxel-ui-guidelines keeps the procedure itself.
function readSkillFile(transcript, skill) {
  for (let line of transcript.split('\n')) {
    if (!line.includes(`/${skill}/`)) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    let content = entry?.message?.content;
    if (
      entry?.type === 'assistant' &&
      Array.isArray(content) &&
      content.some(
        (block) =>
          block?.type === 'tool_use' &&
          block.name === 'Read' &&
          String(block.input?.file_path ?? '').includes(`/${skill}/`),
      )
    ) {
      return true;
    }
  }
  return false;
}

// Every hook call gets the main session's transcript_path, including calls a
// subagent makes; those also carry agent_id, and the subagent's own messages,
// its skill loads among them, are written to
// <session dir>/<session id>/subagents/**/agent-<agent_id>.jsonl. A subagent
// has to load the skill itself, except a fork, which inherits the main
// session's context.
function readTranscript(input) {
  if (!input.agent_id) {
    return readFileSync(input.transcript_path, 'utf8');
  }
  let dir = join(
    dirname(input.transcript_path),
    input.session_id ?? basename(input.transcript_path, '.jsonl'),
    'subagents',
  );
  let own = readdirSync(dir, { recursive: true }).find(
    (file) => basename(String(file)) === `agent-${input.agent_id}.jsonl`,
  );
  if (!own) {
    return undefined;
  }
  let transcript = readFileSync(join(dir, String(own)), 'utf8');
  if (input.agent_type === 'fork') {
    transcript += '\n' + readFileSync(input.transcript_path, 'utf8');
  }
  return transcript;
}

// The transcript of the session or subagent making the call, read once;
// undefined when it can't be read.
let transcriptText = null;
function sessionTranscript(input) {
  if (transcriptText === null) {
    try {
      transcriptText = readTranscript(input);
    } catch {
      transcriptText = undefined;
    }
  }
  return transcriptText;
}

let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  process.exit(0);
}

let refusals = [];
let whys = new Set();
for (let rule of rules) {
  let action = rule.matches(input);
  if (!action) {
    continue;
  }
  if (action.refusal) {
    if (!refusals.includes(action.refusal)) {
      refusals.push(action.refusal);
      whys.add(rule.why);
    }
    continue;
  }
  let transcript = sessionTranscript(input);
  if (transcript === undefined) {
    process.exit(0);
  }
  if (!loaded(transcript, rule.skill)) {
    refusals.push(
      `${action} needs the \`${rule.skill}\` skill, which this session hasn't loaded. ` +
        `Load it with the Skill tool (skill: "${rule.load ?? rule.skill}"), follow it, then retry.`,
    );
    whys.add(rule.why);
  }
}

if (refusals.length) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: [...refusals, ...whys].join(' '),
      },
    }),
  );
}

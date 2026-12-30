#!/usr/bin/env node
// Guard: AGENTS.md links Codex's GitHub review to boxel-skills files by tag,
// because that review can't load the boxel-skills plugin. Every such link has
// to name the tag `.claude-plugin/marketplace.json` pins, or a pin bump leaves
// Codex reviewing against the old rules.
//
//   node scripts/check-boxel-skills-links.mts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { boxelSkillsPin } from '../packages/boxel-cli/scripts/boxel-skills.mts';

const pin = boxelSkillsPin();
const agents = readFileSync(
  join(import.meta.dirname, '..', 'AGENTS.md'),
  'utf8',
);
const links = [
  ...agents.matchAll(
    /https:\/\/(?:raw\.githubusercontent\.com\/cardstack\/boxel-skills\/(?:refs\/tags\/)?|github\.com\/cardstack\/boxel-skills\/(?:blob|tree)\/)([^/\s)]+)\/(\S*[^\s).,;`>])/g,
  ),
];
const tags = links.map(([, tag]) => tag);
// The files Code Review Rules tells Codex to read.
const REQUIRED = [
  'skills/boxel-ui-guidelines/references/ui-review-procedure.md',
  'skills/boxel-ui-guidelines/references/checklist.md',
  'skills/boxel-ui-guidelines/references/theme-token-contract.md',
  'skills/boxel-ui-guidelines/references/prevent-content-overflow.md',
];
const linkedPaths = new Set(links.map(([, , path]) => path));
const missing = REQUIRED.filter((path) => !linkedPaths.has(path));
if (missing.length > 0) {
  process.stderr.write(
    `check-boxel-skills-links: AGENTS.md's Code Review Rules should link boxel-skills' ${missing.join(', ')} at the pinned tag.\n`,
  );
  process.exit(1);
}

const stale = [...new Set(tags.filter((tag) => tag !== pin))];
if (stale.length > 0) {
  process.stderr.write(
    `check-boxel-skills-links: AGENTS.md links boxel-skills at ${stale.join(', ')}, ` +
      `but .claude-plugin/marketplace.json pins ${pin}. Update the links when you move the pin.\n`,
  );
  process.exit(1);
}

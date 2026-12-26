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
const tags = [
  ...agents.matchAll(
    /https:\/\/(?:raw\.githubusercontent\.com\/cardstack\/boxel-skills\/(?:refs\/tags\/)?|github\.com\/cardstack\/boxel-skills\/(?:blob|tree)\/)([^/\s)]+)\//g,
  ),
].map(([, tag]) => tag);

if (tags.length === 0) {
  process.stderr.write(
    'check-boxel-skills-links: AGENTS.md has no boxel-skills links. Code Review Rules should link the boxel-ui-guidelines files at the pinned tag.\n',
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

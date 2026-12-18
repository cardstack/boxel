// The documentation `/mcp`'s `boxel_docs` serves (`@cardstack/mcp-server`'s
// `docs.ts`): the connector's own skill, from the MCP package's
// `plugin/skills/`, and the Boxel skills from the boxel-skills release the
// marketplace pins, which the realm server's image clones when it is built
// (`realm-server.Dockerfile`) and a development checkout fetches with
// `pnpm --dir packages/boxel-cli fetch:skills`. Both are read the first time
// the `/mcp` routes are registered, and kept for the life of the process. A
// server without the release serves only the connector's own skill, and
// says so in the topic index.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '@cardstack/runtime-common';
import { loadDocs, type Docs } from '@cardstack/mcp-server/src/docs';
import { MCP_CHANNEL } from './mcp-telemetry.ts';
import {
  boxelSkillsDir,
  boxelSkillsPin,
  boxelSkillsPresent,
} from '../../boxel-cli/scripts/boxel-skills.mts';

const log = logger(MCP_CHANNEL);

const MCP_SERVER_PACKAGE = dirname(
  fileURLToPath(import.meta.resolve('@cardstack/mcp-server/package.json')),
);

let loaded: Docs | undefined;

export function loadMcpDocs(): Docs {
  loaded ??= readMcpDocs();
  return loaded;
}

function readMcpDocs(): Docs {
  // `BOXEL_SKILLS_REPO` points the script at another checkout, for working
  // on unreleased skills; the index then names that checkout, not the pin.
  let override = process.env.BOXEL_SKILLS_REPO;
  let source = override
    ? `boxel-skills checkout at ${override}`
    : `boxel-skills ${boxelSkillsPin()}`;
  if (!boxelSkillsPresent()) {
    log.warn(
      `boxel_docs serves only the connector's own skill: ${source} is not at ${boxelSkillsDir()}. Fetch it with \`pnpm --dir packages/boxel-cli fetch:skills\`.`,
    );
  }
  return loadDocs({
    ownSkillsDir: join(MCP_SERVER_PACKAGE, 'plugin', 'skills'),
    boxelSkills: { dir: boxelSkillsDir(), source },
  });
}

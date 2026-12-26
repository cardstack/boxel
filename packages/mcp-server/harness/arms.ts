// The plugins each arm loads: none, `boxel-skills` from the release the
// marketplace pins, or that and the `boxel-mcp` plugin beside the connector.
// An arm whose plugin isn't on disk for the client is skipped, with what to
// do about it.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArmName, ClientName } from './types.ts';

export interface ArmPlugin {
  // The plugin's name, as its manifest gives it.
  name: string;
  dir: string;
}

export type ArmPlugins = { plugins: ArmPlugin[] } | { skipped: string };

// Where each client reads a plugin's manifest.
const MANIFEST: Record<ClientName, string> = {
  claude: '.claude-plugin/plugin.json',
  codex: '.codex-plugin/plugin.json',
};

export function armPlugins(
  arm: ArmName,
  client: ClientName,
  { repoRoot, packageRoot }: { repoRoot: string; packageRoot: string },
): ArmPlugins {
  if (arm === 'bare') {
    return { plugins: [] };
  }
  let plugins: ArmPlugin[] = [];
  let ref = skillsRef(repoRoot);
  let skills = plugin(
    join(repoRoot, 'packages/boxel-cli/.boxel-skills-cache', ref),
    client,
  );
  if (!skills) {
    return {
      skipped: `boxel-skills ${ref} isn't fetched: run pnpm --dir packages/boxel-cli fetch:skills`,
    };
  }
  plugins.push(skills);
  if (arm === 'skills+mcp') {
    let mcp = plugin(join(packageRoot, 'plugin'), client);
    if (!mcp) {
      return {
        skipped: `plugin not found: packages/mcp-server/plugin has no ${MANIFEST[client]}`,
      };
    }
    plugins.push(mcp);
  }
  return { plugins };
}

// The boxel-skills release the marketplace pins.
export function skillsRef(repoRoot: string): string {
  let marketplace = JSON.parse(
    readFileSync(join(repoRoot, '.claude-plugin/marketplace.json'), 'utf8'),
  ) as { plugins: { name: string; source?: { ref?: string } }[] };
  let ref = marketplace.plugins.find((p) => p.name === 'boxel-skills')?.source
    ?.ref;
  if (!ref) {
    throw new Error('.claude-plugin/marketplace.json pins no boxel-skills ref');
  }
  return ref;
}

function plugin(dir: string, client: ClientName): ArmPlugin | undefined {
  let manifest = join(dir, MANIFEST[client]);
  if (!existsSync(manifest)) {
    return undefined;
  }
  let { name } = JSON.parse(readFileSync(manifest, 'utf8')) as { name: string };
  return { name, dir };
}

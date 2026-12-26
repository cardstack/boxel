// The MCP probe (`@cardstack/mcp-server`'s `tools/probe.ts` and
// `probe-page.ts`): two temporary tools and a page that record what an AI
// host's MCP Apps sandbox lets a Boxel widget do. The realm server serves
// them only where `BOXEL_MCP_PROBE` is exactly `true`; anywhere else `/mcp`
// serves what it serves without it.
//
// With the probe on, every tool also says who may call it
// (`_meta.ui.visibility`): `boxel_probe_record` only the page, every other
// tool only the model, so the probe can check that an AI host refuses a page
// that calls a tool meant for the model.

import type { McpResource, McpTool } from '@cardstack/mcp-server/src/types';
import {
  PROBE_RECORD_TOOL_NAME,
  probeTools,
} from '@cardstack/mcp-server/src/tools/probe';
import { probeResource } from '@cardstack/mcp-server/src/probe-page';
import { logProbeRecord, type RealmServerMcpCaller } from './mcp-telemetry.ts';

export const MCP_PROBE_VAR = 'BOXEL_MCP_PROBE';

// On only where the flag is exactly `true`.
export function readMcpProbeEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[MCP_PROBE_VAR] === 'true';
}

// Origins the page loads from that no setting names: the image server card
// images are on, and the font servers card styles name.
const IMAGE_SERVER_ORIGIN = 'https://boxel-images.boxel.ai';
const FONT_ORIGINS = [
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
];

// The tools and resources `/mcp` serves with the probe on: the given tools,
// each with its visibility, the probe's two tools, and the probe page, whose
// policy lets it reach the realm server and the app's assets.
export function withMcpProbe(
  tools: readonly McpTool[],
  { serverURL, assetsURL }: { serverURL: URL; assetsURL: URL },
): { tools: McpTool[]; resources: McpResource<RealmServerMcpCaller>[] } {
  let connectDomains = [...new Set([serverURL.origin, assetsURL.origin])];
  let csp = {
    connectDomains,
    resourceDomains: [...connectDomains, IMAGE_SERVER_ORIGIN, ...FONT_ORIGINS],
  };
  let probe = probeTools<RealmServerMcpCaller>({ record: logProbeRecord });
  return {
    tools: [...tools, ...(probe as McpTool[])].map(withVisibility),
    resources: [
      probeResource<RealmServerMcpCaller>({
        realmServerURL: serverURL.href,
        assetsURL: assetsURL.href,
        csp,
      }),
    ],
  };
}

function withVisibility(tool: McpTool): McpTool {
  let visibility =
    tool.definition.name === PROBE_RECORD_TOOL_NAME ? ['app'] : ['model'];
  let meta = tool.definition._meta ?? {};
  let ui = (meta.ui ?? {}) as Record<string, unknown>;
  return {
    ...tool,
    definition: {
      ...tool.definition,
      _meta: { ...meta, ui: { ...ui, visibility } },
    },
  };
}

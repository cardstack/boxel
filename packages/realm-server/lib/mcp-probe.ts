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

import { logger, type DBAdapter } from '@cardstack/runtime-common';
import type { McpResource, McpTool } from '@cardstack/mcp-server/src/types';
import {
  PROBE_RECORD_TOOL_NAME,
  probeTools,
} from '@cardstack/mcp-server/src/tools/probe';
import { probeResource } from '@cardstack/mcp-server/src/probe-page';
import { logProbeRecord, type RealmServerMcpCaller } from './mcp-telemetry.ts';
import { appName } from './oauth-provider/app-name.ts';
import { PRE_REGISTERED_CLIENTS } from './oauth-provider/pre-registered-clients.ts';

export const MCP_PROBE_VAR = 'BOXEL_MCP_PROBE';

const log = logger('realm:mcp-probe');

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
// policy lets it reach the realm server and the app's assets. Each probe
// record is logged with the app behind its connection, as the connections
// page names it, read from the grant through `dbAdapter`.
export function withMcpProbe(
  tools: readonly McpTool[],
  {
    serverURL,
    assetsURL,
    dbAdapter,
  }: { serverURL: URL; assetsURL: URL; dbAdapter: DBAdapter },
): { tools: McpTool[]; resources: McpResource<RealmServerMcpCaller>[] } {
  let connectDomains = [...new Set([serverURL.origin, assetsURL.origin])];
  let csp = {
    connectDomains,
    resourceDomains: [...connectDomains, IMAGE_SERVER_ORIGIN, ...FONT_ORIGINS],
  };
  let probe = probeTools<RealmServerMcpCaller>({
    realmServerURL: serverURL.href,
    record: (results, caller) =>
      void appBehind(dbAdapter, caller)
        .then((app) => logProbeRecord(results, caller, app))
        .catch((error) => log.warn('could not log a probe record', error)),
  });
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

// The app a connection is for: a metadata document client by its domain, a
// client that registered itself by its redirect URI's domain, which the
// grant holds. A grant that can't be read names an unknown app.
async function appBehind(
  dbAdapter: DBAdapter,
  { oauthCaller }: RealmServerMcpCaller,
): Promise<string> {
  let redirectUri: string | undefined;
  try {
    let [row] = (await dbAdapter.execute(
      `SELECT redirect_uri FROM oauth_provider_grants WHERE id = $1`,
      { bind: [oauthCaller.grantId] },
    )) as { redirect_uri: string | null }[];
    redirectUri = row?.redirect_uri ?? undefined;
  } catch {
    // Named as an unknown app below.
  }
  return appName({
    clientId: oauthCaller.clientId,
    redirectUri,
    preRegistered: PRE_REGISTERED_CLIENTS,
  }).shown;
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

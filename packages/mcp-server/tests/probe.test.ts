import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import {
  PROBE_API,
  PROBE_FIELDS,
  PROBE_RECORD_TOOL_NAME,
  PROBE_RESOURCE_URI,
  PROBE_SHOW_TOOL_NAME,
  probeResultsOf,
  probeTools,
  type ProbeResults,
} from '../src/tools/probe.ts';
import { probePage, probeResource } from '../src/probe-page.ts';
import type { McpCaller, McpCallReport, McpTool } from '../src/types.ts';

const CALLER: McpCaller = { scopes: ['boxel:read'] };

function tools() {
  let recorded: ProbeResults[] = [];
  let [show, record] = probeTools({
    realmServerURL: 'https://realms.example.test/',
    record: (results) => recorded.push(results),
    now: () => 1_000,
  }) as [McpTool, McpTool];
  return { show, record, recorded };
}

async function call(
  tool: McpTool,
  args: Record<string, unknown>,
): Promise<{ result: CallToolResult; report: McpCallReport }> {
  let report: McpCallReport = {};
  let result = await tool.call(args, CALLER, report, {} as never);
  return { result, report };
}

test('the probe record takes each field only with a value it allows', () => {
  assert.deepEqual(
    probeResultsOf({
      phase: 'results',
      evalCall: 'refused',
      cardModuleDeps: 35,
      handshakeMs: 0,
      originHash: '0123456789abcdef',
    }),
    {
      results: {
        phase: 'results',
        evalCall: 'refused',
        cardModuleDeps: 35,
        handshakeMs: 0,
        originHash: '0123456789abcdef',
      },
    },
  );
  // A page reopened two days after it was shown, or cached for two days,
  // still records its age.
  let twoDays = 2 * 24 * 60 * 60 * 1000;
  assert.deepEqual(
    probeResultsOf({ shownToFirstScriptMs: twoDays, pageAgeAtShowMs: twoDays }),
    {
      results: { shownToFirstScriptMs: twoDays, pageAgeAtShowMs: twoDays },
    },
  );
  for (let [args, field] of [
    [{ origin: 'https://example.test' }, 'origin'],
    [{ evalCall: 'maybe' }, 'evalCall'],
    [{ evalCall: 1 }, 'evalCall'],
    [{ cspUnsafeEval: 'works' }, 'cspUnsafeEval'],
    [{ handshakeMs: -1 }, 'handshakeMs'],
    [{ handshakeMs: 1.5 }, 'handshakeMs'],
    [{ handshakeMs: 365 * 24 * 60 * 60 * 1000 + 1 }, 'handshakeMs'],
    [{ handshakeMs: '12' }, 'handshakeMs'],
    [{ cardModuleDeps: 100_001 }, 'cardModuleDeps'],
    [{ originHash: '0123456789ABCDEF' }, 'originHash'],
    [{ originHash: '0123456789abcdef0' }, 'originHash'],
    [{ originHash: 'https://claude.ai' }, 'originHash'],
  ] as const) {
    let checked = probeResultsOf(args);
    assert.ok('invalid' in checked, JSON.stringify(args));
    assert.match(checked.invalid, new RegExp(field), JSON.stringify(args));
  }
});

test("the record tool's input schema allows exactly the probe's fields", () => {
  let { record } = tools();
  let schema = record.definition.inputSchema as unknown as {
    properties: Record<string, { enum?: string[]; maximum?: number }>;
    additionalProperties: boolean;
  };
  assert.equal(record.definition.name, PROBE_RECORD_TOOL_NAME);
  assert.deepEqual(Object.keys(schema.properties), Object.keys(PROBE_FIELDS));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.phase?.enum, [
    'ping',
    'results',
    'manual',
  ]);
});

test('the record tool hands valid results to record, and refuses any other without recording', async () => {
  let { record, recorded } = tools();
  let ok = await call(record, { phase: 'ping', probeApi: PROBE_API });
  assert.equal(ok.result.isError, undefined);
  assert.deepEqual(recorded, [{ phase: 'ping', probeApi: PROBE_API }]);

  let refused = await call(record, { phase: 'ping', note: 'free text' });
  assert.equal(refused.result.isError, true);
  assert.equal(refused.report.refused, 'invalid-input');
  assert.equal(recorded.length, 1, 'nothing more is recorded');
});

test('the show tool names the probe page, and answers a card URL with when it was shown', async () => {
  let { show } = tools();
  assert.equal(show.definition.name, PROBE_SHOW_TOOL_NAME);
  assert.deepEqual(show.definition._meta, {
    ui: { resourceUri: PROBE_RESOURCE_URI },
  });
  let { result } = await call(show, {
    card: 'https://realms.example.test/catalog/Card/1',
  });
  assert.deepEqual(result.structuredContent, {
    card: 'https://realms.example.test/catalog/Card/1',
    shownAt: 1_000,
    probeApi: PROBE_API,
  });
  for (let card of [
    undefined,
    'not a url',
    'javascript:alert(1)',
    'https://elsewhere.example.test/catalog/Card/1',
    'http://realms.example.test/catalog/Card/1',
    'http://169.254.169.254/latest/meta-data',
  ]) {
    let refused = await call(show, card === undefined ? {} : { card });
    assert.equal(refused.result.isError, true, String(card));
    assert.equal(refused.report.refused, 'invalid-input', String(card));
  }
});

test('the probe page is read with its policy, and embeds its configuration where no script can end early', async () => {
  let csp = {
    connectDomains: ['https://realms.example.test'],
    resourceDomains: [
      'https://realms.example.test',
      'https://fonts.gstatic.com',
    ],
  };
  let resource = probeResource({
    realmServerURL: 'https://realms.example.test/',
    assetsURL: 'https://app.example.test/',
    csp,
    now: () => 42,
  });
  assert.equal(resource.definition.uri, PROBE_RESOURCE_URI);
  assert.equal(resource.definition.mimeType, 'text/html;profile=mcp-app');
  let { text, _meta } = await resource.read(CALLER);
  assert.deepEqual(_meta, {
    ui: {
      csp,
      prefersBorder: true,
      availableDisplayModes: ['inline', 'fullscreen', 'pip'],
    },
  });
  let config = text.match(
    /<script type="application\/json" id="boxel-probe-config">(.*?)<\/script>/s,
  );
  assert.ok(config, 'the page embeds its configuration');
  assert.deepEqual(JSON.parse(config[1]!), {
    realmServerURL: 'https://realms.example.test/',
    assetsURL: 'https://app.example.test/',
    csp,
    servedAt: 42,
    probeApi: PROBE_API,
    fields: Object.keys(PROBE_FIELDS),
  });

  // A URL holding `</script>` stays inside the configuration's string.
  let hostile = probePage({
    realmServerURL: 'https://realms.example.test/</script><script>alert(1)//',
    assetsURL: 'https://app.example.test/',
    csp,
    servedAt: 42,
  });
  assert.equal(hostile.match(/<\/script>/g)?.length, 2);
  assert.equal(hostile.match(/<script[ >]/g)?.length, 2);
});

test("the page's script parses, and sets only the probe's fields", async () => {
  let text = probePage({
    realmServerURL: 'https://realms.example.test/',
    assetsURL: 'https://app.example.test/',
    csp: { connectDomains: [], resourceDomains: [] },
    servedAt: 0,
  });
  let script = text.slice(
    text.lastIndexOf('<script>') + '<script>'.length,
    text.lastIndexOf('</script>'),
  );
  // Parses without running.
  new Function(script);
  let fields = new Set(Object.keys(PROBE_FIELDS));
  let set = [...script.matchAll(/(?<![.\w])set\(\s*'([A-Za-z]+)'/g)].map(
    (m) => m[1]!,
  );
  assert.ok(set.length > 50, 'the script sets its fields by name');
  assert.deepEqual(
    set.filter((field) => !fields.has(field)),
    [],
    'every field it sets is one the record tool takes',
  );
});

test("the page's ES-to-AMD conversion lists every import, side-effect ones too, and keeps the module's code and exports", () => {
  let text = probePage({
    realmServerURL: 'https://realms.example.test/',
    assetsURL: 'https://app.example.test/',
    csp: { connectDomains: [], resourceDomains: [] },
    servedAt: 0,
  });
  let start = text.indexOf('  function toAmd(');
  let end = text.indexOf('\n  }\n', start) + '\n  }\n'.length;
  assert.ok(start > 0 && end > start, 'the page converts modules in toAmd');
  let toAmd = new Function(`${text.slice(start, end)}; return toAmd;`)() as (
    source: string,
    id: string,
  ) => string;
  let amd = toAmd(
    [
      'import "./card.gts.abc.glimmer-scoped.css";',
      'import {',
      '  field,',
      '  CardDef as Base',
      "} from '@cardstack/base/card-api';",
      "import * as helpers from './helpers';",
      "import Icon, { other } from '@cardstack/boxel-icons/x';",
      'const label = "from \'nowhere\'";',
      'export class Card extends Base {}',
      'export function make() { return import.meta.url; }',
      'export { label as cardLabel };',
      'export default Card;',
    ].join('\n'),
    'https://realms.example.test/card',
  );
  let registered: { deps: string[]; exports: Record<string, unknown> }[] = [];
  // The body runs here only to check its exports; its imports stay unbound,
  // so the class extends a stand-in.
  new Function('define', 'Base', amd)(
    (_id: string, deps: string[], body: (exports: object) => void) => {
      let exports: Record<string, unknown> = {};
      body.call(undefined, exports);
      registered.push({ deps, exports });
    },
    class {},
  );
  assert.equal(registered.length, 1);
  assert.deepEqual(registered[0]!.deps, [
    'exports',
    './card.gts.abc.glimmer-scoped.css',
    '@cardstack/base/card-api',
    './helpers',
    '@cardstack/boxel-icons/x',
  ]);
  let exports = registered[0]!.exports;
  assert.deepEqual(Object.keys(exports).sort(), [
    'Card',
    'cardLabel',
    'default',
    'make',
  ]);
  assert.equal(exports.cardLabel, "from 'nowhere'");
  assert.equal(
    (exports.make as () => string)(),
    'https://realms.example.test/card',
  );
});

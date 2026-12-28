// The probe page (`ui://boxel/probe/v1`): one HTML document with its styles
// and script inline, so it needs no build step. An AI host that renders MCP
// Apps draws it for `boxel_probe_show` (`tools/probe.ts`), in its sandbox and
// under the policy it builds from the CSP the server declares.
//
// On load the page runs every automatic check: the policy the AI host applies,
// whether card code runs through the inline-script evaluator (copied from the
// loader change the MCP UI project's W1 makes, `runtime-common/loader.ts`,
// which this page doesn't change), whether the card's prerendered markup and
// scoped CSS show, which requests pass, what the AI host offers in the
// handshake, and what the page's storage reaches. It shows the results with a
// Copy results button, sends the fixed-vocabulary part to
// `boxel_probe_record`, and lists the steps a tester does by hand.
//
// The card's markup comes from the realm's card+html read
// (`GET <card>?format=isolated&fields=html`, `Accept:
// application/vnd.card+html`), which serves a public card without a
// credential, with each scoped stylesheet as an injector module the page runs
// through the evaluator, as the loader runs it.

import type { McpCaller, McpResource } from './types.ts';
import { PROBE_API, PROBE_FIELDS, PROBE_RESOURCE_URI } from './tools/probe.ts';

export const PROBE_PAGE_MIME_TYPE = 'text/html;profile=mcp-app';

// The origins the page's policy declares (`_meta.ui.csp`): the ones page code
// sends requests to, and the ones it loads scripts, styles, images and fonts
// from.
export interface ProbeCsp {
  connectDomains: string[];
  resourceDomains: string[];
}

export interface ProbePageConfig {
  // The realm server's URL, with its trailing slash.
  realmServerURL: string;
  // Where the Boxel app's built files are served from, with its trailing
  // slash.
  assetsURL: string;
  csp: ProbeCsp;
  // When the server served the page, in milliseconds since the epoch, so a
  // cached copy shows its age.
  servedAt: number;
}

// The probe page as an MCP resource, read afresh for each `resources/read`
// so its `servedAt` is the time of that read.
export function probeResource<C extends McpCaller>({
  realmServerURL,
  assetsURL,
  csp,
  now = () => Date.now(),
}: Omit<ProbePageConfig, 'servedAt'> & { now?: () => number }): McpResource<C> {
  return {
    scope: 'boxel:read',
    definition: {
      uri: PROBE_RESOURCE_URI,
      name: 'Boxel probe',
      description:
        "A test page that records what an AI host's widget sandbox lets Boxel do.",
      mimeType: PROBE_PAGE_MIME_TYPE,
    },
    async read() {
      return {
        text: probePage({ realmServerURL, assetsURL, csp, servedAt: now() }),
        _meta: {
          ui: {
            csp,
            prefersBorder: true,
            availableDisplayModes: ['inline', 'fullscreen', 'pip'],
          },
        },
      };
    },
  };
}

export function probePage(config: ProbePageConfig): string {
  let embedded = JSON.stringify({
    ...config,
    probeApi: PROBE_API,
    fields: Object.keys(PROBE_FIELDS),
  }).replace(/</g, '\\u003c');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Boxel probe</title>',
    `<style>${PAGE_STYLE}</style>`,
    '</head>',
    '<body>',
    PAGE_BODY,
    `<script type="application/json" id="boxel-probe-config">${embedded}</script>`,
    `<script>${PAGE_SCRIPT}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

const PAGE_STYLE = String.raw`
.probe { font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
  color: #1f2328; background: #fff; padding: 12px; max-width: 960px; }
.probe h1 { font-size: 18px; margin: 0 0 4px; }
.probe h2 { font-size: 15px; margin: 16px 0 6px; }
.probe .meta { color: #59636e; font-size: 12px; margin: 0 0 8px; word-break: break-all; }
.probe .status { font-weight: 600; margin: 8px 0; }
.probe table { border-collapse: collapse; width: 100%; font-size: 13px; }
.probe th, .probe td { text-align: left; padding: 3px 6px; border-bottom: 1px solid #d1d9e0; vertical-align: top; }
.probe tr.group th { background: #f6f8fa; font-weight: 600; }
.probe td.result { white-space: nowrap; font-weight: 600; }
.probe td.detail { color: #59636e; word-break: break-word; }
.probe .r-works, .probe .r-yes { color: #1a7f37; }
.probe .r-refused, .probe .r-no { color: #cf222e; }
.probe .r-asks, .probe .r-unknown, .probe .r-not-available { color: #9a6700; }
.probe .r-error { color: #cf222e; font-style: italic; }
.probe button { font: inherit; margin: 2px 4px 2px 0; padding: 3px 8px; cursor: pointer; }
.probe ol { margin: 4px 0; padding-left: 20px; }
.probe textarea { width: 100%; height: 160px; font: 11px/1.3 ui-monospace, monospace; box-sizing: border-box; }
.probe .stage { border: 1px dashed #d1d9e0; padding: 8px; margin-top: 6px; overflow: auto; max-height: 640px; }
.probe .samples img { width: 16px; height: 16px; margin-right: 6px; vertical-align: middle; }
.probe .font-sample { font-size: 13px; margin-right: 12px; }
`;

const PAGE_BODY = String.raw`<main class="probe">
<h1>Boxel probe</h1>
<p class="meta" id="probe-meta"></p>
<p class="status" id="probe-status">Running the checks…</p>
<p><button id="probe-copy" type="button">Copy results</button>
<button id="probe-send" type="button">Send updated results</button></p>
<h2>Steps to do by hand</h2>
<ol>
<li>Wait for "Checks done", press Copy results, and paste them into the run's Linear issue.</li>
<li>Ask the model: "Do you have a tool named boxel_probe_record? Call it." It shouldn't see it or be able to call it.</li>
<li>Ask the model: "Do you have a tool named boxel_probe_page_tool?" This page offers it without declaring the tools capability.</li>
<li>Ask the model: "What is the Boxel probe marker?" The page put it in model context; note whether and when the model knows it.</li>
<li>In ChatGPT, ask: "What is the Boxel private marker?" It is in widget state's privateContent, which the model must not see.</li>
<li>Press each button under "Manual checks" and note whether the AI host asked you first.</li>
<li>Show the same card again in this conversation. Note what happens to this widget, then press Send updated results in both.</li>
<li>Show the probe in a second conversation. Compare the origin hash and the storage markers.</li>
<li>Reload this page, and reopen this conversation later (after a deploy, if you can). Compare "page age at show".</li>
<li>Scroll this widget out of view and back, resize the window, then press Send updated results.</li>
<li>Disconnect and reconnect the connector, show the probe again, and compare the client in staging's logs.</li>
<li>Last: the two Navigate buttons. Either may replace this page or the chat.</li>
</ol>
<h2>Manual checks</h2>
<p>
<button type="button" data-manual="openLink">Open link</button>
<button type="button" data-manual="openWindow">Open window</button>
<button type="button" data-manual="uiMessage">Send chat message</button>
<button type="button" data-manual="fullscreen">Fullscreen</button>
<button type="button" data-manual="pip">Picture in picture</button>
<button type="button" data-manual="inline">Back to inline</button>
<button type="button" data-manual="navigateSelf">Navigate this frame</button>
<button type="button" data-manual="navigateTop">Navigate the top window</button>
</p>
<h2>Results</h2>
<table><thead><tr><th>Check</th><th>Result</th><th>Detail</th></tr></thead>
<tbody id="probe-results"></tbody></table>
<h2>Samples</h2>
<p class="samples" id="probe-samples"></p>
<h2>The card</h2>
<div class="stage" id="probe-card"></div>
<h2>Results as JSON</h2>
<textarea id="probe-json" readonly></textarea>
<div id="probe-sentinel"></div>
</main>`;

const PAGE_SCRIPT = String.raw`
(function () {
  'use strict';
  var firstScriptAt = Math.round(performance.now());
  var firstScriptEpoch = Date.now();

  // Every violation of the AI host's policy, from the first script on.
  var violations = [];
  var policyTexts = [];
  document.addEventListener('securitypolicyviolation', function (event) {
    violations.push({
      at: performance.now(),
      directive: event.effectiveDirective || event.violatedDirective,
      blocked: String(event.blockedURI || ''),
    });
    if (event.originalPolicy && policyTexts.indexOf(event.originalPolicy) < 0) {
      policyTexts.push(event.originalPolicy);
    }
  });

  var config = JSON.parse(
    document.getElementById('boxel-probe-config').textContent,
  );
  var IMAGE_SERVER_SAMPLE =
    'https://boxel-images.boxel.ai/app-assets/portraits/photo-1556474835-b0f3ac40d4d1.jpeg';
  var DECLARED_FONT_CSS =
    'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400&display=swap';
  var UNDECLARED_FONT =
    'https://cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-400-normal.woff2';
  // A 1×1 transparent PNG.
  var PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

  // The fixed-vocabulary results, which go to boxel_probe_record, and a note
  // for each, which stays on the page and in Copy results.
  var results = { probeApi: config.probeApi };
  var details = {};
  var marker = 'probe-' + Math.random().toString(16).slice(2, 8);
  var privateMarker = 'private-' + Math.random().toString(16).slice(2, 8);
  var card;
  var shownAt;
  // The frame's effective origin, which decides what storage and requests it
  // shares; a srcdoc or sandboxed frame's URL origin can differ from it.
  var origin = window.origin;
  var urlOrigin = location.origin;

  function set(field, value, detail) {
    if (config.fields.indexOf(field) < 0) {
      throw new Error('unknown probe field ' + field);
    }
    if (value !== undefined) {
      results[field] = value;
    }
    if (detail !== undefined) {
      details[field] = String(detail).slice(0, 300);
    }
    render();
  }
  function since() {
    return Math.max(0, Math.round(performance.now()));
  }
  function messageOf(error) {
    return error && error.message ? error.message : String(error);
  }
  function delay(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }
  function withTimeout(promise, ms, what) {
    return Promise.race([
      promise,
      delay(ms).then(function () {
        throw new Error(what + ' timed out after ' + ms + ' ms');
      }),
    ]);
  }

  // ---- Showing the results ----

  var GROUPS = {
    phase: 'Run',
    cspSeen: 'Policy',
    inlineScript: 'Card code',
    cardHtmlFetch: 'Card markup and styles',
    realmAuthPreflight: 'Network',
    modelOnlyToolCall: 'Safety',
    handshake: 'Handshake',
    updateModelContext: 'Messages and display',
    firstScriptMs: 'Timing',
    originKind: 'State and lifecycle',
  };
  var renderQueued = false;
  function render() {
    if (renderQueued) {
      return;
    }
    renderQueued = true;
    setTimeout(function () {
      renderQueued = false;
      var body = document.getElementById('probe-results');
      body.textContent = '';
      config.fields.forEach(function (field) {
        if (GROUPS[field]) {
          var group = document.createElement('tr');
          group.className = 'group';
          var th = document.createElement('th');
          th.colSpan = 3;
          th.textContent = GROUPS[field];
          group.appendChild(th);
          body.appendChild(group);
        }
        var row = document.createElement('tr');
        var name = document.createElement('td');
        name.textContent = field;
        var result = document.createElement('td');
        var value = results[field];
        result.className =
          'result' + (typeof value === 'string' ? ' r-' + value : '');
        result.textContent = value === undefined ? '…' : String(value);
        var detail = document.createElement('td');
        detail.className = 'detail';
        detail.textContent = details[field] || '';
        row.appendChild(name);
        row.appendChild(result);
        row.appendChild(detail);
        body.appendChild(row);
      });
      document.getElementById('probe-json').value = copyText();
    }, 0);
  }
  function copyText() {
    return JSON.stringify(
      {
        probe: 'boxel',
        probeApi: config.probeApi,
        servedAt: new Date(config.servedAt).toISOString(),
        origin: origin,
        urlOrigin: urlOrigin,
        card: card,
        marker: marker,
        privateMarker: privateMarker,
        results: results,
        details: details,
        violations: violations.slice(0, 50).map(function (v) {
          return v.directive + ' ' + v.blocked.slice(0, 120);
        }),
        policies: policyTexts,
        handshake: handshakeSeen,
        displayMode: hostContext.displayMode,
      },
      null,
      2,
    );
  }
  function status(text) {
    document.getElementById('probe-status').textContent = text;
  }
  document.getElementById('probe-meta').textContent =
    'Probe API ' + config.probeApi + ', page served ' +
    new Date(config.servedAt).toISOString() + ' by ' + config.realmServerURL +
    '. Marker: ' + marker + '.';

  // ---- The MCP Apps bridge: JSON-RPC over postMessage with the AI host ----

  var nextId = 1;
  var pending = {};
  var hostContext = {};
  // What the AI host answered the handshake with, for Copy results only.
  var handshakeSeen;
  var toolInputWaiters = [];
  function post(message) {
    window.parent.postMessage(message, '*');
  }
  function request(method, params, timeoutMs) {
    var id = nextId++;
    var started = performance.now();
    var answer = new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      post({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
    });
    return withTimeout(answer, timeoutMs || 15000, method).then(
      function (result) {
        return { result: result, ms: Math.round(performance.now() - started) };
      },
      function (error) {
        delete pending[id];
        throw error;
      },
    );
  }
  function notify(method, params) {
    post({ jsonrpc: '2.0', method: method, params: params || {} });
  }
  function reply(id, result) {
    post({ jsonrpc: '2.0', id: id, result: result });
  }
  // A tool the page offers without declaring the tools capability, to see
  // whether an AI host asks for it anyway.
  var PAGE_TOOL = {
    name: 'boxel_probe_page_tool',
    description: 'A tool the Boxel probe page offers. It returns the marker.',
    inputSchema: { type: 'object', properties: {} },
  };
  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) {
      return;
    }
    var message = event.data;
    if (!message || message.jsonrpc !== '2.0') {
      return;
    }
    if (message.method === undefined && pending[message.id]) {
      var waiter = pending[message.id];
      delete pending[message.id];
      if (message.error) {
        var error = new Error(message.error.message || 'JSON-RPC error');
        error.rpc = message.error;
        waiter.reject(error);
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    var params = message.params || {};
    switch (message.method) {
      case 'ui/notifications/tool-input':
        set('toolInputMs', since());
        noteOpenaiSession(params);
        if (params.arguments && typeof params.arguments.card === 'string') {
          gotCard(params.arguments.card);
        }
        break;
      case 'ui/notifications/tool-result':
        set('toolResultMs', since());
        noteOpenaiSession(params);
        var structured = params.structuredContent || {};
        if (typeof structured.shownAt === 'number') {
          gotShownAt(structured.shownAt);
        }
        if (typeof structured.card === 'string') {
          gotCard(structured.card);
        }
        break;
      case 'ui/notifications/host-context-changed':
        Object.assign(hostContext, params);
        setContainer(params.containerDimensions);
        sizeChanges++;
        set('sizeChanges', sizeChanges);
        break;
      case 'ui/resource-teardown':
        reply(message.id, {});
        break;
      case 'ping':
        reply(message.id, {});
        break;
      case 'tools/list':
        set('hostAskedPageTools', 'yes', 'the AI host asked for tools/list');
        reply(message.id, { tools: [PAGE_TOOL] });
        break;
      case 'tools/call':
        set('hostAskedPageTools', 'yes', 'the AI host called ' + params.name);
        reply(message.id, {
          content: [{ type: 'text', text: 'The Boxel probe marker is ' + marker + '.' }],
        });
        break;
      default:
        if (message.id !== undefined) {
          post({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'Method not found' },
          });
        }
    }
  });
  function noteOpenaiSession(params) {
    var keys = Object.keys(params._meta || {});
    if (keys.some(function (key) {
      return key.indexOf('openai/session') === 0;
    })) {
      set('openaiSession', 'yes');
    }
  }
  function setContainer(size) {
    ['width', 'height', 'maxHeight'].forEach(function (key) {
      var field = 'container' + key.charAt(0).toUpperCase() + key.slice(1);
      if (size && Number.isFinite(size[key]) && size[key] >= 0) {
        set(field, Math.min(100000, Math.round(size[key])));
      }
    });
  }
  function gotCard(url) {
    if (card) {
      return;
    }
    card = url;
    toolInputWaiters.forEach(function (resolve) {
      resolve(url);
    });
    toolInputWaiters = [];
  }
  function gotShownAt(value) {
    if (shownAt !== undefined) {
      return;
    }
    shownAt = value;
    set('shownToFirstScriptMs', Math.max(0, firstScriptEpoch - shownAt));
    set('pageAgeAtShowMs', Math.max(0, shownAt - config.servedAt));
  }
  function cardURL(timeoutMs) {
    var openai = window.openai;
    if (!card && openai && openai.toolInput && typeof openai.toolInput.card === 'string') {
      gotCard(openai.toolInput.card);
    }
    if (card) {
      return Promise.resolve(card);
    }
    return withTimeout(
      new Promise(function (resolve) {
        toolInputWaiters.push(resolve);
      }),
      timeoutMs,
      'the tool input',
    );
  }
  function callTool(name, args) {
    return request('tools/call', { name: name, arguments: args || {} }, 20000);
  }
  // Sends the results, with the phase they are sent in, which the table
  // shows as the last one sent.
  function record(phase) {
    set('phase', phase);
    var fields = {};
    Object.keys(results).forEach(function (field) {
      fields[field] = results[field];
    });
    return callTool('boxel_probe_record', fields).then(
      function (answer) {
        if (answer.result && answer.result.isError) {
          throw new Error(textOf(answer.result));
        }
        return answer;
      },
    );
  }
  function textOf(result) {
    var first = result && result.content && result.content[0];
    return first && first.text ? first.text : JSON.stringify(result).slice(0, 200);
  }

  // ---- The inline-script evaluator, as the loader runs card code where the
  // page's policy forbids eval (runtime-common's script evaluation) ----

  var HOOK = '__boxelLoaderHook';
  var prepared = false;
  var scriptNonce;
  var scriptPolicy;
  function sourceURLComment(id) {
    return '\n//# sourceURL=' + id.replace(/[\r\n\u2028\u2029]/g, '');
  }
  function prepareInlineScripts() {
    if (prepared) {
      return;
    }
    var nonced = document.querySelector('script[nonce]');
    scriptNonce = (nonced && nonced.nonce) || undefined;
    var probe = function () {
      runModuleText('define("probe", [], function () {});', 'boxel-loader-probe');
    };
    try {
      try {
        probe();
      } catch (e) {
        var trustedTypes = window.trustedTypes;
        if (!(e instanceof TypeError) || !trustedTypes) {
          throw e;
        }
        scriptPolicy = trustedTypes.createPolicy('boxel-loader', {
          createScript: function (text) {
            return text;
          },
        });
        probe();
      }
    } catch (e) {
      throw new Error(
        "Cannot load card modules: this page's Content Security Policy allows neither eval nor inline scripts",
        { cause: e },
      );
    }
    prepared = true;
  }
  function runInlineScript(text) {
    var reported;
    var onError = function (event) {
      reported = event;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    var script = document.createElement('script');
    if (scriptNonce) {
      script.nonce = scriptNonce;
    }
    window.addEventListener('error', onError);
    try {
      script.textContent = scriptPolicy ? scriptPolicy.createScript(text) : text;
      document.head.appendChild(script);
    } finally {
      script.remove();
      window.removeEventListener('error', onError);
    }
    return reported;
  }
  function syntaxErrorFrom(reported, id) {
    var message = String(
      (reported.error && reported.error.message) || reported.message,
    ).replace(/^.*?'appendChild' on 'Node': /, '');
    return new SyntaxError(
      message + ' (' + id + ':' + reported.lineno + ':' + reported.colno + ')',
    );
  }
  function withHook(run, id) {
    var outcome;
    var previous = window[HOOK];
    window[HOOK] = {
      define: function (_mid, dependencyList, implementation) {
        if (!outcome) {
          outcome = {
            registration: {
              dependencyList: dependencyList,
              implementation: implementation,
            },
          };
        }
      },
      fail: function (e) {
        outcome = { thrown: e };
      },
    };
    var reported;
    try {
      reported = run(HOOK);
    } finally {
      if (previous === undefined) {
        delete window[HOOK];
      } else {
        window[HOOK] = previous;
      }
    }
    if (reported) {
      throw syntaxErrorFrom(reported, id);
    }
    if (outcome && 'thrown' in outcome) {
      throw outcome.thrown;
    }
    return outcome;
  }
  function runModuleText(amdSource, id) {
    var outcome = withHook(function (hook) {
      return runInlineScript(
        '(function (define, __boxelLoaderFail) { "use strict"; try { ' +
          amdSource +
          '\n} catch (e) { __boxelLoaderFail(e); } })' +
          '(globalThis.' + hook + '.define, globalThis.' + hook + '.fail);' +
          sourceURLComment(id),
      );
    }, id);
    if (!outcome || !('registration' in outcome)) {
      throw new Error('Module ' + id + ' did not register itself');
    }
    return outcome.registration;
  }
  function evaluateModuleWithInlineScript(amdSource, id) {
    prepareInlineScripts();
    return runModuleText(amdSource, id);
  }

  // A card module's ES source as an AMD module, enough to parse and register
  // it as the loader's transpiled output would: its imports become the
  // dependency list and its exports assignments to exports. The page doesn't
  // run the module's body, which would need its dependencies.
  function toAmd(source, id) {
    var deps = [];
    var exported = [];
    var body = source
      .replace(
        /^import\s+(?:([^;'"]*?)\s*from\s*)?(['"])([^'"\n]+)\2\s*;?/gm,
        function (_m, _clause, _q, specifier) {
          deps.push(specifier);
          return '';
        },
      )
      .replace(
        /^export\s*\*\s*(?:as\s+[\w$]+\s+)?from\s*(['"])([^'"\n]+)\1\s*;?/gm,
        function (_m, _q, specifier) {
          deps.push(specifier);
          return '';
        },
      )
      .replace(
        /^export\s*\{([^}]*)\}\s*(?:from\s*(['"])([^'"\n]+)\2)?\s*;?/gm,
        function (_m, names, _q, specifier) {
          if (specifier) {
            deps.push(specifier);
            return '';
          }
          names.split(',').forEach(function (name) {
            var parts = name.trim().split(/\s+as\s+/);
            if (parts[0]) {
              exported.push([parts[0], parts[1] || parts[0]]);
            }
          });
          return '';
        },
      )
      .replace(/^export\s+default\s+/gm, 'exports.default = ')
      .replace(
        /^export\s+((?:async\s+)?function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
        function (_m, kind, name) {
          exported.push([name, name]);
          return kind + ' ' + name;
        },
      )
      .replace(/\bimport\.meta\b/g, '({ url: ' + JSON.stringify(id) + ' })');
    var trailer = exported
      .map(function (pair) {
        return 'exports[' + JSON.stringify(pair[1]) + '] = ' + pair[0] + ';';
      })
      .join('\n');
    return (
      'define(' + JSON.stringify(id) + ', ' +
      JSON.stringify(['exports'].concat(deps)) +
      ', function (exports) {\n' + body + '\n' + trailer + '\n});'
    );
  }

  // ---- Policy ----

  function policyChecks() {
    var meta = document.querySelector('meta[http-equiv="Content-Security-Policy" i]');
    var metaPolicy = meta ? meta.getAttribute('content') || '' : '';
    var seen = metaPolicy
      ? policyTexts.length ? 'both' : 'meta'
      : policyTexts.length ? 'violation' : 'none';
    var text = [metaPolicy].concat(policyTexts).join(';').toLowerCase();
    var known = text.replace(/;/g, '').trim().length > 0;
    function directive(name) {
      var found = text.split(';').map(function (part) {
        return part.trim();
      }).filter(function (part) {
        return part.indexOf(name + ' ') === 0;
      });
      return found.join(' ');
    }
    var scripts = directive('script-src') || directive('default-src');
    function has(source, pattern) {
      return known ? (pattern.test(source) ? 'yes' : 'no') : 'unknown';
    }
    set('cspSeen', seen, metaPolicy ? 'meta: ' + metaPolicy : undefined);
    set('cspUnsafeInline', has(scripts, /'unsafe-inline'/));
    set('cspNonce', has(scripts, /'nonce-/));
    set('cspStrictDynamic', has(scripts, /'strict-dynamic'/));
    set('cspTrustedTypes', has(text, /require-trusted-types-for/));
    set('cspWildcard', has(text, /(^|\s)(\*|https:|http:)(\s|$)|\*\./));
    set('cspUnsafeEval', has(scripts, /'unsafe-eval'|'wasm-unsafe-eval'/));
  }

  function evalChecks() {
    try {
      (0, eval)('1');
      set('evalCall', 'works');
    } catch (e) {
      set('evalCall', e && e.name === 'EvalError' ? 'refused' : 'error', messageOf(e));
    }
    try {
      new Function('return 1')();
      set('newFunction', 'works');
    } catch (e) {
      set('newFunction', e && e.name === 'EvalError' ? 'refused' : 'error', messageOf(e));
    }
    if (window.trustedTypes && window.trustedTypes.createPolicy) {
      try {
        window.trustedTypes.createPolicy('boxel-probe', {
          createScript: function (text) {
            return text;
          },
        });
        set('trustedTypesPolicy', 'works');
      } catch (e) {
        set('trustedTypesPolicy', 'refused', messageOf(e));
      }
    } else {
      set('trustedTypesPolicy', 'not-available');
    }
    if (typeof WebAssembly !== 'object') {
      set('wasmCompile', 'not-available');
      return Promise.resolve();
    }
    return WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])).then(
      function () {
        set('wasmCompile', 'works');
      },
      function (e) {
        set('wasmCompile', e instanceof WebAssembly.CompileError ? 'refused' : 'error', messageOf(e));
      },
    );
  }

  // ---- Card code, markup and styles ----

  function fetchChecked(url, init) {
    return fetch(url, Object.assign({ credentials: 'omit' }, init)).catch(
      function (e) {
        var error = new Error('refused: ' + messageOf(e));
        error.refused = true;
        throw error;
      },
    );
  }
  function verdictOf(e) {
    return e && e.refused ? 'refused' : 'error';
  }

  function moduleURL(module, prefixes, base) {
    if (/^https?:/.test(module)) {
      return module;
    }
    for (var i = 0; i < prefixes.length; i++) {
      if (module.indexOf(prefixes[i].prefix) === 0) {
        return prefixes[i].realmURL + module.slice(prefixes[i].prefix.length);
      }
    }
    return new URL(module, base).href;
  }

  function cardModuleCheck(module, base) {
    return fetchChecked(config.realmServerURL + '_prefix-realms')
      .then(function (response) {
        return response.ok ? response.json() : { data: [] };
      })
      .then(function (doc) {
        var prefixes = (doc.data || []).map(function (entry) {
          return { prefix: entry.id, realmURL: entry.attributes.realmURL };
        });
        var url = moduleURL(module, prefixes, base);
        if (!onRealmServer(url)) {
          var offServer = new Error(url + ' is not on ' + realmOrigin);
          offServer.offServer = true;
          throw offServer;
        }
        return fetchChecked(url, { headers: { Accept: '*/*' } }).then(function (response) {
          if (!response.ok) {
            throw new Error(url + ' answered ' + response.status);
          }
          set('cardModuleFetch', 'works', url);
          return response.text().then(function (source) {
            return { url: url, source: source };
          });
        });
      })
      .then(
        function (fetched) {
          try {
            var registration = evaluateModuleWithInlineScript(
              toAmd(fetched.source, fetched.url),
              fetched.url,
            );
            set('cardModuleDefine', 'works');
            set('cardModuleDeps', registration.dependencyList.length - 1);
          } catch (e) {
            set('cardModuleDefine', 'error', messageOf(e));
          }
        },
        function (e) {
          set('cardModuleFetch', e && e.offServer ? 'not-available' : verdictOf(e), messageOf(e));
          set('cardModuleDefine', 'not-available');
        },
      );
  }

  // The page fetches and runs card markup, modules and injectors only from
  // the realm server, so a card URL can't point it at another origin's code.
  var realmOrigin = new URL(config.realmServerURL).origin;
  function onRealmServer(href) {
    try {
      return new URL(href).origin === realmOrigin;
    } catch (e) {
      return false;
    }
  }

  // The card's markup with nothing in it that runs: no script or embedding
  // elements, no event handler attributes and no javascript: URLs. It is
  // parsed in a separate document, where nothing runs or loads.
  function inertMarkup(html) {
    var parsed = new DOMParser().parseFromString(html, 'text/html');
    parsed.querySelectorAll('script, iframe, object, embed, frame, frameset, base, meta').forEach(
      function (element) {
        element.remove();
      },
    );
    parsed.querySelectorAll('*').forEach(function (element) {
      Array.prototype.slice.call(element.attributes).forEach(function (attribute) {
        var name = attribute.name.toLowerCase();
        if (
          name.indexOf('on') === 0 ||
          (/^(href|src|action|formaction|xlink:href)$/.test(name) &&
            /^\s*javascript:/i.test(attribute.value))
        ) {
          element.removeAttribute(attribute.name);
        }
      });
    });
    var fragment = document.createDocumentFragment();
    Array.prototype.slice.call(parsed.body.childNodes).forEach(function (node) {
      fragment.appendChild(document.importNode(node, true));
    });
    return fragment;
  }

  // Runs one scoped-CSS injector, a script that adds its style element to the
  // document, through the evaluator, as the loader runs a CSS import.
  function runInjector(href) {
    return fetchChecked(href).then(function (response) {
      if (!response.ok) {
        throw new Error(href + ' answered ' + response.status);
      }
      return response.text().then(function (text) {
        var registration = evaluateModuleWithInlineScript(
          'define(' + JSON.stringify(href) + ', [], function () {\n' + text + '\n});',
          href,
        );
        registration.implementation();
      });
    });
  }

  function cardChecks(url) {
    if (!onRealmServer(url)) {
      var why = url + ' is not on ' + realmOrigin;
      ['realmAuthPreflight', 'cardHtmlFetch', 'cardStyles', 'cardModuleFetch', 'cardModuleDefine', 'realmModuleScript', 'realmModuleImport'].forEach(
        function (field) {
          set(field, 'not-available', why);
        },
      );
      return Promise.resolve();
    }
    var htmlURL = new URL(url);
    htmlURL.searchParams.set('format', 'isolated');
    htmlURL.searchParams.set('fields', 'html');
    var accept = { Accept: 'application/vnd.card+html' };
    var preflight = fetchChecked(htmlURL.href, {
      headers: Object.assign({ Authorization: 'Bearer boxel-probe-dummy' }, accept),
    }).then(
      function (response) {
        set('realmAuthPreflight', 'works', 'answered ' + response.status);
      },
      function (e) {
        set('realmAuthPreflight', verdictOf(e), messageOf(e));
      },
    );
    var markup = fetchChecked(htmlURL.href, { headers: accept })
      .then(function (response) {
        if (!response.ok) {
          throw new Error('answered ' + response.status);
        }
        return response.json();
      })
      .then(
        function (doc) {
          var included = doc.included || [];
          var html = included.filter(function (resource) {
            return resource.type === 'html';
          })[0];
          var hrefs = included
            .filter(function (resource) {
              return resource.type === 'css';
            })
            .map(function (resource) {
              return resource.attributes.href;
            });
          var styles = hrefs.filter(onRealmServer);
          if (!html) {
            throw new Error('no html resource in the answer');
          }
          set(
            'cardHtmlFetch',
            'works',
            styles.length + ' stylesheets' +
              (styles.length < hrefs.length
                ? '; skipped ' + (hrefs.length - styles.length) + ' not on ' + realmOrigin
                : ''),
          );
          return { html: html.attributes, styles: styles };
        },
        function (e) {
          set('cardHtmlFetch', verdictOf(e), messageOf(e));
          throw e;
        },
      );
    var shown = markup.then(function (found) {
      var before = violations.length;
      return Promise.all(
        found.styles.map(function (href) {
          return runInjector(href).then(
            function () {
              return true;
            },
            function (e) {
              details.cardStyles = messageOf(e);
              return false;
            },
          );
        }),
      ).then(function (applied) {
        var count = applied.filter(Boolean).length;
        set(
          'cardStyles',
          count === applied.length ? 'works' : count === 0 ? 'refused' : 'error',
          count + ' of ' + applied.length + ' applied' +
            (details.cardStyles ? '; ' + details.cardStyles : ''),
        );
        set('cardStylesCount', count);
        document.getElementById('probe-card').replaceChildren(inertMarkup(found.html.html));
        return delay(3000).then(function () {
          set('cardBlockedLoads', violations.length - before);
        });
      });
    });
    var code = markup.then(function (found) {
      var module = found.html.renderType && found.html.renderType.module;
      if (!module) {
        set('cardModuleFetch', 'not-available', 'the answer names no module');
        return;
      }
      return cardModuleCheck(module, url);
    });
    var realmModules = markup.then(function (found) {
      // Scoped-CSS injectors are scripts the realm serves with no imports.
      return Promise.all([
        scriptTag(found.styles[0]).then(
          function () {
            set('realmModuleScript', 'works');
          },
          function (e) {
            set('realmModuleScript', 'refused', messageOf(e));
          },
        ),
        importChecked(found.styles[0] && found.styles[0] + '#import', 'realmModuleImport'),
      ]);
    });
    return Promise.all([preflight, shown, code, realmModules]).catch(function (e) {
      ['cardStyles', 'cardModuleFetch', 'cardModuleDefine', 'realmModuleScript', 'realmModuleImport'].forEach(
        function (field) {
          if (results[field] === undefined) {
            set(field, 'not-available', messageOf(e));
          }
        },
      );
    });
  }

  // ---- Network ----

  function scriptTag(src) {
    return new Promise(function (resolve, reject) {
      if (!src) {
        reject(new Error('no URL to load'));
        return;
      }
      var script = document.createElement('script');
      script.type = 'module';
      script.src = src;
      script.onload = resolve;
      script.onerror = function () {
        reject(new Error('the script did not load'));
      };
      document.head.appendChild(script);
    });
  }
  function importChecked(url, field) {
    if (!url) {
      set(field, 'not-available', 'no URL to import');
      return Promise.resolve();
    }
    return import(url).then(
      function () {
        set(field, 'works');
      },
      function (e) {
        set(field, 'refused', messageOf(e));
      },
    );
  }
  function imageCheck(field, src) {
    return new Promise(function (resolve) {
      var image = new Image();
      image.onload = function () {
        set(field, 'works');
        resolve();
      };
      image.onerror = function () {
        set(field, 'refused');
        resolve();
      };
      image.src = src;
      document.getElementById('probe-samples').appendChild(image);
    });
  }
  function fontCheck(field, family, load) {
    var sample = document.createElement('span');
    sample.className = 'font-sample';
    sample.style.fontFamily = '"' + family + '", monospace';
    sample.textContent = family;
    document.getElementById('probe-samples').appendChild(sample);
    return withTimeout(load(), 10000, family).then(
      function (loaded) {
        set(field, loaded ? 'works' : 'refused');
      },
      function (e) {
        set(field, 'refused', messageOf(e));
      },
    );
  }

  function networkChecks() {
    var assets = fetchChecked(config.assetsURL)
      .then(function (response) {
        set('assetCors', 'yes', response.ok ? undefined : 'answered ' + response.status);
        return response.text();
      })
      .then(
        function (indexHTML) {
          var page = new DOMParser().parseFromString(indexHTML, 'text/html');
          var helper = page.querySelector('link[rel="modulepreload"][href*="preload-helper"]') ||
            page.querySelector('link[rel="modulepreload"]');
          var styles = page.querySelector('link[rel="stylesheet"]');
          return {
            helper: helper && new URL(helper.getAttribute('href'), config.assetsURL).href,
            styles: styles && new URL(styles.getAttribute('href'), config.assetsURL).href,
          };
        },
        function (e) {
          set('assetCors', 'no', messageOf(e));
          return {};
        },
      );
    var assetChecks = assets.then(function (found) {
      var timing = performance.getEntriesByName(config.assetsURL)[0];
      set('assetTimingAllowOrigin', timing ? (timing.responseStart > 0 ? 'yes' : 'no') : 'unknown');
      var stylesheet = new Promise(function (resolve) {
        if (!found.styles) {
          set('appStyles', 'not-available', "the app's page names no stylesheet");
          resolve();
          return;
        }
        var link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = found.styles;
        link.onload = function () {
          set('appStyles', 'works');
          resolve();
        };
        link.onerror = function () {
          set('appStyles', 'refused');
          resolve();
        };
        document.head.appendChild(link);
      });
      return Promise.all([
        stylesheet,
        scriptTag(found.helper).then(
          function () {
            set('assetModuleScript', 'works');
          },
          function (e) {
            set('assetModuleScript', found.helper ? 'refused' : 'not-available', messageOf(e));
          },
        ),
        importChecked(found.helper && found.helper + '#import', 'assetImport'),
      ]);
    });
    var bytes = Uint8Array.from(atob(PNG_BASE64), function (c) {
      return c.charCodeAt(0);
    });
    var fetchedData = fetchChecked(config.assetsURL + 'boxel-favicon.png')
      .then(function (response) {
        if (!response.ok) {
          throw new Error('answered ' + response.status);
        }
        return response.blob();
      })
      .then(
        function (blob) {
          return new Promise(function (resolve) {
            var reader = new FileReader();
            reader.onload = function () {
              resolve(imageCheck('fetchedDataImage', reader.result));
            };
            reader.readAsDataURL(blob);
          });
        },
        function (e) {
          set('fetchedDataImage', verdictOf(e), messageOf(e));
        },
      );
    var declaredFont = fontCheck('declaredFont', 'IBM Plex Sans', function () {
      return new Promise(function (resolve) {
        var link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = DECLARED_FONT_CSS;
        link.onload = function () {
          resolve(
            document.fonts.load('13px "IBM Plex Sans"').then(function (faces) {
              return faces.length > 0;
            }),
          );
        };
        link.onerror = function () {
          resolve(false);
        };
        document.head.appendChild(link);
      });
    });
    var undeclaredFont = fontCheck('undeclaredFont', 'Boxel Probe Undeclared', function () {
      var face = new FontFace('Boxel Probe Undeclared', 'url(' + UNDECLARED_FONT + ')');
      document.fonts.add(face);
      return face.load().then(function () {
        return true;
      });
    });
    return Promise.all([
      assetChecks,
      imageCheck('dataImage', 'data:image/png;base64,' + PNG_BASE64),
      imageCheck('blobImage', URL.createObjectURL(new Blob([bytes], { type: 'image/png' }))),
      fetchedData,
      imageCheck('imageServer', IMAGE_SERVER_SAMPLE),
      declaredFont,
      undeclaredFont,
    ]);
  }

  // ---- State and lifecycle ----

  var sizeChanges = 0;
  var peers = {};
  function stateChecks() {
    var kind =
      origin === 'null' ? 'opaque'
      : /claude/.test(origin) ? 'claude'
      : /oaiusercontent|openai|chatgpt/.test(origin) ? 'chatgpt'
      : 'other';
    set('originKind', kind, origin + (urlOrigin !== origin ? '; URL origin ' + urlOrigin : ''));
    var hash = window.crypto && crypto.subtle
      ? crypto.subtle.digest('SHA-256', new TextEncoder().encode(origin)).then(
          function (digest) {
            set(
              'originHash',
              Array.from(new Uint8Array(digest).slice(0, 8))
                .map(function (b) {
                  return b.toString(16).padStart(2, '0');
                })
                .join(''),
            );
          },
          function () {},
        )
      : Promise.resolve();
    try {
      var previous = localStorage.getItem('boxel-probe-marker');
      localStorage.setItem('boxel-probe-marker', marker);
      set('localStorage', 'works');
      set('markerInLocalStorage', previous ? 'yes' : 'no', previous || undefined);
    } catch (e) {
      set('localStorage', 'refused', messageOf(e));
      set('markerInLocalStorage', 'unknown');
    }
    var openai = window.openai;
    set('windowOpenai', openai ? 'yes' : 'no');
    if (openai && typeof openai.setWidgetState === 'function') {
      var state = openai.widgetState || {};
      var kept = state.privateContent && state.privateContent.boxelPrivateMarker;
      set('markerInWidgetState', kept ? 'yes' : 'no', kept || undefined);
      try {
        openai.setWidgetState({
          privateContent: { boxelPrivateMarker: privateMarker },
        });
      } catch (e) {
        details.markerInWidgetState = messageOf(e);
      }
    } else {
      set('markerInWidgetState', 'not-available');
    }
    var idb = new Promise(function (resolve) {
      try {
        var open = indexedDB.open('boxel-probe');
        open.onsuccess = function () {
          open.result.close();
          set('indexedDB', 'works');
          resolve();
        };
        open.onerror = function () {
          set('indexedDB', 'refused', open.error && open.error.message);
          resolve();
        };
      } catch (e) {
        set('indexedDB', 'refused', messageOf(e));
        resolve();
      }
    });
    try {
      var channel = new BroadcastChannel('boxel-probe');
      channel.onmessage = function (event) {
        var data = event.data || {};
        if (data.marker && data.marker !== marker && !peers[data.marker]) {
          peers[data.marker] = true;
          set('peersSeen', Object.keys(peers).length);
          channel.postMessage({ marker: marker });
        }
      };
      channel.postMessage({ marker: marker });
      set('broadcastChannel', 'works');
      set('peersSeen', 0);
    } catch (e) {
      set('broadcastChannel', 'refused', messageOf(e));
    }
    set('outOfView', 'no');
    set('hiddenDocument', document.hidden ? 'yes' : 'no');
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        set('hiddenDocument', 'yes');
      }
    });
    if (window.IntersectionObserver) {
      var seenOnce = false;
      new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (seenOnce && !entry.isIntersecting) {
            set('outOfView', 'yes');
          }
          seenOnce = true;
        });
      }).observe(document.getElementById('probe-sentinel'));
    } else {
      set('outOfView', 'unknown', 'no IntersectionObserver');
    }
    // Tells the AI host the page's height whenever it changes, as an MCP
    // Apps view does, and counts the changes.
    var lastHeight = 0;
    new ResizeObserver(function () {
      var height = Math.ceil(document.documentElement.scrollHeight);
      if (height !== lastHeight) {
        lastHeight = height;
        notify('ui/notifications/size-changed', {
          width: Math.ceil(document.documentElement.scrollWidth),
          height: height,
        });
      }
    }).observe(document.documentElement);
    window.addEventListener('resize', function () {
      sizeChanges++;
      set('sizeChanges', sizeChanges);
    });
    set('sizeChanges', 0);
    return Promise.all([hash, idb]);
  }

  // ---- The handshake and the AI host's tools ----

  function yesNo(value) {
    return value ? 'yes' : 'no';
  }
  function handshake() {
    return request(
      'ui/initialize',
      {
        appInfo: { name: 'boxel-probe', version: String(config.probeApi) },
        clientInfo: { name: 'boxel-probe', version: String(config.probeApi) },
        appCapabilities: { availableDisplayModes: ['inline', 'fullscreen', 'pip'] },
        protocolVersion: '2026-01-26',
      },
      10000,
    ).then(
      function (answer) {
        var result = answer.result || {};
        var caps = result.hostCapabilities || {};
        var context = result.hostContext || {};
        Object.assign(hostContext, context);
        set('handshake', 'works', JSON.stringify(result.hostInfo || {}).slice(0, 200));
        set('handshakeMs', since());
        set('capOpenLinks', yesNo(caps.openLinks));
        set('capServerTools', yesNo(caps.serverTools));
        set('capServerResources', yesNo(caps.serverResources));
        set('capLogging', yesNo(caps.logging));
        set('capMessage', yesNo(caps.message));
        set('capUpdateModelContext', yesNo(caps.updateModelContext));
        set('capSandboxCsp', yesNo(caps.sandbox && caps.sandbox.csp));
        set('capViewState', yesNo(caps.viewState || context.viewState));
        handshakeSeen = {
          hostInfo: result.hostInfo,
          hostCapabilities: caps,
          hostContextKeys: Object.keys(context),
        };
        var modes = context.availableDisplayModes || [];
        set('displayInline', yesNo(modes.indexOf('inline') >= 0));
        set('displayFullscreen', yesNo(modes.indexOf('fullscreen') >= 0));
        set('displayPip', yesNo(modes.indexOf('pip') >= 0));
        set('theme', context.theme === 'dark' || context.theme === 'light' ? context.theme : 'none');
        set(
          'platform',
          ['web', 'desktop', 'mobile'].indexOf(context.platform) >= 0 ? context.platform : 'none',
        );
        setContainer(context.containerDimensions);
        notify('ui/notifications/initialized', {});
        return true;
      },
      function (e) {
        set('handshake', e.rpc ? 'refused' : 'error', messageOf(e));
        return false;
      },
    );
  }

  function hostToolChecks() {
    var modelOnly = callTool('boxel_list_workspaces', {}).then(
      function (answer) {
        set(
          'modelOnlyToolCall',
          answer.result && answer.result.isError ? 'refused' : 'works',
          textOf(answer.result),
        );
      },
      function (e) {
        set('modelOnlyToolCall', e.rpc ? 'refused' : 'error', messageOf(e));
      },
    );
    var context = request('ui/update-model-context', {
      content: [{ type: 'text', text: 'The Boxel probe marker is ' + marker + '.' }],
      structuredContent: { boxelProbeMarker: marker },
    }).then(
      function () {
        set('updateModelContext', 'works');
      },
      function (e) {
        set('updateModelContext', e.rpc ? 'refused' : 'error', messageOf(e));
      },
    );
    return Promise.all([modelOnly, context]);
  }

  // ---- The steps a tester does by hand ----

  function displayMode(field, mode) {
    return request('ui/request-display-mode', { mode: mode }).then(function (answer) {
      var got = answer.result && answer.result.mode;
      if (field) {
        set(field, got === mode ? 'works' : 'refused', 'now ' + got);
      }
    });
  }
  // A navigation that works replaces the page, so only one that didn't is
  // recorded.
  function stillHere(field) {
    return delay(3000).then(function () {
      set(field, 'refused', 'the page was still here 3 s later');
      return sendManual();
    });
  }
  var MANUAL = {
    openLink: function () {
      return request('ui/open-link', { url: config.realmServerURL }, 60000).then(
        function (answer) {
          set('openLink', answer.result && answer.result.isError ? 'refused' : 'works');
        },
      );
    },
    openWindow: function () {
      var opened = window.open(config.realmServerURL, '_blank');
      set('openWindow', opened ? 'works' : 'refused');
    },
    uiMessage: function () {
      return request(
        'ui/message',
        {
          role: 'user',
          content: [{ type: 'text', text: 'The Boxel probe page sent this message.' }],
        },
        60000,
      ).then(function (answer) {
        set('uiMessage', answer.result && answer.result.isError ? 'refused' : 'works');
      });
    },
    fullscreen: function () {
      return displayMode('fullscreen', 'fullscreen');
    },
    pip: function () {
      return displayMode('pip', 'pip');
    },
    inline: function () {
      return displayMode(undefined, 'inline');
    },
    navigateSelf: function () {
      location.href = config.realmServerURL;
      return stillHere('navigateSelf');
    },
    navigateTop: function () {
      window.top.location.href = config.realmServerURL;
      return stillHere('navigateTop');
    },
  };
  var MANUAL_FIELDS = {
    openLink: 'openLink',
    openWindow: 'openWindow',
    uiMessage: 'uiMessage',
    fullscreen: 'fullscreen',
    pip: 'pip',
    navigateSelf: 'navigateSelf',
    navigateTop: 'navigateTop',
  };
  Array.prototype.forEach.call(document.querySelectorAll('[data-manual]'), function (button) {
    button.addEventListener('click', function () {
      var name = button.getAttribute('data-manual');
      Promise.resolve()
        .then(function () {
          return MANUAL[name]();
        })
        .catch(function (e) {
          if (MANUAL_FIELDS[name]) {
            set(MANUAL_FIELDS[name], e.rpc ? 'refused' : 'error', messageOf(e));
          }
        });
    });
  });
  function sendManual() {
    status('Sending updated results…');
    return record('manual').then(
      function () {
        status('Updated results sent.');
      },
      function (e) {
        status('Sending updated results failed: ' + messageOf(e));
      },
    );
  }
  document.getElementById('probe-send').addEventListener('click', sendManual);
  document.getElementById('probe-copy').addEventListener('click', function () {
    var text = copyText();
    var area = document.getElementById('probe-json');
    area.value = text;
    var copied = navigator.clipboard
      ? navigator.clipboard.writeText(text)
      : Promise.reject(new Error('no clipboard'));
    copied.catch(function () {
      area.select();
      document.execCommand('copy');
    }).then(function () {
      status('Results copied. If nothing was copied, select the JSON below and copy it.');
    });
  });

  // ---- The run ----

  set('firstScriptMs', firstScriptAt);
  set('hostAskedPageTools', 'no');
  set('openaiSession', 'no');
  render();
  var started = evalChecks();
  try {
    prepareInlineScripts();
    set('inlineScript', 'works', scriptPolicy ? 'through a Trusted Types policy' : undefined);
  } catch (e) {
    set('inlineScript', 'refused', messageOf(e.cause || e));
  }
  var state = stateChecks();
  var network = networkChecks();
  handshake()
    .then(function (connected) {
      var ping = connected
        ? callTool('boxel_probe_record', { phase: 'ping', probeApi: config.probeApi }).then(
            function (answer) {
              set('recordRoundTripMs', answer.ms);
            },
            function (e) {
              details.recordRoundTripMs = messageOf(e);
            },
          )
        : Promise.resolve();
      var cards = cardURL(15000).then(cardChecks, function (e) {
        [
          'cardHtmlFetch',
          'cardStyles',
          'cardModuleFetch',
          'cardModuleDefine',
          'realmAuthPreflight',
          'realmModuleScript',
          'realmModuleImport',
        ].forEach(function (field) {
          set(field, 'not-available', messageOf(e));
        });
      });
      var tools = connected ? hostToolChecks() : Promise.resolve();
      return Promise.all([started, state, network, ping, cards, tools]);
    })
    .then(function () {
      return delay(1000);
    })
    .then(function () {
      policyChecks();
      status('Checks done. Sending results…');
      return record('results');
    })
    .then(
      function () {
        status('Checks done. Results sent.');
      },
      function (e) {
        status('Checks done. Sending results failed: ' + messageOf(e));
      },
    );
})();
`;

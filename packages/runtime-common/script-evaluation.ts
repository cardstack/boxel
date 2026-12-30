// Turning module text into running code on a page whose Content Security
// Policy forbids `eval` but allows inline scripts, as an MCP Apps widget's
// strict policy does. Each module runs as an inline <script>, which the
// browser runs synchronously while it is inserted.
//
// The app, prerender tabs and Node keep `eval`; only a page that refuses it
// uses the inline-script path.

export interface ModuleRegistration {
  dependencyList: string[];
  implementation: Function;
}

let evalAllowed: boolean | undefined;

// A page that knows its policy forbids eval sets
// `globalThis.__boxelModuleEvaluator = 'inline-script'` before any Boxel code
// runs. That skips the probe and the policy violation report it causes.
// Otherwise one `eval` probe decides for the rest of the page's life.
export function canEvaluateStrings(): boolean {
  if ((globalThis as any).__boxelModuleEvaluator === 'inline-script') {
    return false;
  }
  if (evalAllowed !== undefined) {
    return evalAllowed;
  }
  try {
    // eslint-disable-next-line no-eval -- the probe that asks whether this page allows eval
    (0, eval)('1');
    return (evalAllowed = true);
  } catch (e: any) {
    if (e?.name !== 'EvalError' || typeof document === 'undefined') {
      throw e;
    }
    return (evalAllowed = false);
  }
}

// Appended to module text so stack traces name the module. Every JavaScript
// line terminator is stripped so a crafted module URL can't end the comment
// and inject source text.
export function sourceURLComment(id: string): string {
  return '\n//# sourceURL=' + id.replace(/[\r\n\u2028\u2029]/g, '');
}

const HOOK = '__boxelLoaderHook';
let prepared = false;
let scriptNonce: string | undefined;
let scriptPolicy: { createScript(text: string): unknown } | undefined;

// Runs once. Finds a nonce, creates a Trusted Types policy if the page needs
// one, and proves an inline script actually runs. A blocked inline script is
// silent, so without this every module would fail as "did not register".
function prepareInlineScripts(): void {
  if (prepared) {
    return;
  }
  // The nonce content attribute is hidden; the IDL property is readable.
  scriptNonce =
    document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce ||
    undefined;
  let probe = () =>
    runModuleText('define("probe", [], function () {});', 'boxel-loader-probe');
  try {
    try {
      probe();
    } catch (e) {
      let trustedTypes = (globalThis as any).trustedTypes;
      if (!(e instanceof TypeError) || !trustedTypes) {
        throw e;
      }
      scriptPolicy = trustedTypes.createPolicy('boxel-loader', {
        createScript: (text: string) => text,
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

// Returns the window error event the script caused, if any. Only a syntax
// error gets that far: the wrapper in `runModuleText` catches everything
// thrown at run time.
function runInlineScript(text: string): ErrorEvent | undefined {
  let reported: ErrorEvent | undefined;
  let onError = (event: ErrorEvent) => {
    reported = event;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  let script = document.createElement('script');
  if (scriptNonce) {
    script.nonce = scriptNonce;
  }
  // Error listeners on `window` run in the order they were added, so handlers
  // the page added earlier, `window.onerror` included, still see a syntax
  // error. Transpiled modules don't reach this: the transpiler refuses
  // source that doesn't parse.
  window.addEventListener('error', onError);
  try {
    // Inside the try: under Trusted Types this assignment can throw.
    script.textContent = (
      scriptPolicy ? scriptPolicy.createScript(text) : text
    ) as string;
    document.head.appendChild(script); // an inline script runs right here, synchronously
  } finally {
    script.remove();
    window.removeEventListener('error', onError);
  }
  return reported;
}

function syntaxErrorFrom(reported: ErrorEvent, id: string): SyntaxError {
  // The engine reports a parse error against the document, not the
  // sourceURL, so name the module and position here.
  let message = String(reported.error?.message ?? reported.message).replace(
    /^.*?'appendChild' on 'Node': /,
    '',
  );
  return new SyntaxError(
    `${message} (${id}:${reported.lineno}:${reported.colno})`,
    { cause: reported.error },
  );
}

type Outcome = { registration: ModuleRegistration } | { thrown: unknown };

function runModuleText(amdSource: string, id: string): ModuleRegistration {
  let outcome: Outcome | undefined;
  let g = globalThis as any;
  let previous = g[HOOK];
  // One global with an unlikely name, only for the instant the script runs.
  g[HOOK] = {
    define(_mid: string, dependencyList: string[], implementation: Function) {
      outcome ??= { registration: { dependencyList, implementation } };
    },
    fail(e: unknown) {
      outcome = { thrown: e };
    },
  };
  let reported: ErrorEvent | undefined;
  try {
    // `define` is a parameter, not a global, so UMD code elsewhere never sees
    // it. The wrapper opens on the source's first line so stack-trace line
    // numbers match eval's. "use strict" matches the strict eval it replaces.
    reported = runInlineScript(
      `(function (define, __boxelLoaderFail) { "use strict"; try { ${amdSource}\n} catch (e) { __boxelLoaderFail(e); } })` +
        `(globalThis.${HOOK}.define, globalThis.${HOOK}.fail);` +
        sourceURLComment(id),
    );
  } finally {
    if (previous === undefined) {
      delete g[HOOK];
    } else {
      g[HOOK] = previous;
    }
  }
  if (reported) {
    throw syntaxErrorFrom(reported, id);
  }
  if (outcome && 'thrown' in outcome) {
    throw outcome.thrown;
  }
  if (!outcome) {
    throw new Error(`Module ${id} did not register itself`);
  }
  return outcome.registration;
}

// The loader's evaluator on pages that refuse eval.
export function evaluateModuleWithInlineScript(
  amdSource: string,
  id: string,
): ModuleRegistration {
  prepareInlineScripts();
  return runModuleText(amdSource, id);
}

// Turning source text into running code on a page whose Content Security
// Policy forbids `eval` and `new Function` but allows inline scripts, as the
// MCP Apps sandbox does. Each piece of text runs as an inline <script>, which
// the browser runs synchronously while it is inserted.
//
// `canEvaluateStrings()` is checked once per page. The app, prerender tabs and
// Node keep `eval`; only a page that refuses it uses the inline-script path.

export interface ModuleRegistration {
  dependencyList: string[];
  implementation: Function;
}

let evalAllowed: boolean | undefined;

// A page that knows its CSP forbids eval sets
// `globalThis.__boxelModuleEvaluator = 'inline-script'` before any Boxel code
// runs. That skips the probe and the CSP violation report it causes.
export function canEvaluateStrings(): boolean {
  if (evalAllowed !== undefined) {
    return evalAllowed;
  }
  if ((globalThis as any).__boxelModuleEvaluator === 'inline-script') {
    return (evalAllowed = false);
  }
  try {
    (0, eval)('1');
    return (evalAllowed = true);
  } catch (e: any) {
    if (e?.name !== 'EvalError' || typeof document === 'undefined') {
      throw e;
    }
    return (evalAllowed = false);
  }
}

// Strip every JS line terminator so the identifier cannot end the comment.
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
// error gets that far: the wrappers below catch everything thrown at run time.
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

type Outcome =
  | { registration: ModuleRegistration }
  | { value: unknown }
  | { thrown: unknown };

function withHook(
  run: (hook: string) => ErrorEvent | undefined,
  id: string,
): Outcome | undefined {
  let outcome: Outcome | undefined;
  let g = globalThis as any;
  let previous = g[HOOK];
  // One global with an unlikely name, only for the instant the script runs.
  g[HOOK] = {
    define(_mid: string, dependencyList: string[], implementation: Function) {
      outcome ??= { registration: { dependencyList, implementation } };
    },
    value(v: unknown) {
      outcome = { value: v };
    },
    fail(e: unknown) {
      outcome = { thrown: e };
    },
  };
  let reported: ErrorEvent | undefined;
  try {
    reported = run(HOOK);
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
  return outcome;
}

function runModuleText(amdSource: string, id: string): ModuleRegistration {
  let outcome = withHook(
    (hook) =>
      // `define` is a parameter, not a global, so UMD code elsewhere never sees
      // it. The wrapper opens on the source's first line so stack-trace line
      // numbers match eval's. "use strict" matches the strict eval it replaces.
      runInlineScript(
        `(function (define, __boxelLoaderFail) { "use strict"; try { ${amdSource}\n} catch (e) { __boxelLoaderFail(e); } })` +
          `(globalThis.${hook}.define, globalThis.${hook}.fail);` +
          sourceURLComment(id),
      ),
    id,
  );
  if (!outcome || !('registration' in outcome)) {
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

// Evaluates one JavaScript expression at global scope and returns its value,
// like `new Function('return ' + source)()`. Ember's runtime `template()`
// takes this as its `eval` option.
export function evaluateExpression(source: string): unknown {
  if (canEvaluateStrings()) {
    return new Function(`return ${source}`)();
  }
  prepareInlineScripts();
  let id = 'boxel-expression';
  let outcome = withHook(
    (hook) =>
      runInlineScript(
        `(function (__boxelValue, __boxelLoaderFail) { "use strict"; try { __boxelValue((${source}\n)); } catch (e) { __boxelLoaderFail(e); } })` +
          `(globalThis.${hook}.value, globalThis.${hook}.fail);` +
          sourceURLComment(id),
      ),
    id,
  );
  if (!outcome || !('value' in outcome)) {
    throw new Error('Expression did not produce a value');
  }
  return outcome.value;
}

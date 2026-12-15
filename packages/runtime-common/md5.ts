// md5 for Boxel code, used like a library: `import { md5 } from './md5.ts'`.
//
// `super-fast-md5` is fast because it compiles WebAssembly, and it starts that
// compile as soon as its module loads. A page whose Content Security Policy
// forbids WebAssembly (an MCP Apps widget) gets an uncaught error at load and
// then a throw from every `md5()` call. So this module never imports it
// statically: it checks once whether WebAssembly compiles, and only then
// loads `super-fast-md5`. Until that load finishes, and on pages where
// WebAssembly is refused, it hashes with the plain-JavaScript version, which
// returns the same lowercase hex.

import { md5Js } from './md5-js.ts';

type Md5 = (data: string | ArrayBufferView) => string;

let fast: Md5 | undefined;

// The 8-byte header of an empty WebAssembly module.
const EMPTY_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);

function wasmCompiles(): boolean {
  // A page that already knows its CSP forbids eval and WebAssembly says so
  // before any Boxel code runs, which skips this probe and its CSP report.
  if (
    (globalThis as { __boxelModuleEvaluator?: string })
      .__boxelModuleEvaluator === 'inline-script'
  ) {
    return false;
  }
  if (typeof WebAssembly !== 'object') {
    return false;
  }
  try {
    new WebAssembly.Module(EMPTY_WASM);
    return true;
  } catch {
    return false;
  }
}

if (wasmCompiles()) {
  import('super-fast-md5').then(
    (m) => {
      fast = m.md5 as Md5;
    },
    () => {
      // Stay on the plain-JavaScript version.
    },
  );
}

export function md5(data: string | ArrayBufferView): string {
  return fast ? fast(data) : md5Js(data);
}

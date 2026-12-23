import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { ResolverContext } from '@cardstack/runtime-common/definition-resolver/types';
import { PLATFORM_ICON_SOURCES } from '@cardstack/runtime-common/indexer-version';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import type { ModuleIR } from '@cardstack/runtime-common/module-ir/types';

const REPO_ROOT = new URL('../../../', import.meta.url);

// The source can't change while the process runs, so each module is parsed
// once. One that doesn't exist isn't kept: realm authors choose those names, so
// there is no limit to them.
const parsed = new Map<string, Promise<ModuleIR | 'missing'>>();

// The definition resolver's reader of the platform's icon modules, which it
// asks for by names it has checked: no path in one leaves the package.
export const lookupPlatformIconModuleIR: ResolverContext['lookupIconModuleIR'] =
  (specifier) => {
    let pending = parsed.get(specifier);
    if (!pending) {
      pending = readIconModule(specifier);
      parsed.set(specifier, pending);
      pending.then(
        (ir) => ir === 'missing' && parsed.delete(specifier),
        () => parsed.delete(specifier),
      );
    }
    return pending;
  };

async function readIconModule(
  specifier: string,
): Promise<ModuleIR | 'missing'> {
  let source = Object.entries(PLATFORM_ICON_SOURCES).find(([prefix]) =>
    specifier.startsWith(prefix),
  );
  if (!source) {
    return 'missing';
  }
  let [prefix, path] = source;
  let file = `${path}${specifier.slice(prefix.length)}.gts`;
  let contents: string;
  try {
    contents = await readFile(fileURLToPath(new URL(file, REPO_ROOT)), 'utf8');
  } catch (error) {
    let { code } = error as NodeJS.ErrnoException;
    // A name too long to be a file's names none.
    if (code === 'ENOENT' || code === 'ENAMETOOLONG') {
      return 'missing';
    }
    throw error;
  }
  return await parseModuleIR(`${specifier}.gts`, contents);
}

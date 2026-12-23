import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { ResolverContext } from '@cardstack/runtime-common/definition-resolver/types';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import type { ModuleIR } from '@cardstack/runtime-common/module-ir/types';

// Where the authored source of each package's icon modules is, which every
// image carries.
const SOURCES: Record<string, URL> = {
  '@cardstack/boxel-icons/': new URL(
    '../../boxel-icons/src/icons/',
    import.meta.url,
  ),
  '@cardstack/boxel-ui/': new URL('../../boxel-ui/src/', import.meta.url),
};

// The source can't change while the process runs, so each module is parsed
// once. One that doesn't exist isn't kept: realm authors choose those names, so
// there is no limit to them.
const parsed = new Map<string, Promise<ModuleIR | 'missing'>>();

// The definition resolver's reader of the platform's icon modules, which it
// asks for by names it has checked: no path in one leaves the package.
export const lookupPlatformIconModuleIR: ResolverContext['lookupIconModuleIR'] =
  (identifier) => {
    let pending = parsed.get(identifier);
    if (!pending) {
      pending = readIconModule(identifier);
      parsed.set(identifier, pending);
      pending.then(
        (ir) => ir === 'missing' && parsed.delete(identifier),
        () => parsed.delete(identifier),
      );
    }
    return pending;
  };

async function readIconModule(
  identifier: string,
): Promise<ModuleIR | 'missing'> {
  let prefix = Object.keys(SOURCES).find((p) => identifier.startsWith(p));
  if (!prefix) {
    return 'missing';
  }
  let file = `${identifier.slice(prefix.length)}.gts`;
  let source: string;
  try {
    source = await readFile(
      fileURLToPath(new URL(file, SOURCES[prefix])),
      'utf8',
    );
  } catch (error) {
    let { code } = error as NodeJS.ErrnoException;
    // A name too long to be a file's names none.
    if (code === 'ENOENT' || code === 'ENAMETOOLONG') {
      return 'missing';
    }
    throw error;
  }
  return await parseModuleIR(`${prefix}${file}`, source);
}

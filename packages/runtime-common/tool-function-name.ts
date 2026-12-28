import { simpleHash } from './utils.ts';

function friendlyModuleName(fullModuleUrl: string) {
  return fullModuleUrl
    .split('/')
    .pop()!
    .replace(/\.gts$/, '');
}

// The host tool modules were published as `@cardstack/boxel-host/commands/*`
// before the command → tool rename; both spellings resolve to the same
// modules. functionNames are minted by hashing `module#name`, so the hash
// input canonicalizes the tool-named spelling back to the pre-rename one —
// HASH INPUT ONLY, never resolution. This keeps every functionName ever
// minted byte-identical across the rename: definitions persisted in room
// state, names referenced in matrix history, and refs authored under either
// spelling all agree without any re-upload or migration. Tools that never
// had a pre-rename spelling also hash through this mapping, which is
// harmless — the mapped string is just a stable seed.
const HOST_TOOLS_MODULE_PREFIX = '@cardstack/boxel-host/tools/';
const HOST_COMMANDS_MODULE_PREFIX = '@cardstack/boxel-host/commands/';

export function moduleForFunctionNameHash(module: string): string {
  if (module.startsWith(HOST_TOOLS_MODULE_PREFIX)) {
    return `${HOST_COMMANDS_MODULE_PREFIX}${module.slice(
      HOST_TOOLS_MODULE_PREFIX.length,
    )}`;
  }
  return module;
}

// The name-construction half of buildToolFunctionName, for callers that
// already hold an absolute code ref (registered package prefixes resolve
// verbatim, so e.g. ai-bot can produce identical names without a
// VirtualNetwork).
export function buildToolFunctionNameFromResolvedRef(ref: {
  module: string;
  name: string;
}): string {
  if (!ref?.module || !ref?.name) {
    return '';
  }
  const hashed = simpleHash(
    `${moduleForFunctionNameHash(ref.module)}#${ref.name}`,
  );
  let name = ref.name === 'default' ? friendlyModuleName(ref.module) : ref.name;
  return `${name}_${hashed.slice(0, 4)}`;
}

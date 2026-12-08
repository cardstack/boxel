import { isPlainObject } from '../is-plain-object.ts';
import { parsePathPrefix } from '../path-specifier.ts';

// Where a declared create stores the cards it creates when the caller doesn't
// choose (ADR 038 §1.4): the directory a realm setting names, or `default`
// where the realm doesn't set it. Only a realm's administrators change its
// settings, so the caller never chooses this directory. A path specifier is
// literal and can't follow the setting, so a grant's paths are written against
// the directory the realm resolves.
//
// The authoring decorator and lowering both read these, so a declaration the
// decorator accepts is exactly one lowering stores.
export interface DeclaredDirectory {
  // The realm setting, read from the same map `realmConfig()` reads.
  setting: string;
  // The directory used where the realm doesn't set `setting`.
  default: string;
}

// Why `value` isn't a directory a create can store cards in, or undefined
// where it is: a path prefix that ends in `/` and that the path specifier
// accepts (ADR 037 §1.5). `/` is the realm's root. The reason is one or more
// sentences that can be shown as is.
export function createDirectoryProblem(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return `A directory is a string, and this is ${JSON.stringify(value) ?? String(value)}.`;
  }
  let parsed = parsePathPrefix(value);
  if (!parsed.ok) {
    return parsed.error.message;
  }
  if (!parsed.prefix.directory) {
    return `"${value}" names a file. A directory ends in "/".`;
  }
  return undefined;
}

// Why a declaration's `directory` can't be stored, or undefined where it can.
export function declaredDirectoryProblem(value: unknown): string | undefined {
  if (!isPlainObject(value)) {
    return '`directory` must be an object naming a realm `setting` and a `default` directory';
  }
  let unknown = Object.keys(value).filter(
    (key) => key !== 'setting' && key !== 'default',
  );
  if (unknown.length > 0) {
    return `\`directory\` takes only \`setting\` and \`default\`, and also names ${unknown
      .map((key) => `\`${key}\``)
      .join(', ')}`;
  }
  let { setting, default: fallback } = value as Record<string, unknown>;
  if (typeof setting !== 'string' || setting.trim() === '') {
    return '`directory.setting` must name the realm setting the directory is read from';
  }
  if (fallback === undefined) {
    return '`directory.default` must name the directory used where the realm does not set it';
  }
  let problem = createDirectoryProblem(fallback);
  return problem
    ? `\`directory.default\` isn't a directory a create can store cards in. ${problem}`
    : undefined;
}

export type ResolvedCreateDirectory =
  | {
      ok: true;
      // Realm-relative and decoded, as a path the realm resolves is, with no
      // trailing slash: `submissions`, or `''` for the root.
      directory: string;
      // The directory as the setting or the default spells it.
      source: string;
      // Whether the realm's setting named it, rather than the default.
      fromSetting: boolean;
    }
  | { ok: false; message: string; fromSetting: boolean };

// The directory a declared create stores its cards in, for a realm whose
// settings are `settings`. An absent setting means the default. A setting
// that is present and isn't a directory refuses the create rather than
// falling back to the default, since the administrator who set it meant some
// other directory.
export function resolveDeclaredDirectory(
  declared: DeclaredDirectory,
  settings: Record<string, unknown>,
): ResolvedCreateDirectory {
  let fromSetting = Object.prototype.hasOwnProperty.call(
    settings,
    declared.setting,
  );
  let source = fromSetting ? settings[declared.setting] : declared.default;
  let problem = createDirectoryProblem(source);
  if (problem !== undefined) {
    return {
      ok: false,
      fromSetting,
      message: fromSetting
        ? `realm setting "${declared.setting}" isn't a directory a create can store cards in. ${problem}`
        : `the default directory this create declares isn't a directory a create can store cards in. ${problem}`,
    };
  }
  let parsed = parsePathPrefix(source as string);
  // `createDirectoryProblem` accepted it, so it parses as a directory.
  let path = parsed.ok ? parsed.prefix.path : '';
  return {
    ok: true,
    directory: path.replace(/\/$/, ''),
    source: source as string,
    fromSetting,
  };
}

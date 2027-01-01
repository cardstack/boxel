// Pretui — keyboard shortcuts, parsed from one spec and spelled for each
// platform. Shared by Kbd, the menus and CommandPalette.

export type ShortcutPlatform = 'apple' | 'other';

const APPLE_GLYPH: Record<string, string> = {
  Meta: '⌘',
  Control: '⌃',
  Alt: '⌥',
  Shift: '⇧',
};
const OTHER_WORD: Record<string, string> = {
  Meta: 'Win',
  Control: 'Ctrl',
  Alt: 'Alt',
  Shift: 'Shift',
};
// Apple orders modifiers ⌃⌥⇧⌘; the rest of the world writes Ctrl+Alt+Shift.
const MOD_ORDER = ['Control', 'Alt', 'Shift', 'Meta'];
const MOD_ALIASES: Record<string, string> = {
  mod: 'Mod',
  cmd: 'Meta',
  command: 'Meta',
  meta: 'Meta',
  super: 'Meta',
  win: 'Meta',
  ctrl: 'Control',
  control: 'Control',
  alt: 'Alt',
  opt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
};
// Arrows read the same everywhere; the rest are Apple conventions.
const KEY_GLYPH_UNIVERSAL: Record<string, string> = {
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
};
const KEY_GLYPH_APPLE: Record<string, string> = {
  enter: '↩',
  return: '↩',
  backspace: '⌫',
  delete: '⌦',
  escape: '⎋',
  esc: '⎋',
  tab: '⇥',
  space: '␣',
  pageup: '⇞',
  pagedown: '⇟',
  home: '↖',
  end: '↘',
};

/** Reads the platform defensively: this module is evaluated by the indexer
 * too, where `navigator` may not be what a browser would give. */
export function detectShortcutPlatform(): ShortcutPlatform {
  if (typeof navigator === 'undefined') {
    return 'other';
  }
  let source =
    (navigator as { userAgentData?: { platform?: string } }).userAgentData
      ?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    '';
  return /mac|iphone|ipad|ipod/i.test(source) ? 'apple' : 'other';
}

export interface ParsedShortcut {
  mods: string[];
  key: string;
}

/** `'Mod+Shift+K'` → `{mods: ['Shift','Meta'], key: 'K'}`. Returns null for a
 * literal spelling (`'⌘K'`, `'F2'`), which is then passed through verbatim so
 * the pre-rebuild call sites that typed glyphs by hand keep rendering. */
export function parseShortcut(
  spec: string,
  platform: ShortcutPlatform,
): ParsedShortcut | null {
  let parts = spec
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) {
    return null;
  }
  let mods: string[] = [];
  for (let part of parts.slice(0, -1)) {
    let resolved = MOD_ALIASES[part.toLowerCase()];
    if (!resolved) {
      return null;
    }
    if (resolved === 'Mod') {
      resolved = platform === 'apple' ? 'Meta' : 'Control';
    }
    if (!mods.includes(resolved)) {
      mods.push(resolved);
    }
  }
  mods.sort((a, b) => MOD_ORDER.indexOf(a) - MOD_ORDER.indexOf(b));
  return { mods, key: parts[parts.length - 1] };
}

function keyFace(key: string, platform: ShortcutPlatform): string {
  let lower = key.toLowerCase();
  let universal = KEY_GLYPH_UNIVERSAL[lower];
  if (universal) {
    return universal;
  }
  if (platform === 'apple') {
    let glyph = KEY_GLYPH_APPLE[lower];
    if (glyph) {
      return glyph;
    }
  }
  if (lower === 'escape') {
    return 'Esc';
  }
  return key.length === 1 ? key.toUpperCase() : key;
}

/** The face of a shortcut: `⇧⌘K` on Apple platforms, `Ctrl+Shift+K` elsewhere. */
export function formatShortcut(
  spec: string | undefined,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string | undefined {
  if (!spec) {
    return undefined;
  }
  let parsed = parseShortcut(spec, platform);
  if (!parsed) {
    return keyFace(spec, platform);
  }
  let key = keyFace(parsed.key, platform);
  if (platform === 'apple') {
    return parsed.mods.map((mod) => APPLE_GLYPH[mod] ?? mod).join('') + key;
  }
  return [...parsed.mods.map((mod) => OTHER_WORD[mod] ?? mod), key].join('+');
}

/** The `aria-keyshortcuts` spelling — platform-neutral by specification, so
 * assistive tech announces "Command B" instead of reading a glyph. */
export function ariaKeyShortcuts(
  spec: string | undefined,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string | undefined {
  if (!spec) {
    return undefined;
  }
  let parsed = parseShortcut(spec, platform);
  if (!parsed) {
    return undefined;
  }
  return [...parsed.mods, parsed.key].join('+');
}

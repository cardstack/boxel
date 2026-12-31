import type { MenuItemOptions } from '@cardstack/base/card-api';
import type { MenuEntry } from '@cardstack/pretui/internal/menu';

// A card's own menu items (its `getMenuItems`) as Pret UI menu entries. A
// header item has no command, so it is left out. `checked` is not carried
// over: only a toggle or radio entry has a mark, and a card item doesn't say
// which it is.
export function cardMenuEntries(items: MenuItemOptions[]): MenuEntry[] {
  return items
    .filter((item) => !item.header)
    .map((item) => ({
      label: item.label,
      icon: item.icon,
      iconURL: item.iconURL,
      description: item.subtext || item.subtextComponent,
      meta: item.postscript,
      destructive: item.dangerous,
      disabled: item.disabled || item.inactive,
      onSelect: item.action,
    }));
}

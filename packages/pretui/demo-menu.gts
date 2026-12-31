// Pretui — demo-menu: the `MenuState` fixture and platform options the menu usage pages share.
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import CopyIcon from '@cardstack/boxel-icons/copy';
import LayoutTemplateIcon from '@cardstack/boxel-icons/layout-template';
import type { MenuEntry } from './internal/menu';
import type { ShortcutPlatform } from './internal/shortcut';

export const PLATFORM_OPTIONS = ['apple', 'other'];

const ROASTERY_ICON =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="saddlebrown"/><circle cx="8" cy="8" r="4" fill="wheat"/></svg>',
  );

/**
 * The whole taxonomy in one tree: commands with shortcuts, an ellipsis item,
 * a default (bold) item, a dynamic item that swaps while Option/Alt is held,
 * a checkmark toggle in mixed state, a radio group, a submenu, a section
 * header, a separator, and a destructive item sitting alone at the end.
 */
export class MenuState extends GlimmerComponent {
  @tracked align = 'start';
  @tracked platform: string = 'apple';
  @tracked notes: boolean | 'mixed' = 'mixed';
  @tracked grade = 'cupping';
  @tracked pinned = false;
  @tracked desk = 'roastery';
  @tracked log = '—';
  @tracked paletteOpen = false;

  setAlign = (value: string) => (this.align = value);
  setPlatform = (value: string) => (this.platform = value);
  openPalette = () => (this.paletteOpen = true);
  closePalette = () => (this.paletteOpen = false);

  get alignValue() {
    return this.align as 'start' | 'end';
  }
  get platformValue() {
    return this.platform as ShortcutPlatform;
  }

  private ran = (what: string) => () => (this.log = what);

  // Handlers live OUT of the `items` getter: an assignment lexically inside a
  // getter is a side effect in a computed, which realm lint rejects — and it
  // is the right shape anyway, since the tree is data and these are actions.
  setNotes = (next: boolean) => {
    this.notes = next;
    this.log = next ? 'Cupping notes on' : 'Cupping notes off';
  };
  setPinned = (next: boolean) => {
    this.pinned = next;
    this.log = next ? 'Pinned to desk' : 'Unpinned';
  };
  sortByCupping = () => {
    this.grade = 'cupping';
    this.log = 'Sort: cupping score';
  };
  sortByArrival = () => {
    this.grade = 'arrival';
    this.log = 'Sort: arrival date';
  };
  openRoastery = () => {
    this.desk = 'roastery';
    this.log = 'Desk: Roastery';
  };
  openArchive = () => {
    this.desk = 'archive';
    this.log = 'Desk: Archive';
  };
  sortByOrigin = () => {
    this.grade = 'origin';
    this.log = 'Sort: origin';
  };

  /** what a row can show: an icon component, an image, a second line and
   * trailing text */
  get rowItems(): MenuEntry[] {
    return [
      {
        label: 'Lot template',
        icon: LayoutTemplateIcon,
        description: 'For making a new kind of lot',
        meta: '.GTS',
        onSelect: this.ran('New lot template'),
      },
      {
        label: 'Lot record',
        icon: CopyIcon,
        description: 'For storing one lot',
        meta: '.JSON',
        onSelect: this.ran('New lot record'),
      },
      {
        kind: 'section',
        label: 'Save to',
        items: [
          {
            kind: 'radio',
            group: 'desk',
            label: 'Roastery',
            iconURL: ROASTERY_ICON,
            checked: this.desk === 'roastery',
            onSelect: this.openRoastery,
          },
          {
            kind: 'radio',
            group: 'desk',
            label: 'Archive',
            icon: 'folder',
            meta: 'READ ONLY',
            checked: this.desk === 'archive',
            onSelect: this.openArchive,
          },
        ],
      },
    ];
  }

  get items(): MenuEntry[] {
    return [
      {
        label: 'Open lot',
        kbd: 'Mod+O',
        isDefault: true,
        icon: 'rectangle-horizontal',
        onSelect: this.ran('Open lot'),
      },
      {
        label: 'Duplicate',
        kbd: 'Mod+D',
        icon: 'copy',
        // dynamic item: hold Option/Alt and this becomes "Duplicate 10×"
        alt: { label: 'Duplicate 10×', kbd: 'Mod+Alt+D' },
        onSelect: this.ran('Duplicate'),
      },
      {
        label: 'Rename',
        // the ellipsis is a promise that a dialog is coming — the component
        // appends U+2026 so no caller can type three periods instead
        needsInput: true,
        kbd: 'Enter',
        icon: 'pencil',
        onSelect: this.ran('Rename…'),
      },
      '---',
      {
        kind: 'toggle',
        label: 'Show cupping notes',
        kbd: 'Mod+Shift+N',
        checked: this.notes,
        description: 'Three of five selected lots have notes shown',
        onChange: this.setNotes,
      },
      {
        kind: 'toggle',
        label: 'Pin to desk',
        checked: this.pinned,
        onChange: this.setPinned,
      },
      '---',
      {
        kind: 'section',
        label: 'Sort by',
        items: [
          {
            kind: 'radio',
            group: 'grade',
            label: 'Cupping score',
            checked: this.grade === 'cupping',
            onSelect: this.sortByCupping,
          },
          {
            kind: 'radio',
            group: 'grade',
            label: 'Arrival date',
            checked: this.grade === 'arrival',
            onSelect: this.sortByArrival,
          },
          {
            kind: 'radio',
            group: 'grade',
            label: 'Origin',
            checked: this.grade === 'origin',
            onSelect: this.sortByOrigin,
          },
        ],
      },
      '---',
      {
        kind: 'submenu',
        label: 'Share',
        icon: 'send',
        items: [
          {
            label: 'Copy lot link',
            kbd: 'Mod+Shift+C',
            keywords: 'url permalink',
            onSelect: this.ran('Copy lot link'),
          },
          {
            label: 'Email the grower',
            needsInput: true,
            onSelect: this.ran('Email the grower…'),
          },
          '---',
          {
            kind: 'submenu',
            label: 'Export as',
            items: [
              { label: 'CSV', onSelect: this.ran('Export CSV') },
              { label: 'Contract PDF', onSelect: this.ran('Export PDF') },
            ],
          },
          {
            label: 'Publish to catalog',
            disabled: true,
            description: 'Needs a signed contract first',
          },
        ],
      },
      {
        label: 'Move to warehouse',
        kbd: 'Mod+M',
        disabled: true,
        onSelect: this.ran('Move'),
      },
      // HIG: destructive commands sit apart, below a separator, at the end —
      // never adjacent to a common command where a slip lands on them
      '---',
      {
        label: 'Withdraw lot',
        kbd: 'Mod+Backspace',
        destructive: true,
        needsInput: true,
        onSelect: this.ran('Withdraw lot…'),
      },
    ];
  }
}


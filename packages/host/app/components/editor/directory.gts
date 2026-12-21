import { registerDestructor } from '@ember/destroyable';
import { fn, concat } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import type Owner from '@ember/owner';
import Component from '@glimmer/component';

import { tracked } from '@glimmer/tracking';

import { eq } from '@cardstack/pretui/helpers';
import onClickOutside from 'ember-click-outside/modifiers/on-click-outside';
import { velcro } from 'ember-velcro';
import { TrackedArray } from 'tracked-built-ins';

import { ContextButton, Menu } from '@cardstack/boxel-ui/components';
import { MenuItem } from '@cardstack/boxel-ui/helpers';

import { DropdownArrowDown, IconTrash } from '@cardstack/boxel-ui/icons';

import type { LocalPath } from '@cardstack/runtime-common/paths';

import scrollIntoViewModifier from '@cardstack/host/modifiers/scroll-into-view';
import { directory } from '@cardstack/host/resources/directory';
import { normalizeDirPath } from '@cardstack/host/utils/normalized-dir-path';

interface Args {
  Args: {
    relativePath: string;
    realmURL: string;
    selectedFile?: LocalPath;
    openDirs?: LocalPath[];
    onFileSelected?: (entryPath: LocalPath) => void;
    onDirectorySelected?: (entryPath: LocalPath) => void;
    onDeleteFile?: (entryPath: LocalPath) => void;
    scrollPositionKey?: LocalPath;
  };
}

export default class Directory extends Component<Args> {
  <template>
    {{#each this.listing.entries key='path' as |entry|}}
      <div class='level' data-test-directory-level>
        {{#let (concat @relativePath entry.name) as |entryPath|}}
          {{#if (eq entry.kind 'file')}}
            <div
              class='file-row {{if (this.isSelectedFile entryPath) "selected"}}'
              data-test-file-row={{entryPath}}
              {{on 'contextmenu' (fn this.onFileRowContextMenu entryPath)}}
            >
              <button
                data-test-file={{entryPath}}
                data-test-file-selected={{this.isSelectedFile entryPath}}
                title={{entry.name}}
                {{on 'click' (fn this.selectFile entryPath)}}
                {{scrollIntoViewModifier
                  (this.isSelectedFile entryPath)
                  container='file-tree'
                  key=@scrollPositionKey
                }}
                class='file {{if (this.isSelectedFile entryPath) "selected"}}'
              >
                {{entry.name}}
              </button>
              {{#if @onDeleteFile}}
                <ContextButton
                  class='file-menu-trigger'
                  @icon='context-menu'
                  @size='extra-small'
                  @label='File options'
                  @variant='ghost'
                  {{on 'click' (fn this.openFileMenu entryPath)}}
                />
              {{/if}}
            </div>
          {{else}}
            <button
              data-test-directory={{entryPath}}
              title={{entry.name}}
              {{on 'click' (fn this.selectDirectory entryPath)}}
              class='directory'
            >
              <DropdownArrowDown
                class={{concat
                  'icon '
                  (if (this.isOpenDirectory entryPath) 'open' 'closed')
                }}
              />{{entry.name}}
            </button>
            {{#if (this.isOpenDirectory entryPath)}}
              <Directory
                @relativePath='{{@relativePath}}{{entry.name}}'
                @realmURL={{@realmURL}}
                @selectedFile={{if
                  @selectedFile
                  @selectedFile
                  this.selectedFile
                }}
                @openDirs={{if @openDirs @openDirs this.openDirs}}
                @onFileSelected={{this.selectFile}}
                @onDirectorySelected={{this.selectDirectory}}
                @onDeleteFile={{@onDeleteFile}}
                @scrollPositionKey={{@scrollPositionKey}}
              />
            {{/if}}
          {{/if}}
        {{/let}}
      </div>
    {{/each}}
    {{#if this.menuTriggerEl}}
      <div
        class='file-tree-context-menu'
        {{velcro this.menuTriggerEl placement='bottom-start' strategy='fixed'}}
        {{onClickOutside this.closeMenu exceptSelector='.file-menu-trigger'}}
      >
        <Menu
          class='file-tree-context-menu-list'
          @items={{this.menuItems}}
          @closeMenu={{this.closeMenu}}
        />
      </div>
    {{/if}}
    <style scoped>
      .level {
        --_directory-icon-length: 0.875rem;
        --_directory-icon-margin: var(--boxel-sp-3xs);
        --_directory-row-padding: var(--boxel-sp-3xs);

        padding-left: 0em;
      }

      .level .level {
        padding-left: 1em;
      }

      .file-row {
        display: flex;
        align-items: center;
        border-radius: var(--boxel-border-radius-xs);
      }

      .file-row:hover,
      .file-row:focus-within {
        background-color: var(--boxel-200);
      }

      .file-row.selected {
        color: var(--boxel-dark);
        background-color: var(--boxel-highlight);
      }

      .file-row .file {
        flex: 1;
        min-width: 0;
        background: transparent;
        border: 0;
        padding: var(--_directory-row-padding);
        /* a file name starts where a directory name starts after its chevron */
        padding-inline-start: calc(
          var(--_directory-row-padding) + var(--_directory-icon-length) +
            var(--_directory-icon-margin)
        );
        text-align: start;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        color: inherit;
        border-radius: var(--boxel-border-radius-xs);
      }

      .file-menu-trigger {
        flex-shrink: 0;
        visibility: hidden;
        margin-inline-end: var(--boxel-sp-3xs);
      }

      .file-row:hover .file-menu-trigger,
      .file-row:focus-within .file-menu-trigger {
        visibility: visible;
      }

      .file-tree-context-menu {
        z-index: var(--boxel-layer-floating-button);
      }

      .directory {
        border-radius: var(--boxel-border-radius-xs);
        background: transparent;
        border: 0;
        padding: var(--_directory-row-padding);
        width: 100%;
        text-align: start;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .directory:hover {
        background-color: var(--boxel-200);
      }

      /* the icon component renders the svg, outside this template's scope */
      .directory :deep(.icon) {
        width: var(--_directory-icon-length);
        height: var(--_directory-icon-length);
        margin-inline-end: var(--_directory-icon-margin);
        margin-bottom: -0.125rem;
        padding: 0 0.125rem;
      }

      /* the icon component renders the svg, outside this template's scope */
      .directory :deep(.icon.closed) {
        transform: rotate(-90deg);
      }
    </style>
  </template>

  private listing = directory(
    this,
    () => this.args.relativePath,
    () => this.args.realmURL,
  );

  @tracked private selectedFile?: LocalPath;
  @tracked private menuTriggerEl?: HTMLElement;
  private openDirs: TrackedArray<LocalPath> = new TrackedArray();
  private menuEntryPath?: LocalPath;
  constructor(owner: Owner, args: Args['Args']) {
    super(owner, args);
    registerDestructor(this, () => {
      this.menuEntryPath = undefined;
      this.menuTriggerEl = undefined;
    });
  }

  @action
  private selectFile(entryPath: LocalPath) {
    this.selectedFile = entryPath;
    this.args.onFileSelected?.(entryPath);
  }

  @action
  private selectDirectory(entryPath: LocalPath) {
    const dirPath = normalizeDirPath(entryPath);

    let index = this.openDirs.indexOf(dirPath);
    if (index !== -1) {
      this.openDirs.splice(index, 1);
    } else {
      this.openDirs.push(dirPath);
    }

    this.args.onDirectorySelected?.(dirPath);
  }

  @action
  private isSelectedFile(entryPath: LocalPath) {
    return this.args.selectedFile
      ? this.args.selectedFile === entryPath
      : this.selectedFile === entryPath;
  }

  @action
  private isOpenDirectory(entryPath: LocalPath) {
    let dirPath = normalizeDirPath(entryPath);
    let openDirs = this.args.openDirs ?? this.openDirs;

    return openDirs.includes(dirPath);
  }

  private get menuItems() {
    if (!this.menuEntryPath) {
      return [];
    }
    return [
      new MenuItem({
        label: 'Delete',
        action: () => this.deleteFileEntry(this.menuEntryPath!),
        icon: IconTrash,
        dangerous: true,
      }),
    ];
  }

  @action
  private closeMenu() {
    this.menuEntryPath = undefined;
    this.menuTriggerEl = undefined;
  }

  @action
  private openFileMenu(entryPath: LocalPath, e: MouseEvent) {
    if (!this.args.onDeleteFile) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (this.menuTriggerEl === e.currentTarget) {
      this.closeMenu();
      return;
    }
    this.menuEntryPath = entryPath;
    this.menuTriggerEl = e.currentTarget as HTMLElement;
  }

  @action
  private onFileRowContextMenu(entryPath: LocalPath, e: MouseEvent) {
    if (!this.args.onDeleteFile) {
      return;
    }
    this.openFileMenu(entryPath, e);
  }

  @action
  private deleteFileEntry(entryPath: LocalPath) {
    this.args.onDeleteFile?.(entryPath);
  }
}

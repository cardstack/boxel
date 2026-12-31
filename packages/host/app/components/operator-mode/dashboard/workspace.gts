import { concat } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { guidFor } from '@ember/object/internals';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import DotsHorizontal from '@cardstack/boxel-icons/dots';
import Globe from '@cardstack/boxel-icons/globe';
import IconX from '@cardstack/boxel-icons/x';
import { Button } from '@cardstack/pretui/components/button';
import { Chip } from '@cardstack/pretui/components/chip';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { Menu as PretMenu } from '@cardstack/pretui/components/menu';
import { Spinner } from '@cardstack/pretui/components/spinner';
import { eq, gt, or } from '@cardstack/pretui/helpers';

import perform from 'ember-concurrency/helpers/perform';
import ToElsewhere from 'ember-elsewhere/components/to-elsewhere';
import { modifier } from 'ember-modifier';
import pluralize from 'pluralize';

import { cn, cssVar } from '@cardstack/boxel-ui/helpers';
import { Star, StarFilled } from '@cardstack/boxel-ui/icons';

import type { RealmIdentifier } from '@cardstack/runtime-common';

import RealmIcon from '@cardstack/host/components/realm-icon';

import RealmURLTooltip from '@cardstack/host/components/realm-url-tooltip';
import { urlDisplayText } from '@cardstack/host/lib/realm-utils';
import {
  WorkspaceActions,
  formatUpdatedTime,
} from '@cardstack/host/lib/workspace-actions';
import focusWhenSelected from '@cardstack/host/modifiers/focus-when-selected';
import type AutomationNoticesService from '@cardstack/host/services/automation-notices';
import type WorkspacePinsService from '@cardstack/host/services/workspace-pins';

import {
  ArchiveWorkspaceModal,
  DeleteWorkspaceModal,
  DuplicateWorkspaceModal,
} from '../dashboard-modals/workspace-modals';

import { WorkspaceIconCount } from './automation-notice-count';
import HostedPill from './hosted-pill';
import ItemContainer from './item-container';
import PinnedCards from './pinned-cards';

import type { MenuEntry } from '@cardstack/pretui/internal/menu';

// A favorite is a desk: its wallpaper as a surface, with the workspace's
// pinned cards on it. A recent workspace is a tile with its wallpaper
// and, when hosted, its site's address as a chin. The rest are rows, where
// names are what you scan.
export type WorkspaceVariant = 'desk' | 'tile' | 'row';

interface Signature {
  Element: HTMLDivElement;
  Args: {
    realmIdentifier: RealmIdentifier;
    variant: WorkspaceVariant;
    isSelected?: boolean;
    // Whether the keyboard cursor is showing. The selected workspace holds
    // focus from the start, so Enter works at once, but its ring waits for
    // the keyboard.
    selectionActive?: boolean;
    navIndex?: number;
  };
}

// A Tab stop only while the element overflows, so a long text can be
// scrolled from the keyboard and a short one adds no stop. Passed the text,
// it measures again when the text changes in a box that doesn't resize.
const focusableWhenScrollable = modifier(
  (element: HTMLElement, [_text]: [string | undefined]) => {
    let update = () => {
      if (element.scrollHeight > element.clientHeight) {
        element.tabIndex = 0;
      } else {
        element.removeAttribute('tabindex');
      }
    };
    let observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => observer.disconnect();
  },
);

// A row's trailing time drops the "Updated" its position already says.
const UPDATED_PREFIX = /^Updated /;

export default class Workspace extends Component<Signature> {
  <template>
    {{#if this.workspace.loadRealmTask.isRunning}}
      {{! Still a stop in the keyboard walk, so the cursor has somewhere to
          rest while the workspace loads. }}
      <div
        class={{cn
          'workspace'
          (concat 'is-' @variant)
          'is-loading'
          is-selected=this.showSelectionRing
        }}
        tabindex='-1'
        data-nav-index={{@navIndex}}
        {{focusWhenSelected @isSelected scrollOnOpen='never'}}
        data-test-workspace-loading-indicator
      >
        <Spinner @size={{20}} aria-hidden='true' />
        <span class='boxel-sr-only'>Loading workspace</span>
      </div>
    {{else}}
      <div
        class={{cn
          'workspace'
          (concat 'is-' @variant)
          is-legacy=this.workspace.isLegacyPublished
          is-open=this.isHostDropdownOpen
          is-selected=this.showSelectionRing
        }}
        style={{cssVar
          workspace-background-image-url=this.workspace.backgroundImageURL
        }}
        data-workspace-tile
        data-nav-frame
        {{this.workspace.captureTile}}
        data-test-workspace={{this.workspace.name}}
        data-test-workspace-variant={{@variant}}
        data-test-workspace-selected={{if @isSelected this.workspace.name}}
        data-test-workspace-ring={{if
          this.showSelectionRing
          this.workspace.name
        }}
        ...attributes
      >
        {{#if this.automationNoticeCount}}
          <span
            id={{this.automationNoticeDescriptionId}}
            class='boxel-sr-only'
            data-test-workspace-automation-notices-spoken
          >{{this.automationNoticeCount}}
            {{this.automationNoticeLabel}}</span>
        {{/if}}
        {{#if this.workspace.reindexError}}
          <div class='reindex-error' role='alert' data-test-reindex-error>
            <span
              class='reindex-error-message'
              {{focusableWhenScrollable this.workspace.reindexError}}
              data-test-reindex-error-message
            >{{this.workspace.reindexError}}</span>
            <IconButton
              class='reindex-error-dismiss'
              @label='Dismiss error'
              @appearance='plain'
              @size='s'
              {{on 'click' this.workspace.clearReindexError}}
              data-test-reindex-error-dismiss
            >
              <IconX class='control-icon' width='14' height='14' />
            </IconButton>
          </div>
        {{/if}}
        {{! The URL describes the workspace rather than naming it, so it sits
            outside the button: text inside a button joins its accessible
            name. Hidden, so it's read only as that description, which
            aria-describedby still reaches. }}
        <span
          id={{this.workspace.realmURLDescriptionId}}
          class='boxel-sr-only'
          aria-hidden='true'
        >{{this.workspace.realmURLText}}</span>

        {{#if (eq @variant 'desk')}}
          {{! A desk is a surface, not one button: the name pill, the star
              and the menu are separate controls, and the bare wallpaper
              opens the workspace for a pointer. The pill carries the
              keyboard cursor. }}
          <div class='desk-surface'>
            <div
              {{! template-lint-disable no-invalid-interactive }}
              class='desk-hit'
              aria-hidden='true'
              {{on 'click' this.workspace.openWorkspace}}
            ></div>
            <div class='desk-top'>
              <RealmURLTooltip
                class='desk-pill-tooltip'
                @realmURL={{@realmIdentifier}}
                @label={{this.workspace.name}}
              >
                <button
                  type='button'
                  class='desk-pill'
                  aria-describedby={{this.descriptionIds}}
                  data-nav-index={{@navIndex}}
                  {{on 'click' this.workspace.openWorkspace}}
                  {{focusWhenSelected @isSelected scrollOnOpen='never'}}
                  data-test-workspace-button={{this.workspace.name}}
                >
                  {{! The name beside it labels the button. While an
                      automation in the workspace needs the user, the icon
                      carries the count. }}
                  <WorkspaceIconCount
                    @count={{this.automationNoticeCount}}
                    data-test-workspace-automation-notices={{if
                      this.automationNoticeCount
                      this.automationNoticeCount
                    }}
                  >
                    <RealmIcon
                      class='desk-pill-icon'
                      @realmInfo={{this.workspace.realmInfo}}
                      aria-hidden='true'
                    />
                  </WorkspaceIconCount>
                  <span
                    class='desk-pill-name'
                    data-test-workspace-name
                  >{{this.workspace.name}}</span>
                </button>
              </RealmURLTooltip>
              {{#if this.workspace.isHosted}}
                <HostedPill class='desk-live' data-test-workspace-hosted />
              {{/if}}
            </div>
            {{#if this.hasPins}}
              <PinnedCards
                class='desk-pins'
                @cardIds={{this.pinnedCardIds}}
                @realmIdentifier={{@realmIdentifier}}
                @workspaceName={{this.workspace.name}}
              />
            {{/if}}
          </div>
          <div class='desk-caption'>
            {{! Always rendered, so the counts, which load after the desk,
                fill reserved space instead of growing the caption. }}
            <div class='desk-caption-line'>
              {{! Hidden, as the button reads it in its description. }}
              <Chip
                @hue={{this.visibilityHue}}
                class='visibility-chip'
                aria-hidden='true'
                data-test-workspace-visibility
              >
                <span
                  data-test-workspace-visibility-word
                >{{this.workspace.visibility}}</span>
                <span
                  id={{this.visibilityDescriptionId}}
                  class='boxel-sr-only'
                >{{this.workspace.visibilityLabel}}</span>
              </Chip>
              <span
                class='desk-stats'
                data-test-workspace-stats={{@realmIdentifier}}
              >
                {{#each this.tileStats as |stat|}}
                  <span
                    class='desk-stat'
                    data-test-workspace-stat={{stat.label}}
                  >
                    <span>{{stat.label}}</span>
                    <span class='desk-stat-number'>{{stat.count}}</span>
                  </span>
                {{/each}}
              </span>
            </div>
            {{#if this.workspace.isHosted}}
              <div class='desk-host-line'>
                <span class='desk-host-dot' aria-hidden='true'></span>
                <span>Hosted at</span>
                {{! A link in running text, so a native one rather than a Pret
                    UI Button, which is for standalone actions. }}
                <a
                  class='desk-host-link'
                  href={{this.workspace.primarySiteURL}}
                  target='_blank'
                  rel='noopener noreferrer'
                  title={{this.workspace.primarySiteURL}}
                  data-test-desk-host-link={{@realmIdentifier}}
                ><span
                    class='desk-host-url'
                  >{{this.workspace.displaySiteURL}}</span>
                  <span aria-hidden='true'>↗</span><span class='boxel-sr-only'>
                    (opens in a new tab)</span></a>
                {{! The other sites in a menu, which stays on screen where a
                    tooltip can't. }}
                {{#if (gt this.workspace.siteURLs.length 1)}}
                  <PretMenu
                    @items={{this.extraHostMenuItems}}
                    @label='More hosted sites'
                    @open={{this.isHostDropdownOpen}}
                    @onOpenChange={{this.setHostDropdownOpen}}
                  >
                    <:trigger as |_open toggle|>
                      <Button
                        class='desk-host-more'
                        @appearance='link'
                        aria-label={{this.extraSiteLabel}}
                        {{on 'click' toggle}}
                        data-test-desk-host-more={{@realmIdentifier}}
                      >+{{this.extraSiteCount}}</Button>
                    </:trigger>
                  </PretMenu>
                {{/if}}
              </div>
            {{/if}}
          </div>
        {{else if (eq @variant 'row')}}
          {{! The row's wallpaper is decoration; its name, below, is the
              button. }}
          <span class='wallpaper row-thumb' aria-hidden='true'>
            {{! Above the row's hit area so its tooltip shows; a click on it
                still opens the workspace. }}
            <RealmURLTooltip
              class='row-icon-tooltip'
              @realmURL={{@realmIdentifier}}
              {{on 'click' this.workspace.openWorkspace}}
            >
              <WorkspaceIconCount
                @count={{this.automationNoticeCount}}
                data-test-workspace-automation-notices={{if
                  this.automationNoticeCount
                  this.automationNoticeCount
                }}
              >
                <span class='realm-icon-wrapper'>
                  <RealmIcon
                    class='workspace-realm-icon'
                    @realmInfo={{this.workspace.realmInfo}}
                  />
                </span>
              </WorkspaceIconCount>
            </RealmURLTooltip>
          </span>
        {{else}}
          <ItemContainer
            class='tile-face'
            aria-describedby={{this.descriptionIds}}
            data-nav-index={{@navIndex}}
            {{on 'click' this.workspace.openWorkspace}}
            {{focusWhenSelected @isSelected scrollOnOpen='never'}}
            data-test-workspace-button={{this.workspace.name}}
          >
            <span class='wallpaper'>
              <RealmURLTooltip @realmURL={{@realmIdentifier}}>
                <WorkspaceIconCount
                  @count={{this.automationNoticeCount}}
                  data-test-workspace-automation-notices={{if
                    this.automationNoticeCount
                    this.automationNoticeCount
                  }}
                >
                  <span class='realm-icon-wrapper'>
                    <RealmIcon
                      class='workspace-realm-icon'
                      @realmInfo={{this.workspace.realmInfo}}
                      @canAnimate={{true}}
                    />
                  </span>
                </WorkspaceIconCount>
              </RealmURLTooltip>
            </span>
          </ItemContainer>
        {{/if}}

        {{#unless this.workspace.isLegacyPublished}}
          <div
            class={{cn 'favorite-btn' is-favorited=this.workspace.isFavorited}}
          >
            {{! The star's fill already shows the state, so it takes no
              pressed tint, which would show as a gray square on the chip.
              Its tip opens into the workspace, away from the edge the star
              sits on: right from a tile's top-left corner, left from a row's
              right end. Centered, or opened the other way, it would run
              past the workspace. }}
            <IconButton
              @label='Favorite'
              @appearance='plain'
              @pressed={{this.workspace.isFavorited}}
              @pressedTint={{false}}
              @tooltip={{if
                this.workspace.isFavorited
                'Remove from Favorites'
                'Add to Favorites'
              }}
              @tooltipSide={{if (eq @variant 'row') 'left' 'right'}}
              {{on 'click' this.workspace.toggleFavorite}}
              data-test-workspace-favorite-btn={{@realmIdentifier}}
            >
              {{#if this.workspace.isFavorited}}
                <StarFilled class='control-icon' width='16' height='16' />
              {{else}}
                <Star class='control-icon' width='16' height='16' />
              {{/if}}
            </IconButton>
          </div>
        {{/unless}}
        <div class='menu-btn'>
          <PretMenu
            @items={{this.workspace.menuItems}}
            @align='end'
            @label='Options'
          >
            <:trigger as |_open toggle|>
              <IconButton
                @label='Options'
                @appearance='plain'
                {{on 'click' toggle}}
                {{this.workspace.captureMenuTrigger}}
                data-test-workspace-menu-trigger={{@realmIdentifier}}
              >
                <DotsHorizontal class='control-icon' width='16' height='16' />
              </IconButton>
            </:trigger>
            <:footer>
              {{#if this.automationNoticeCount}}
                <Chip
                  @tone='attention'
                  @appearance='soft'
                  class='menu-notice'
                  data-test-workspace-menu-automation-notices={{this.automationNoticeCount}}
                >
                  {{this.automationNoticeCount}}
                  {{this.automationNoticeLabel}}
                  in Realm Settings
                </Chip>
              {{/if}}
              {{#if
                (or this.workspace.updatedAtLabel this.workspace.createdAtLabel)
              }}
                <span
                  class='menu-footer'
                  data-test-workspace-menu-footer={{@realmIdentifier}}
                >
                  {{#if this.workspace.updatedAtLabel}}
                    <span>{{this.workspace.updatedAtLabel}}</span>
                  {{/if}}
                  {{#if this.workspace.createdAtLabel}}
                    <span>Created {{this.workspace.createdAtLabel}}</span>
                  {{/if}}
                </span>
              {{/if}}
            </:footer>
          </PretMenu>
        </div>

        {{#unless (eq @variant 'desk')}}
          {{#if this.workspace.isHosted}}
            {{! A tile wears its site's address as a chin; a row folds it
                to a globe beside the menu. }}
            <div class='host-menu'>
              <PretMenu
                class='host-menu-wrap'
                @items={{this.hostMenuItems}}
                @align='end'
                @label='Hosted sites'
                @open={{this.isHostDropdownOpen}}
                @onOpenChange={{this.setHostDropdownOpen}}
              >
                <:trigger as |_open toggle|>
                  <button
                    type='button'
                    class='host-trigger'
                    aria-label={{this.hostTriggerLabel}}
                    {{on 'click' toggle}}
                    data-test-host-trigger={{@realmIdentifier}}
                  >
                    <Globe
                      class='host-trigger-globe'
                      width='13'
                      height='13'
                      aria-hidden='true'
                    />
                    <span
                      class='host-trigger-url'
                    >{{this.workspace.displaySiteURL}}</span>
                    {{#if (gt this.workspace.siteURLs.length 1)}}
                      <span
                        class='host-trigger-more'
                      >+{{this.extraSiteCount}}</span>
                    {{/if}}
                  </button>
                </:trigger>
              </PretMenu>
            </div>
          {{/if}}

          <div class='info'>
            {{#if (eq @variant 'row')}}
              {{! The row's one button: it opens the workspace, carries the
                    keyboard cursor and stretches over the whole row. The
                    star, menu and globe sit above it. }}
              <button
                type='button'
                class='name row-open'
                aria-describedby={{this.descriptionIds}}
                data-nav-index={{@navIndex}}
                {{on 'click' this.workspace.openWorkspace}}
                {{focusWhenSelected @isSelected scrollOnOpen='never'}}
                data-test-workspace-button={{this.workspace.name}}
                data-test-workspace-name
              >{{this.workspace.name}}</button>
            {{else}}
              <span
                class='name'
                data-test-workspace-name
              >{{this.workspace.name}}</span>
            {{/if}}
            {{! Hidden, as the button reads the chip and the time in its
                description. A published copy is always public, so its tag
                stands in for who can see it. }}
            {{#if this.workspace.isLegacyPublished}}
              <Chip
                @hue='var(--boxel-lime)'
                class='legacy-chip'
                aria-hidden='true'
                data-test-workspace-legacy-published
              >
                <span
                  id={{this.visibilityDescriptionId}}
                  class='legacy-chip-label'
                >Legacy published workspace</span>
              </Chip>
            {{else}}
              <Chip
                @hue={{this.visibilityHue}}
                class='visibility-chip'
                aria-hidden='true'
                data-test-workspace-visibility
              >
                <span
                  data-test-workspace-visibility-word
                >{{this.workspace.visibility}}</span>
                <span
                  id={{this.visibilityDescriptionId}}
                  class='boxel-sr-only'
                >{{this.workspace.visibilityLabel}}</span>
              </Chip>
            {{/if}}
            {{#if this.showsUpdatedTime}}
              <span
                class='updated'
                aria-hidden='true'
                data-test-workspace-updated
              >
                <span>{{this.updatedAgoLabel}}</span>
                <span
                  id={{this.updatedDescriptionId}}
                  class='boxel-sr-only'
                >{{this.spokenUpdatedAtLabel}}</span>
              </span>
            {{/if}}
          </div>
        {{/unless}}
      </div>
      {{! Sent out of the workspace list: an open modal dialog whose
          ancestor moves leaves the top layer, and the list re-sorts
          whenever a workspace in it updates. }}
      {{#if this.workspace.showDeleteModal}}
        <ToElsewhere
          @named='modal-elsewhere'
          @send={{component
            DeleteWorkspaceModal
            realmIdentifier=@realmIdentifier
            realmInfo=this.workspace.realmInfo
            name=this.workspace.name
            realmURLText=this.workspace.realmURLText
            isLoadingSummary=this.workspace.loadDeleteSummaryTask.isRunning
            summaryText=this.workspace.deleteSummaryText
            publishedRealmURLs=this.workspace.publishedRealmURLs
            error=this.workspace.deleteError
            isDeleting=this.workspace.deleteWorkspaceTask.isRunning
            onConfirm=(perform this.workspace.deleteWorkspaceTask)
            onClose=this.workspace.closeDeleteModal
            returnFocusTarget=this.workspace.returnFocusTarget
          }}
        />
      {{/if}}
      {{#if this.workspace.showArchiveModal}}
        <ToElsewhere
          @named='modal-elsewhere'
          @send={{component
            ArchiveWorkspaceModal
            realmIdentifier=@realmIdentifier
            realmInfo=this.workspace.realmInfo
            name=this.workspace.name
            realmURLText=this.workspace.realmURLText
            error=this.workspace.archiveError
            isArchiving=this.workspace.archiveWorkspaceTask.isRunning
            onConfirm=(perform this.workspace.archiveWorkspaceTask)
            onClose=this.workspace.closeArchiveModal
            returnFocusTarget=this.workspace.returnFocusTarget
          }}
        />
      {{/if}}
      {{#if this.workspace.showDuplicateModal}}
        <ToElsewhere
          @named='modal-elsewhere'
          @send={{component
            DuplicateWorkspaceModal
            realmIdentifier=@realmIdentifier
            realmInfo=this.workspace.realmInfo
            name=this.workspace.name
            error=this.workspace.duplicateError
            isDuplicating=this.workspace.duplicateWorkspaceTask.isRunning
            progressLabel=this.workspace.duplicateProgressLabel
            onConfirm=(perform this.workspace.duplicateWorkspaceTask)
            onClose=this.workspace.closeDuplicateModal
            returnFocusTarget=this.workspace.returnFocusTarget
          }}
        />
      {{/if}}
    {{/if}}
    <style scoped>
      .workspace {
        --_workspace-control-size: var(--boxel-button-xs);
        --_workspace-control-radius: var(--boxel-border-radius-sm);
        --_workspace-control-inset: 0.5rem;
        /* Dark enough that the controls' white icons keep 3:1 contrast, and
           the site chin's address 4.5:1, over a white wallpaper. */
        --_workspace-glass: color-mix(
          in oklch,
          var(--boxel-800) 60%,
          transparent
        );
        --_workspace-glass-blur: blur(0.375rem);
        --_workspace-chin-height: 2.25rem;
        --_workspace-chip-height: 1.25rem;
        --_workspace-icon-size: 2.625rem;
        --_workspace-desk-height: 17rem;
        --_workspace-desk-radius: 1.5rem;
        --_workspace-row-tint-hover: color-mix(
          in oklch,
          var(--boxel-light) 9%,
          transparent
        );

        position: relative;
        display: flex;
        flex-direction: column;
        min-width: 0;
        /* Keeps a gap around it when the keyboard scrolls it into view. */
        scroll-margin-block: var(--boxel-sp);
        color: var(--boxel-light);
      }
      .workspace.is-loading {
        align-items: center;
        justify-content: center;
        height: var(--dashboard-tile-height);
        border-radius: var(--dashboard-tile-radius);
        background-color: var(--boxel-dark-50);
      }
      .workspace.is-loading.is-desk {
        height: var(--_workspace-desk-height);
        border-radius: var(--_workspace-desk-radius);
      }
      /* Transparent rather than none, so forced-colors mode, which drops
         the ring's box-shadow, still draws a focus outline. */
      .workspace.is-loading:focus {
        outline: 2px solid transparent;
      }
      .workspace.is-loading.is-selected,
      .workspace.is-loading:focus-visible {
        box-shadow: var(--dashboard-ring);
      }

      /* The wallpaper is its own layer, so a hover can reveal or scale it
         without moving what sits on top. */
      .wallpaper {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 100%;
        height: 100%;
        overflow: hidden;
      }
      .wallpaper::before {
        content: '';
        position: absolute;
        inset: 0;
        background-color: var(--boxel-500);
        background-image: var(--workspace-background-image-url);
        background-position: center;
        background-size: cover;
        background-repeat: no-repeat;
        transition: opacity var(--boxel-transition);
      }
      .realm-icon-wrapper {
        position: relative;
        display: flex;
        flex-shrink: 0;
        border-radius: var(--boxel-border-radius-sm);
        box-shadow: 0 0.125rem 0.375rem var(--boxel-dark-40);
      }
      .realm-icon-wrapper::after {
        content: '';
        position: absolute;
        inset: 0;
        border-radius: inherit;
        box-shadow: inset 0 0 0 1px var(--boxel-light-50);
        pointer-events: none;
      }
      .workspace-realm-icon {
        --boxel-realm-icon-size: var(--_workspace-icon-size);
        --boxel-realm-icon-border-radius: var(--boxel-border-radius-sm);
        --boxel-realm-icon-background-color: var(--boxel-light);
      }

      /* The star and the menu: glass chips over the wallpaper, shown on
         hover, on keyboard focus inside the workspace, under the cursor's
         ring, and always on a touch screen, which can't hover. A
         favorited star stays. The button fills its chip. */
      .favorite-btn,
      .menu-btn {
        --pretui-button-h: var(--_workspace-control-size);
        --pretui-button-radius: var(--_workspace-control-radius);
        position: absolute;
        top: var(--_workspace-control-inset);
        z-index: 3;
        display: flex;
        width: var(--_workspace-control-size);
        height: var(--_workspace-control-size);
        border-radius: var(--_workspace-control-radius);
        opacity: 0;
        transition:
          opacity var(--boxel-transition),
          background-color var(--boxel-transition);
      }
      .favorite-btn {
        left: var(--_workspace-control-inset);
      }
      .menu-btn {
        --pretui-menu-icon-color: var(--popover-foreground);
        right: var(--_workspace-control-inset);
      }
      .workspace.is-selected :is(.favorite-btn, .menu-btn),
      .workspace:has(:focus-visible:not([data-nav-index]))
        :is(.favorite-btn, .menu-btn),
      .menu-btn:has([aria-expanded='true']),
      .favorite-btn.is-favorited {
        opacity: 1;
        background-color: var(--_workspace-glass);
        backdrop-filter: var(--_workspace-glass-blur);
      }
      @media (hover: hover) {
        .workspace:hover :is(.favorite-btn, .menu-btn) {
          opacity: 1;
          background-color: var(--_workspace-glass);
          backdrop-filter: var(--_workspace-glass-blur);
        }
      }
      @media (hover: none) {
        .workspace :is(.favorite-btn, .menu-btn) {
          opacity: 1;
          background-color: var(--_workspace-glass);
          backdrop-filter: var(--_workspace-glass-blur);
        }
      }
      /* The icons are colored here: Pret UI's neutral button sets its own
         ink on the button, so a value inherited from the chip wouldn't
         reach them. A favorited or hovered star takes the primary color. */
      .control-icon {
        color: var(--boxel-light);
      }
      .favorite-btn.is-favorited .control-icon {
        color: var(--primary);
      }
      @media (hover: hover) {
        .workspace .favorite-btn:hover .control-icon {
          color: var(--primary);
        }
      }

      /* Who can see the workspace: a neutral chip, so it never outweighs the
         name; the dot's hue tells the visibilities apart. */
      .visibility-chip {
        flex: none;
        text-transform: capitalize;
      }
      .legacy-chip {
        max-width: 100%;
      }
      .legacy-chip-label {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      /* Desk. */
      .workspace.is-desk {
        --_workspace-control-size: 2.125rem;
        --_workspace-control-inset: var(--boxel-sp-sm);
        --_workspace-glass-blur: blur(0.5rem);
        --_workspace-control-radius: var(--boxel-border-radius);
        gap: var(--boxel-sp-xs);
      }
      .workspace.is-desk :is(.favorite-btn, .menu-btn) {
        opacity: 1;
        background-color: var(--_workspace-glass);
        backdrop-filter: var(--_workspace-glass-blur);
      }
      .desk-surface {
        position: relative;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
        height: var(--_workspace-desk-height);
        padding: var(--_workspace-control-inset);
        overflow: hidden;
        border-radius: var(--_workspace-desk-radius);
        background-color: var(--boxel-500);
        background-image: var(--workspace-background-image-url);
        background-position: center;
        background-size: cover;
        box-shadow:
          0 0.625rem 1.5rem var(--boxel-dark-10),
          inset 0 0 0 1px var(--boxel-light-25);
        transition: box-shadow var(--boxel-transition);
      }
      @media (hover: hover) {
        .workspace.is-desk:hover .desk-surface {
          box-shadow:
            0 0.875rem 2rem var(--boxel-dark-30),
            inset 0 0 0 1px var(--boxel-light-50);
        }
      }
      /* The ring shows under the keyboard cursor and on any keyboard focus,
         as when a modal hands focus back. */
      .workspace.is-desk.is-selected .desk-surface,
      .workspace.is-desk:has(.desk-pill:focus-visible) .desk-surface {
        box-shadow:
          var(--dashboard-ring),
          0 0.625rem 1.5rem var(--boxel-dark-10);
      }
      /* The bare wallpaper opens the workspace for a pointer; the keyboard
         has the name pill, so this stays out of the tab order. */
      .desk-hit {
        position: absolute;
        inset: 0;
        cursor: pointer;
      }
      .desk-top {
        position: relative;
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        min-height: var(--_workspace-control-size);
        /* Room for the star and the menu, which sit over the surface. */
        padding-inline: calc(
          var(--_workspace-control-size) + var(--boxel-sp-4xs)
        );
        pointer-events: none;
      }
      .desk-pill-tooltip {
        min-width: 0;
      }
      /* The icon sits the same inset from the pill's top, bottom and start. */
      .desk-pill {
        --_workspace-pill-icon-size: 1.5rem;
        --_workspace-pill-icon-inset: calc(
          (var(--_workspace-control-size) - var(--_workspace-pill-icon-size)) /
            2
        );
        display: inline-flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        max-width: 100%;
        height: var(--_workspace-control-size);
        padding: var(--boxel-sp-5xs) var(--boxel-sp-sm) var(--boxel-sp-5xs)
          var(--_workspace-pill-icon-inset);
        border: 0;
        border-radius: var(--boxel-border-radius);
        background-color: var(--_workspace-glass);
        backdrop-filter: var(--_workspace-glass-blur);
        color: var(--boxel-light);
        font: 600 var(--boxel-font);
        pointer-events: auto;
      }
      @media (hover: hover) {
        .desk-pill:hover {
          background-color: color-mix(
            in oklch,
            var(--boxel-800) 78%,
            transparent
          );
        }
      }
      /* The surface draws the ring; the transparent outline stands in for
         it in forced-colors mode, which drops box-shadows. */
      .desk-pill:focus-visible {
        outline: 2px solid transparent;
      }
      .desk-pill-icon {
        --boxel-realm-icon-size: var(--_workspace-pill-icon-size);
        --boxel-realm-icon-border-radius: var(--boxel-border-radius-sm);
        --boxel-realm-icon-background-color: var(--boxel-light);
        flex: none;
      }
      .desk-pill-name {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .desk-live {
        --hosted-pill-background: var(--_workspace-glass);
        margin-left: auto;
        backdrop-filter: var(--_workspace-glass-blur);
      }
      /* Behind pins the wallpaper is dimmed, not blurred: it keeps the
         workspace's colors while the cards carry the content. It follows
         the drawn collage, not the link count, so a desk whose pinned cards
         are all gone keeps its wallpaper. A hover brings a little of it
         back. */
      .desk-surface:has([data-pinned-collage])::before {
        content: '';
        position: absolute;
        inset: 0;
        background-color: var(--boxel-dark-50);
        transition: background-color var(--boxel-transition);
      }
      @media (hover: hover) {
        .workspace.is-desk:hover
          .desk-surface:has([data-pinned-collage])::before {
          background-color: var(--boxel-dark-40);
        }
      }
      .desk-pins {
        flex: 1;
      }
      .desk-caption {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-5xs);
        padding-inline: var(--boxel-sp-4xs);
        color: var(--muted-foreground);
        font: 400 var(--boxel-font-sm);
      }
      .desk-caption-line {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-5xs) var(--boxel-sp-sm);
        min-height: var(--_workspace-chip-height);
      }
      .desk-stats {
        display: inline-flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-sm);
        min-height: 1lh;
      }
      .desk-stat {
        display: inline-flex;
        gap: var(--boxel-sp-5xs);
      }
      /* Counts arrive late and change on re-index; fixed-width digits keep
         the caption from shifting. */
      .desk-stat-number {
        color: var(--foreground);
        font-weight: 600;
        font-variant-numeric: tabular-nums;
      }
      .desk-host-line {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-4xs);
        min-width: 0;
        color: var(--foreground);
        white-space: nowrap;
      }
      .desk-host-dot {
        flex: none;
        width: 0.4375rem;
        height: 0.4375rem;
        border-radius: 50%;
        background-color: var(--boxel-lime);
      }
      /* Positioned, so its screen-reader text is clipped with it instead of
         widening the page. The address truncates; the arrow always shows. */
      .desk-host-link {
        position: relative;
        display: inline-flex;
        gap: var(--boxel-sp-5xs);
        min-width: 0;
        overflow: hidden;
        color: inherit;
        font-weight: 600;
        text-underline-offset: 0.1875rem;
      }
      .desk-host-url {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      /* As tall as a line of the caption, where a Button would be taller. */
      .desk-host-more {
        --pretui-button-h: 1lh;
        flex: none;
        box-sizing: border-box;
        height: 1lh;
      }

      /* Tile: the wallpaper face, its hosted chin, then the name and who can
         see it. */
      .workspace.is-tile {
        gap: var(--boxel-sp-xs);
      }
      /* The face's frame, and the cursor's ring when it rests here. Drawn
         over the face, whose wallpaper would cover an inset shadow. */
      .workspace.is-tile::after {
        content: '';
        position: absolute;
        top: 0;
        left: 0;
        z-index: 4;
        box-sizing: border-box;
        width: 100%;
        height: var(--dashboard-tile-height);
        border: 1px solid var(--boxel-light-25);
        border-radius: var(--dashboard-tile-radius);
        pointer-events: none;
      }
      @media (hover: hover) {
        .workspace.is-tile:hover::after {
          border-color: var(--boxel-light-50);
        }
      }
      .workspace.is-tile.is-selected::after,
      .workspace.is-tile:has(.tile-face:focus-visible)::after {
        border-color: var(--boxel-highlight);
        box-shadow: 0 0 0 1px var(--boxel-highlight);
      }
      .host-menu {
        position: absolute;
        top: calc(var(--dashboard-tile-height) - var(--_workspace-chin-height));
        left: 0;
        z-index: 3;
        display: flex;
        width: 100%;
        height: var(--_workspace-chin-height);
      }
      /* Pret UI's Menu has no knob to stretch its trigger's box. */
      .host-menu-wrap,
      .host-menu :deep(.pretui-menu-trigger) {
        width: 100%;
        height: 100%;
      }
      .host-trigger {
        box-sizing: border-box;
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-2xs);
        width: 100%;
        height: 100%;
        padding: 0 var(--boxel-sp-xs) 0 var(--boxel-sp-sm);
        overflow: hidden;
        border: none;
        border-radius: 0 0 var(--dashboard-tile-radius)
          var(--dashboard-tile-radius);
        background-color: var(--_workspace-glass);
        backdrop-filter: var(--_workspace-glass-blur);
        color: var(--boxel-light);
      }
      @media (hover: hover) {
        .host-trigger:hover {
          background-color: color-mix(
            in oklch,
            var(--boxel-800) 78%,
            transparent
          );
        }
      }
      .host-trigger:focus-visible {
        outline: 2px solid var(--ring);
        outline-offset: -2px;
      }
      /* Lime is Hosted's color in every variant. */
      .host-trigger-globe {
        flex-shrink: 0;
        color: var(--boxel-lime);
      }
      .host-trigger-url {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-align: left;
        text-overflow: ellipsis;
        white-space: nowrap;
        font: 400 var(--boxel-font-xs);
      }
      .host-trigger-more {
        flex-shrink: 0;
        font: 600 var(--boxel-font-xs);
      }
      .info {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--boxel-sp-5xs);
        min-width: 0;
      }
      /* One line under every tile, so tiles keep one height and their chips
         line up across the row. */
      .name {
        display: block;
        width: 100%;
        overflow: hidden;
        font: 400 var(--boxel-font-sm);
        letter-spacing: var(--boxel-lsp);
        text-align: center;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      /* Row: a thumbnail, the name, who can see it and when it changed. */
      .workspace.is-row {
        --_workspace-control-inset: 0.375rem;
        --_workspace-control-step: calc(
          var(--_workspace-control-size) + var(--boxel-sp-4xs)
        );
        --_workspace-controls: 2;
        --_workspace-icon-size: 1.5rem;
        --_workspace-time-max-width: 6rem;
        box-sizing: border-box;
        flex-direction: row;
        align-items: center;
        gap: var(--boxel-sp-sm);
        height: var(--dashboard-row-height);
        /* The end clears the controls: the star and the menu, and on a
           hosted row the globe. */
        padding: var(--boxel-sp-xs)
          calc(
            var(--_workspace-control-inset) + var(--_workspace-controls) *
              var(--_workspace-control-step)
          )
          var(--boxel-sp-xs) var(--boxel-sp-xs);
        border-radius: var(--dashboard-tile-radius);
        background-color: var(--dashboard-row-tint);
        box-shadow: inset 0 0 0 1px var(--boxel-light-25);
        transition:
          background-color var(--boxel-transition),
          box-shadow var(--boxel-transition);
        /* Keeps the controls' stacking inside the row, so the list's fade
           covers them along with the rest of the row. */
        isolation: isolate;
      }
      .workspace.is-row:has(.host-menu) {
        --_workspace-controls: 3;
      }
      @media (hover: hover) {
        .workspace.is-row:hover {
          background-color: var(--_workspace-row-tint-hover);
          box-shadow: inset 0 0 0 1px var(--boxel-light-50);
        }
      }
      /* Over the list's scrim, so a row the cursor rests on is never hidden
         under it; the Show more toggle, later in the page at the same level,
         stays on top. */
      .workspace.is-row.is-selected,
      .workspace.is-row:has(.row-open:focus-visible) {
        z-index: 3;
        box-shadow: inset 0 0 0 2px var(--boxel-highlight);
      }
      /* So is a row whose site menu is open: it's the row being acted on. */
      .workspace.is-row.is-open {
        z-index: 3;
      }
      /* A long list of wallpapers is noise at scan distance: the row shows
         the realm's mark, and its wallpaper only while hovered. */
      .row-thumb {
        flex: none;
        width: calc(var(--dashboard-row-height) - 2 * var(--boxel-sp-xs));
        height: 100%;
        /* Concentric with the row: its radius less the row's padding. */
        border-radius: calc(var(--dashboard-tile-radius) - var(--boxel-sp-xs));
        background-color: var(--dashboard-thumb-tint);
      }
      .row-thumb::before {
        opacity: 0;
      }
      @media (hover: hover) {
        .workspace.is-row:hover .row-thumb::before {
          opacity: 1;
        }
      }
      /* Flex, so the icon sits on no text line whose descender space would
         push it off center. */
      .row-icon-tooltip {
        display: flex;
        position: relative;
        z-index: 2;
        cursor: pointer;
      }
      .is-row .info {
        flex: 1;
        align-items: flex-start;
        gap: var(--boxel-sp-4xs);
      }
      .is-row .name {
        font-weight: 600;
        text-align: left;
      }
      /* A button ignores line-clamp, so the name truncates on one line. Its
         hit area covers the row; the controls sit above it. */
      .row-open {
        padding: 0;
        border: 0;
        background-color: transparent;
        color: var(--boxel-light);
      }
      .row-open::after {
        content: '';
        position: absolute;
        inset: 0;
        z-index: 1;
        border-radius: inherit;
      }
      /* The row draws the ring; the transparent outline stands in for it in
         forced-colors mode, which drops box-shadows. */
      .row-open:focus-visible {
        outline: 2px solid transparent;
      }
      /* Under the row's hit area, so a click on it opens the workspace. */
      .updated {
        position: absolute;
        right: var(--boxel-sp-sm);
        bottom: var(--boxel-sp-xs);
        max-width: var(--_workspace-time-max-width);
        overflow: hidden;
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-2xs);
        text-align: right;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      /* The row's controls gather top-right, above the time: the menu at the
         end, the star before it and, on a hosted row, the globe before
         that. */
      .is-row .favorite-btn {
        left: auto;
        right: calc(
          var(--_workspace-control-inset) + var(--_workspace-control-step)
        );
      }
      .is-row .host-menu {
        top: var(--_workspace-control-inset);
        left: auto;
        right: calc(
          var(--_workspace-control-inset) + 2 * var(--_workspace-control-step)
        );
        width: var(--_workspace-control-size);
        height: var(--_workspace-control-size);
        opacity: 0;
        transition: opacity var(--boxel-transition);
      }
      /* With no star, the globe sits beside the menu. The tag runs on under
         the controls, where another row shows its time, so it reads whole in
         the narrowest row. */
      .workspace.is-row.is-legacy {
        --_workspace-controls: 2;
      }
      .is-row.is-legacy .host-menu {
        right: calc(
          var(--_workspace-control-inset) + var(--_workspace-control-step)
        );
      }
      .is-row .legacy-chip {
        max-width: calc(
          100% + var(--_workspace-controls) * var(--_workspace-control-step)
        );
      }
      .is-row .host-trigger {
        justify-content: center;
        padding: 0;
        border-radius: 50%;
      }
      .workspace.is-row.is-open .host-menu,
      .workspace.is-row.is-selected .host-menu,
      .is-row .host-menu:has(:focus-visible) {
        opacity: 1;
      }
      @media (hover: hover) {
        .workspace.is-row:hover .host-menu {
          opacity: 1;
        }
      }
      /* A touch screen can't hover to reveal the globe, so there it stays. */
      @media (hover: none) {
        .is-row .host-menu {
          opacity: 1;
        }
      }
      .is-row :is(.host-trigger-url, .host-trigger-more) {
        display: none;
      }

      /* Above the site menu's chin, which sits over the face too. An open
         menu's panel draws over the alert, and opens below the face, out of
         its way, when there's room. */
      .reindex-error {
        position: absolute;
        top: 0;
        left: 0;
        z-index: 6;
        box-sizing: border-box;
        display: flex;
        align-items: flex-start;
        gap: var(--boxel-sp-5xs);
        width: 100%;
        max-height: 100%;
        padding: var(--boxel-sp-2xs) var(--boxel-sp-xs);
        border-radius: var(--dashboard-tile-radius) var(--dashboard-tile-radius)
          0 0;
        background-color: var(--boxel-error-100);
        color: var(--boxel-light);
        font: 600 var(--boxel-font-xs);
      }
      /* Within the face, not over the name or caption beneath it. */
      .is-tile .reindex-error {
        max-height: var(--dashboard-tile-height);
      }
      .is-desk .reindex-error {
        max-height: var(--_workspace-desk-height);
      }
      /* The whole error shows; a long one scrolls inside the tile, under a
         dismiss button that stays put. Stretched, it takes the alert's
         clamped height. */
      .reindex-error-message {
        flex: 1;
        align-self: stretch;
        min-width: 0;
        overflow-y: auto;
        overflow-wrap: break-word;
      }
      .reindex-error-message:focus-visible {
        outline: 2px solid var(--ring);
      }
      .reindex-error-dismiss {
        flex-shrink: 0;
      }

      /* A sentence, so it wraps where a chip's one line would run past the
         menu, such as at a large text size. */
      .menu-notice {
        --pretui-chip-height: auto;
        padding-block: var(--boxel-sp-6xs);
        white-space: normal;
      }
      /* Inside the menu's footer, which draws the rule above it; under the
         automation notice count when there is one. */
      .menu-footer {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-5xs);
        color: var(--muted-foreground);
      }
      .menu-footer:not(:first-child) {
        margin-block-start: var(--boxel-sp-xs);
      }
    </style>
  </template>

  @service declare private workspacePins: WorkspacePinsService;
  @service declare private automationNotices: AutomationNoticesService;

  // How many of the user's automation notices are about automations in this
  // workspace.
  private get automationNoticeCount() {
    return this.automationNotices.countFor(this.args.realmIdentifier);
  }

  private get automationNoticeLabel() {
    return this.automationNoticeCount === 1
      ? 'automation needs attention'
      : 'automations need attention';
  }

  @tracked private isHostDropdownOpen = false;

  private workspace = new WorkspaceActions(
    this,
    () => this.args.realmIdentifier,
  );

  // Only a desk shows pins, so only a desk reads them.
  private get pinnedCardIds() {
    return this.args.variant === 'desk'
      ? this.workspacePins.cardIdsOf(this.args.realmIdentifier)
      : [];
  }

  private get visibilityDescriptionId() {
    return `${guidFor(this)}-visibility`;
  }

  private get automationNoticeDescriptionId() {
    return `${guidFor(this)}-automation-notices`;
  }

  private get updatedDescriptionId() {
    return `${guidFor(this)}-updated`;
  }

  private get showsUpdatedTime() {
    return (
      this.args.variant === 'row' &&
      !this.workspace.isLegacyPublished &&
      !!this.workspace.updatedAtLabel
    );
  }

  // What the workspace's button says after its name. The chip and the row's
  // time show short forms, so each carries its full label for this.
  private get descriptionIds() {
    let ids = [this.visibilityDescriptionId];
    if (this.showsUpdatedTime) {
      ids.push(this.updatedDescriptionId);
    }
    ids.push(this.workspace.realmURLDescriptionId);
    if (this.automationNoticeCount) {
      ids.push(this.automationNoticeDescriptionId);
    }
    return ids.join(' ');
  }

  private get showSelectionRing() {
    return Boolean(this.args.isSelected && this.args.selectionActive);
  }

  private get extraSiteCount() {
    return Math.max(this.workspace.siteURLs.length - 1, 0);
  }

  // Starts with the visible "+N", so the name contains what's on screen.
  private get extraSiteLabel() {
    return `+${this.extraSiteCount} more hosted ${pluralize('site', this.extraSiteCount)}`;
  }

  private get hostTriggerLabel() {
    return `Hosted at ${this.workspace.displaySiteURL}`;
  }

  private get hostMenuItems(): MenuEntry[] {
    return this.siteMenuItems(this.workspace.siteURLs);
  }

  // A desk links its primary site beside the "+N", so its menu holds the
  // other sites alone, as many as the "+N" says.
  private get extraHostMenuItems(): MenuEntry[] {
    return this.siteMenuItems(this.workspace.siteURLs.slice(1));
  }

  private siteMenuItems(urls: string[]): MenuEntry[] {
    return [
      {
        kind: 'section',
        label: 'Launch in new window',
        items: urls.map((url) => ({
          label: urlDisplayText(url),
          onSelect: () => this.workspace.openSite(url),
        })),
      },
    ];
  }

  @action private setHostDropdownOpen(open: boolean) {
    this.isHostDropdownOpen = open;
  }

  // Private keeps the chip's default gray dot.
  private get visibilityHue() {
    switch (this.workspace.visibility) {
      case 'public':
        return 'var(--chart-6)';
      case 'shared':
        return 'var(--chart-7)';
      default:
        return undefined;
    }
  }

  private get spokenUpdatedAtLabel() {
    let { updatedAt } = this.workspace.realmInfo;
    return updatedAt
      ? formatUpdatedTime(new Date(updatedAt), { spoken: true })
      : undefined;
  }

  private get updatedAgoLabel() {
    return this.workspace.updatedAtLabel?.replace(UPDATED_PREFIX, '');
  }

  // A desk counts its pins as well.
  private get tileStats() {
    return this.workspace.tileStatsWith([
      { label: 'Pinned', count: this.pinnedCardIds.length },
    ]);
  }

  private get hasPins() {
    return this.pinnedCardIds.length > 0;
  }
}

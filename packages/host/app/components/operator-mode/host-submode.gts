import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { guidFor } from '@ember/object/internals';
import { getOwner } from '@ember/owner';
import { cancel, next } from '@ember/runloop';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import ArrowsMaximize from '@cardstack/boxel-icons/arrows-maximize';
import DeviceDesktop from '@cardstack/boxel-icons/device-desktop';
import DeviceMobile from '@cardstack/boxel-icons/device-mobile';
import DeviceTablet from '@cardstack/boxel-icons/device-tablet';
import Globe from '@cardstack/boxel-icons/globe';
import Refresh from '@cardstack/boxel-icons/refresh';
import User from '@cardstack/boxel-icons/user';
import World from '@cardstack/boxel-icons/world';
import { SegmentedControl } from '@cardstack/pretui/components/segmented-control';
import { gt } from '@cardstack/pretui/helpers';
import onClickOutside from 'ember-click-outside/modifiers/on-click-outside';

import { restartableTask } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';
import focusTrap from 'ember-focus-trap/modifiers/focus-trap';
import { modifier } from 'ember-modifier';

import { BoxelButton, Tooltip } from '@cardstack/boxel-ui/components';
import { PublishSiteIcon } from '@cardstack/boxel-ui/icons';

import { ensureTrailingSlash } from '@cardstack/runtime-common';

import DevicePreview, {
  DEVICES,
  type Device,
} from '@cardstack/host/components/operator-mode/host-submode/device-preview';
import OpenSitePopover from '@cardstack/host/components/operator-mode/host-submode/open-site-popover';
import PublishingRealmPopover from '@cardstack/host/components/operator-mode/host-submode/publishing-realm-popover';
import HostURLManager from '@cardstack/host/components/operator-mode/host-url-manager';
import PublishRealmModal from '@cardstack/host/components/operator-mode/publish-realm-modal';
import ENV from '@cardstack/host/config/environment';
import {
  ifConnected,
  modalFocusTrapOptions,
} from '@cardstack/host/lib/modal-focus-trap';
import { loadHostURLs } from '@cardstack/host/resources/host-urls';

import type HostModeService from '@cardstack/host/services/host-mode-service';
import type HostURLService from '@cardstack/host/services/host-url-service';
import type MessageService from '@cardstack/host/services/message-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type StoreService from '@cardstack/host/services/store';
import type ToolService from '@cardstack/host/services/tool-service';
import PublishRealmTool from '@cardstack/host/tools/publish-realm';
import UnpublishRealmTool from '@cardstack/host/tools/unpublish-realm';

import type { SearchResultKind } from '@cardstack/host/utils/search/types';

import SubmodeLayout from './submode-layout';

import type { PublishError } from './publish-realm-modal';

interface HostSubmodeSignature {
  Element: HTMLElement;
  Args: {};
}

// Fill draws the page across the whole pane; a device draws it in a frame
// of that device's size.
type PreviewSize = 'fill' | Device;

const PREVIEW_SIZES = [
  { value: 'fill', label: 'Fill the pane', icon: ArrowsMaximize },
  { value: 'phone', label: DEVICES.phone.label, icon: DeviceMobile },
  { value: 'tablet', label: DEVICES.tablet.label, icon: DeviceTablet },
  { value: 'desktop', label: DEVICES.desktop.label, icon: DeviceDesktop },
];

// Whose view the preview shows: the author's own, or a visitor's who isn't
// signed in.
type Viewer = 'author' | 'visitor';

const VIEWERS = [
  { value: 'author', label: 'You', icon: User },
  { value: 'visitor', label: 'Visitor', icon: World },
];

export default class HostSubmode extends Component<HostSubmodeSignature> {
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private store: StoreService;
  @service declare private realm: RealmService;
  @service declare private hostModeService: HostModeService;
  @service declare private toolService: ToolService;
  @service declare private hostUrlService: HostURLService;
  @service declare private messageService: MessageService;

  @tracked isPublishingRealmPopoverOpen = false;
  @tracked isOpenSitePopoverOpen = false;
  @tracked private previewSize: PreviewSize = 'fill';
  @tracked private viewer: Viewer = 'author';
  // Counts the changes to who may read the realm, which send no event.
  @tracked private accessChanges = 0;
  // Counts the realm's index passes since host submode opened.
  @tracked private realmChanges = 0;

  private setPreviewSize = (size: string) => {
    this.previewSize = size as PreviewSize;
  };

  // How far the top bar has folded its preview pickers to fit the window:
  // 0 shows both, 1 shows the viewer picker as icons (its labels kept as
  // the radios' names), 2 also hides the size picker, and 3 also hides the
  // viewer picker. 3 is only taken while previewing as the author, so a
  // visitor's view can always be left.
  @tracked private barFold = 0;

  private get viewerDisplay() {
    return this.barFold >= 1 ? 'icon' : 'text';
  }

  // Folds the pickers one step at a time while the bar's last control is
  // cut off, and unfolds a step once there is room for what it hid. The
  // room a step saved is measured as it is taken, since the bar's other
  // controls, such as Open Site, come and go.
  private fitBar = modifier((element: HTMLElement, [viewer]: [Viewer]) => {
    let bar = element.parentElement;
    if (!bar) {
      return;
    }
    let maxFold = viewer === 'author' ? 3 : 2;
    let saved: number[] = [];
    let pending: { fold: number; slack: number } | undefined;
    let timer: ReturnType<typeof next> | undefined;
    // The room left on the bar. Counted from the controls' widths, since
    // the last one is pushed to the end by an auto margin.
    let slackOf = (bar: HTMLElement) => {
      let style = getComputedStyle(bar);
      let room =
        bar.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      let gap = parseFloat(style.columnGap) || 0;
      let shown = Array.from(bar.children).filter(
        (child) => child.getBoundingClientRect().width > 0,
      );
      for (let child of shown) {
        room -= child.getBoundingClientRect().width;
      }
      return room - gap * Math.max(0, shown.length - 1);
    };
    let check = () => {
      timer = undefined;
      let slack = slackOf(bar!);
      if (pending) {
        saved[pending.fold] = slack - pending.slack;
        pending = undefined;
      }
      let fold = this.barFold;
      if (fold > maxFold) {
        this.barFold = maxFold;
      } else if (slack < 0 && fold < maxFold) {
        pending = { fold: fold + 1, slack };
        this.barFold = fold + 1;
      } else if (
        fold > 0 &&
        saved[fold] !== undefined &&
        slack >= saved[fold]
      ) {
        this.barFold = fold - 1;
      } else {
        return;
      }
      queue();
    };
    // Checks in the next run loop, once the bar has drawn the fold it just
    // took.
    let queue = () => {
      timer ??= next(check);
    };
    // The observer checks once as it starts, after this render.
    let observer = new ResizeObserver(queue);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      if (timer) {
        cancel(timer);
      }
    };
  });

  private setViewer = (viewer: string) => {
    this.viewer = viewer as Viewer;
  };

  private get previewsAsVisitor() {
    return this.viewer === 'visitor';
  }

  // Changes whenever what a visitor may see could have changed in a way the
  // realm sends no event for: its host URLs, or the Host URLs dialog
  // closing, which covers a change to who may read the realm. An index pass
  // (a policy or realm.json edit is in force only once the realm has indexed
  // it) draws every frame again through `realmChanges`.
  private get visitorAccessKey() {
    let hostURLs = this.realmURL
      ? this.hostUrlService
          .hostURLsFor(this.realmURL)
          .map(({ url }) => url)
          .sort()
          .join(' ')
      : '';
    return `${this.accessChanges} ${hostURLs}`;
  }

  // The page in the frame doesn't start the Matrix client, so it hears none
  // of the realm's events and would keep showing a card as it was when the
  // frame loaded. The preview draws the page again after each index pass
  // instead, so an edit made elsewhere shows in it.
  private watchRealm = modifier(
    (_element: HTMLElement, [realmURL]: [string | undefined]) => {
      if (!realmURL) {
        return;
      }
      return this.messageService.subscribe(realmURL, (event) => {
        if (
          event.eventName === 'index' &&
          (event.indexType === 'incremental' || event.indexType === 'full')
        ) {
          this.realmChanges++;
        }
      });
    },
  );

  // Cards opened in the preview become the trail, so publishing and Open
  // Site start from the page the person is on.
  private followPreview = (primaryCardId: string | null, stack: string[]) => {
    this.operatorModeStateService.setHostModeTrail(primaryCardId, stack);
  };

  @action
  openPublishRealmModal() {
    // A popover left open during a publish started elsewhere doesn't come
    // back with this one.
    this.isPublishingRealmPopoverOpen = false;
    this.hostModeService.publishDialogRealm = ensureTrailingSlash(
      this.realmURL,
    );
  }

  @action
  closePublishRealmModal() {
    this.editedSites = undefined;
    this.hostModeService.publishDialogRealm = undefined;
    this.accessChanges++;
  }

  get isPublishRealmModalOpen() {
    return (
      this.hostModeService.publishDialogRealm ===
      ensureTrailingSlash(this.realmURL)
    );
  }

  // Leaving host mode closes the dialog, so it doesn't come back open later.
  willDestroy() {
    super.willDestroy();
    this.hostModeService.publishDialogRealm = undefined;
  }

  private publishDialogId = guidFor(this);

  private get publishDialogRealms() {
    return [this.realmURL];
  }

  // The visible title asks "Where to?"; the name says what is published.
  private get publishDialogLabel() {
    return `Publish ${this.realmName}`;
  }

  private get realmName() {
    return this.realm.info(this.realmURL).name;
  }

  // The publish button, which becomes a "Publishing…" button while a publish
  // runs, so focus goes back to whichever is on screen when the dialog closes.
  private publishButton: HTMLElement | undefined;
  private capturePublishButton = modifier((element: HTMLElement) => {
    this.publishButton = element;
  });

  private publishFocusTarget = () => ifConnected(this.publishButton);

  private get publishFocusTrapOptions() {
    return modalFocusTrapOptions(this.publishDialogId, {
      onClose: this.closePublishRealmModal,
      returnFocusTarget: this.publishFocusTarget,
    });
  }

  @action
  togglePublishingRealmPopover() {
    this.isPublishingRealmPopoverOpen = !this.isPublishingRealmPopoverOpen;
  }

  @action
  closeOpenSitePopover() {
    this.isOpenSitePopoverOpen = false;
  }

  get realmURL() {
    return this.hostModeService.realmURL;
  }

  // Host Mode v2: the dialog manages the realm's host URLs. A host URL serves
  // the realm live, so there is no publish to wait for.
  get isHostModeV2() {
    return Boolean(ENV.featureFlags?.hostModeV2);
  }

  get isPublishing() {
    return !this.isHostModeV2 && this.realm.isPublishing(this.realmURL);
  }

  // The unpublish command reports a failure in its result rather than
  // throwing, so the failure is thrown here for the host URL manager to show.
  removeV1Site = async (publishedRealmURL: string) => {
    let result = await this.handleUnpublish.perform(publishedRealmURL);
    if (result?.status === 'error') {
      throw new Error(result.error || `Could not remove ${publishedRealmURL}`);
    }
  };

  // Shown on request while a publish runs, and gone with the publish,
  // whether it succeeds or fails.
  get showsPublishingRealmPopover() {
    return this.isPublishingRealmPopoverOpen && this.isPublishing;
  }

  get hasPublishedSites() {
    return this.hostModeService.publishedRealmURLs.length > 0;
  }

  get publishedRealmURLs() {
    return this.hostModeService.publishedRealmURLs;
  }

  // Reads the host URLs of the realm the Open Site button opens, when there
  // is one (`HostModeService.openSiteRealmURL`).
  private hostURLs = loadHostURLs(
    this,
    getOwner(this)!,
    () => this.hostModeService.openSiteRealmURL,
  );

  // The button shows when there is a site to open: a host URL, or a site
  // published with v1. The resource starts the read of the host URLs when it
  // is first used, and `openSiteHostURLs` decides which of them the button
  // opens.
  get showsOpenSiteButton() {
    let hasHostURLs =
      this.hostURLs.hostURLs.length > 0 &&
      this.hostModeService.openSiteHostURLs.length > 0;
    return hasHostURLs || this.hasPublishedSites;
  }

  // With no card open, Host mode falls back to a default realm, such as the
  // user's personal workspace. The host URL manager would then act on a
  // realm the user isn't looking at, so it waits for a card.
  get needsCardForHostURLs() {
    return (
      this.isHostModeV2 && !this.operatorModeStateService.hostModePrimaryCard
    );
  }

  get publishButtonLabel() {
    // With Host Mode v2 the realm is mounted at host URLs, not published, so
    // the button names the dialog it opens.
    if (this.isHostModeV2) {
      return 'Host URLs';
    }
    return this.hasPublishedSites ? 'Republish Site' : 'Publish Site';
  }

  // The sites the last publish left alone because someone edited them after
  // they were last published, and the realm it published. The dialog of that
  // realm asks before replacing those edits.
  @tracked private editedSites:
    | { realmURL: string; urls: string[] }
    | undefined;

  private get editedSiteURLs(): string[] {
    return this.editedSites?.realmURL === this.realmURL
      ? this.editedSites.urls
      : [];
  }

  private handlePublishTask = restartableTask(
    async (publishedRealmURLs: string[], overwriteEdits: boolean) => {
      let realmURL = this.realmURL;
      this.editedSites = undefined;
      try {
        // Publish through the same command exposed to boxel-cli so the UI and
        // headless callers share one path. The modal already enforces the
        // publishability gate, so force past the command's redundant re-check.
        let command = new PublishRealmTool(this.toolService.toolContext);
        let result = await command.execute({
          realmURL,
          publishedRealmURLs,
          force: true,
          overwriteEdits,
        });

        const errors = new Map<string, string>();
        for (let target of result.results) {
          if (target.wasEdited) {
            continue;
          }
          if (
            target.status === 'error' ||
            target.status === 'published-pending'
          ) {
            errors.set(
              target.publishedRealmURL,
              target.error || 'Failed to publish to this domain',
            );
          }
        }

        this.editedSites = {
          realmURL,
          urls: result.results
            .filter(({ wasEdited }) => wasEdited)
            .map(({ publishedRealmURL }) => publishedRealmURL),
        };

        if (errors.size > 0) {
          const error = new Error(
            'Failed to publish to some domains',
          ) as PublishError;
          error.urlErrors = errors;
          throw error;
        }
      } finally {
        // The popover goes with the publish it was opened for, whether it
        // succeeds or fails.
        this.isPublishingRealmPopoverOpen = false;
      }
    },
  );

  @action
  handlePublish(publishedRealmURLs: string[]) {
    this.publish(publishedRealmURLs, false);
  }

  private replaceEdits = () => {
    this.publish(this.editedSiteURLs, true);
  };

  private publish(publishedRealmURLs: string[], overwriteEdits: boolean) {
    let promise = this.handlePublishTask.perform(
      publishedRealmURLs,
      overwriteEdits,
    );
    // Catch the error so it doesn't bubble
    // to the browser (so error reporters like Bugsnag will see it).
    // TODO: remove this after this issue (https://github.com/machty/ember-concurrency/issues/40)
    // is resolved.
    promise.catch((_error) => {});
  }

  get handlePublishError(): PublishError | null {
    return this.handlePublishTask.last?.error as PublishError | null;
  }

  handleUnpublish = restartableTask(async (publishedRealmURL: string) => {
    // Unpublish through the same command exposed to boxel-cli so the UI and
    // headless callers share one path.
    let command = new UnpublishRealmTool(this.toolService.toolContext);
    return await command.execute({
      realmURL: this.realmURL,
      publishedRealmURL,
    });
  });

  // The canonical host URL with Host Mode v2, else the last site published
  // with v1, at the card on screen.
  get defaultSiteURL(): string | undefined {
    return this.hostModeService.defaultSiteURL;
  }

  @action
  handleOpenSiteButtonClick(event: Event) {
    let mouseEvent = event as MouseEvent;
    if (mouseEvent.shiftKey) {
      mouseEvent.preventDefault();
      mouseEvent.stopPropagation();
      this.isOpenSitePopoverOpen = !this.isOpenSitePopoverOpen;
      return;
    }

    // If there's no default URL, prevent navigation and show popover
    if (!this.defaultSiteURL) {
      mouseEvent.preventDefault();
      mouseEvent.stopPropagation();
      this.isOpenSitePopoverOpen = true;
      return;
    }

    // Otherwise, let the anchor navigate naturally
    this.isOpenSitePopoverOpen = false;
  }

  // Host submode has no search of its own; the dashboard opened over it does.
  // A result opens in interact submode, as the dashboard's other cards do.
  private get onCardSelectFromSearch() {
    return this.operatorModeStateService.workspaceChooserOpened
      ? this.openSearchResultInInteract
      : undefined;
  }

  private openSearchResultInInteract = (
    cardId: string,
    kind?: SearchResultKind,
  ) => {
    this.operatorModeStateService.openCardInInteractMode(
      cardId,
      'isolated',
      kind,
    );
    this.operatorModeStateService.closeWorkspaceChooser();
  };

  <template>
    <SubmodeLayout
      class='host-submode-layout'
      @onCardSelectFromSearch={{this.onCardSelectFromSearch}}
      data-test-host-submode
    >
      <:topBar>
        <div class='publish-realm-button-container'>
          {{#if this.isPublishing}}
            <BoxelButton
              @kind='primary'
              @size='tall'
              class='publish-realm-button publishing'
              {{on 'click' this.togglePublishingRealmPopover}}
              {{this.capturePublishButton}}
              data-test-publish-realm-button
            >
              <Refresh width='22' height='22' class='publish-icon' />
              <span class='top-bar-button-label'>Publishing…</span>
            </BoxelButton>
          {{else if this.needsCardForHostURLs}}
            <Tooltip class='host-urls-tooltip'>
              <:trigger>
                <BoxelButton
                  @kind='primary'
                  @size='tall'
                  @disabled={{true}}
                  class='publish-realm-button'
                  data-test-publish-realm-button
                >
                  <PublishSiteIcon
                    width='22'
                    height='22'
                    class='publish-icon'
                  />
                  <span
                    class='top-bar-button-label'
                  >{{this.publishButtonLabel}}</span>
                </BoxelButton>
              </:trigger>
              <:content>
                <span data-test-host-urls-needs-card>
                  Open a card to manage the host URLs of its realm.
                </span>
              </:content>
            </Tooltip>
          {{else}}
            <BoxelButton
              @kind='primary'
              @size='tall'
              class='publish-realm-button'
              {{on 'click' this.openPublishRealmModal}}
              {{this.capturePublishButton}}
              data-test-publish-realm-button
            >
              <PublishSiteIcon width='22' height='22' class='publish-icon' />
              <span
                class='top-bar-button-label'
              >{{this.publishButtonLabel}}</span>
            </BoxelButton>
          {{/if}}
          {{#unless this.isHostModeV2}}
            <PublishingRealmPopover
              @isOpen={{this.showsPublishingRealmPopover}}
            />
          {{/unless}}
        </div>
        <SegmentedControl
          @label='Preview size'
          @options={{PREVIEW_SIZES}}
          @value={{this.previewSize}}
          @onValueChange={{this.setPreviewSize}}
          @display='icon'
          class='preview-control icon {{if (gt this.barFold 1) "folded"}}'
          data-test-preview-size
        />
        <SegmentedControl
          @label='Preview as'
          @options={{VIEWERS}}
          @value={{this.viewer}}
          @onValueChange={{this.setViewer}}
          @display={{this.viewerDisplay}}
          class='preview-control
            {{this.viewerDisplay}}
            {{if (gt this.barFold 2) "folded"}}'
          {{this.fitBar this.viewer}}
          data-test-preview-viewer
        />
        {{#if this.showsOpenSiteButton}}
          <div
            class='open-site-button-container'
            {{onClickOutside
              this.closeOpenSitePopover
              exceptSelector='.open-site-button'
            }}
          >
            <Tooltip class='open-site-tooltip'>
              <:trigger>
                <BoxelButton
                  @as='anchor'
                  @kind='secondary'
                  @size='tall'
                  @href={{this.defaultSiteURL}}
                  class='open-site-button'
                  target='_blank'
                  rel='noopener noreferrer'
                  {{on 'click' this.handleOpenSiteButtonClick}}
                  data-test-open-site-button
                >
                  <Globe width='22' height='22' class='globe-icon' />
                  <span class='top-bar-button-label'>Open Site</span>
                </BoxelButton>
              </:trigger>
              <:content>
                Open Site in a New Tab (Shift+Click for options)
              </:content>
            </Tooltip>
            <OpenSitePopover
              @isOpen={{this.isOpenSitePopoverOpen}}
              @hostURLs={{this.hostModeService.openSiteHostURLs}}
            />
          </div>
        {{/if}}

      </:topBar>
      <:default as |layout|>
        <DevicePreview
          @primaryCardId={{this.operatorModeStateService.hostModePrimaryCard}}
          @stack={{this.operatorModeStateService.hostModeStack}}
          @device={{this.previewSize}}
          @visitor={{this.previewsAsVisitor}}
          @visitorAccessKey={{this.visitorAccessKey}}
          @reloadKey={{this.realmChanges}}
          {{this.watchRealm this.realmURL}}
          @onNavigate={{this.followPreview}}
          @openInteractSubmode={{fn layout.updateSubmode 'interact'}}
          class='host-submode-content'
        />
      </:default>
    </SubmodeLayout>

    {{! Keyed by the realm, so another workspace gets a new dialog: it loads
        a workspace's unlisted link and domains when it's made. }}
    {{#each this.publishDialogRealms key='@identity' as |realmURL|}}
      {{#if this.isHostModeV2}}
        <HostURLManager
          @isOpen={{this.isPublishRealmModalOpen}}
          @onClose={{this.closePublishRealmModal}}
          @realmURL={{realmURL}}
          @realmName={{this.realmName}}
          @v1SiteURLs={{this.publishedRealmURLs}}
          @removeV1Site={{this.removeV1Site}}
          @returnFocusTarget={{this.publishFocusTarget}}
        />
      {{else}}
        <PublishRealmModal
          @isOpen={{this.isPublishRealmModalOpen}}
          @onClose={{this.closePublishRealmModal}}
          @handlePublish={{this.handlePublish}}
          @publishError={{this.handlePublishError}}
          @editedSiteURLs={{this.editedSiteURLs}}
          @replaceEdits={{this.replaceEdits}}
          @handleUnpublish={{perform this.handleUnpublish}}
          aria-label={{this.publishDialogLabel}}
          id={{this.publishDialogId}}
          tabindex='-1'
          {{focusTrap focusTrapOptions=this.publishFocusTrapOptions}}
        />
      {{/if}}
    {{/each}}

    <style scoped>
      .host-submode-layout {
        --host-submode-background: var(--boxel-700);
        --submode-bar-item-border-radius: var(--boxel-border-radius);
        --submode-bar-item-box-shadow: var(--boxel-deep-box-shadow);
        --submode-bar-item-outline: var(--boxel-border-flexible);
        --operator-mode-left-column: calc(
          21.5rem - var(--new-file-button-width)
        );
        background-color: var(--host-submode-background);
      }

      .host-submode {
        display: flex;
        flex-direction: column;
        height: 100%;
        width: 100%;
        background-position: center;
        background-size: cover;
      }

      .host-submode-layout
        .open-site-button-container
        + :deep(.profile-icon-badge) {
        margin-left: 0;
      }

      .host-mode-top-bar-content {
        display: flex;
        align-items: center;
        justify-content: flex-start;
        padding-left: calc(
          var(--operator-mode-left-column) + var(--submode-switcher-width) +
            var(--operator-mode-spacing)
        );
      }

      .host-submode-content {
        flex: 1;
      }

      .publish-realm-button-container {
        position: relative;
      }

      .publish-realm-button {
        --boxel-button-padding: var(--boxel-sp-2xs) var(--boxel-sp-xs);
        border: none;
        border-radius: var(--submode-bar-item-border-radius);
        box-shadow: var(--submode-bar-item-box-shadow);
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xxxs);
      }

      .publish-realm-button:focus:not(:disabled) {
        outline-offset: 1px;
      }

      .publish-icon {
        flex-shrink: 0;
      }

      .open-site-button-container {
        position: relative;
        margin-left: auto;
      }

      /* Pret UI's control on the dark bar: a dark well, the chosen
         segment a light face. */
      .preview-control {
        --inset: var(--boxel-dark);
        --card: var(--boxel-light);
        --card-foreground: var(--boxel-dark);
        --muted-foreground: var(--boxel-300);
        --border: transparent;
        --border-strong: transparent;
        --pretui-highlight-pill: var(--boxel-light);
        --pretui-seg-active-ink: var(--boxel-dark);
        /* As tall as the bar's buttons. */
        --pretui-seg-h: 2.5rem;
        --pretui-seg-px: var(--boxel-sp-xs);
        --boxel-ui-label-font-size: var(--boxel-font-size-sm);
        flex: none;
      }
      /* The icons are 1em of the label size: near the 22px icons of the
         bar's buttons. */
      .preview-control.icon {
        --boxel-ui-label-font-size: 1.125rem;
      }

      .open-site-button {
        --boxel-button-padding: var(--boxel-sp-2xs) var(--boxel-sp-xs);
        --boxel-button-color: transparent;
        --boxel-button-border: 1px solid var(--boxel-700);
        --boxel-button-text-color: var(--boxel-light);
        border-radius: var(--submode-bar-item-border-radius);
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xxxs);
      }

      .open-site-button:hover:not(:disabled) {
        --boxel-button-border: 1px solid var(--boxel-light);
      }

      .globe-icon {
        flex-shrink: 0;
        color: var(--boxel-teal);
      }

      .top-bar-button-label {
        white-space: nowrap;
      }

      /* Too narrow for labeled buttons: show icons only, keeping the label
         as the accessible name. */
      @container (width < 40rem) {
        .publish-realm-button,
        .open-site-button {
          --boxel-button-padding: 0;
          --boxel-button-min-width: var(--container-button-size);
          justify-content: center;
        }
        .top-bar-button-label {
          position: absolute;
          width: 1px;
          height: 1px;
          overflow: hidden;
          clip-path: inset(50%);
        }
      }

      .preview-control.folded {
        display: none;
      }

      .publish-realm-button.publishing {
        animation: pulse 2s infinite;
      }

      @keyframes pulse {
        0% {
          opacity: 1;
        }
        50% {
          opacity: 0.7;
        }
        100% {
          opacity: 1;
        }
      }
    </style>
  </template>
}

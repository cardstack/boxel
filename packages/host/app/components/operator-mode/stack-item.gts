import { fn } from '@ember/helper';
import { hash } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import type Owner from '@ember/owner';
import { cancel, scheduleOnce } from '@ember/runloop';
import { service } from '@ember/service';
import { isTesting } from '@embroider/macros';

import Component from '@glimmer/component';

import { tracked, cached } from '@glimmer/tracking';

import DeselectIcon from '@cardstack/boxel-icons/deselect';
import Maximize from '@cardstack/boxel-icons/maximize';
import SelectAllIcon from '@cardstack/boxel-icons/select-all';
import { modifier } from 'ember-modifier';
import { provide, consume } from 'ember-provide-consume-context';
import { motion } from 'glimmer-motion';

import pluralize from 'pluralize';
import { TrackedSet } from 'tracked-built-ins';

import {
  CardContainer,
  CardHeader,
  LoadingIndicator,
  SelectionCheckmark,
} from '@cardstack/boxel-ui/components';
import {
  MenuDivider,
  MenuItem,
  getContrastColor,
  type MenuItemOptions,
} from '@cardstack/boxel-ui/helpers';
import {
  and,
  cn,
  cssVar,
  optional,
  not,
  or,
} from '@cardstack/boxel-ui/helpers';

import { IconLink, IconTrash } from '@cardstack/boxel-ui/icons';

import type {
  SearchEntryWireQuery,
  ToolContext,
} from '@cardstack/runtime-common';
import {
  type Permissions,
  type getCard,
  type getCards,
  type getCardCollection,
  isFileDefInstance,
  cardTypeDisplayName,
  PermissionsContextName,
  RealmURLContextName,
  GetCardContextName,
  GetCardsContextName,
  GetCardCollectionContextName,
  cardTypeIcon,
  isRealmIndexCardId,
  realmURL,
  rri,
  localId as localIdSymbol,
  CardContextName,
  CardCrudFunctionsContextName,
  getMenuItems,
  baseCardRef,
} from '@cardstack/runtime-common';

import {
  stackItemTypeToStoreReadType,
  type StackItem,
  type StackItemOpening,
} from '@cardstack/host/lib/stack-item';
import { urlForRealmLookup } from '@cardstack/host/lib/utils';

import consumeContext from '../../helpers/consume-context';
import keepScrollWhileBuried from '../../modifiers/keep-scroll-while-buried';
import ElementTracker, {
  type RenderedCardForOverlayActions,
} from '../../resources/element-tracker';
import {
  getRenderableSearchEntries,
  type RenderableSearchEntry,
} from '../../resources/renderable-search-entries';
import { copyOpenableURLToClipboard } from '../../utils/clipboard';
import { REALM_INDEX_BOILERPLATE_HTML } from '../../utils/realm-index-boilerplate';
import { removeCardJsonExtension } from '../../utils/search/types';
import CardRenderer from '../card-renderer';

import ArchivedRealmState from './archived-realm-state';
import CardError from './card-error';
import DeleteModal from './delete-modal';
import { STACK_ITEM_ROLE } from './motion/stack-motion';

import OperatorModeOverlays from './operator-mode-overlays';
import FollowFocus from './stack-focus';

import type ActionFailuresService from '../../services/action-failures';
import type CardService from '../../services/card-service';
import type NetworkService from '../../services/network';
import type OperatorModeStateService from '../../services/operator-mode-state-service';
import type RealmService from '../../services/realm';
import type StoreService from '../../services/store';
import type WorkspacePinsService from '../../services/workspace-pins';
import type {
  CardContext,
  CardCrudFunctions,
  CardDef,
} from '@cardstack/base/card-api';

export interface StackItemComponentAPI {
  deselectCard: (cardId: string) => void;
}

// Grace period before fetching prerendered isolated HTML for a loading stack
// card, so cards that resolve from cache or local realms never fire an extra
// search request.
const PRERENDER_PREVIEW_DELAY_MS = 50;

function isLikelyRealmIndexUrl(cardId: string): boolean {
  try {
    let { pathname } = new URL(cardId);
    return (
      pathname.endsWith('/') ||
      pathname.endsWith('/index') ||
      pathname.endsWith('/index.json')
    );
  } catch {
    return false;
  }
}

function isHttpUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://');
}

function isRealmIndexBoilerplateHtml(html: string): boolean {
  return (
    html.trim() === REALM_INDEX_BOILERPLATE_HTML.trim() ||
    html.includes('data-boxel-realm-index')
  );
}

// A card's identity for its stack's motion region (motion/stack-motion.gts).
// An item and its clones share an opening, so a card that takes its saved id
// or moves stacks keeps its identity: the region sees it kept, not entering
// again. This module, not the state, holds the name (ADR 007 §1.1).
const participantIds = new WeakMap<StackItemOpening, string>();
let nextParticipantId = 0;
function participantIdFor(item: StackItem): string {
  let id = participantIds.get(item.opening);
  if (!id) {
    id = `stack-card-${++nextParticipantId}`;
    participantIds.set(item.opening, id);
  }
  return id;
}

interface Signature {
  Args: {
    item: StackItem;
    stackItems: StackItem[];
    index: number;
    requestDeleteCard?: (card: CardDef | URL | string) => Promise<void>;
    toolContext: ToolContext;
    close: (item: StackItem) => void;
    dismissStackedCardsAbove: (stackIndex: number) => void;
    setupStackItem: (
      model: StackItem,
      componentAPI: StackItemComponentAPI,
    ) => void;
  };
}

export type CardDefOrId = CardDef | string;

export interface StackItemRenderedCardForOverlayActions extends RenderedCardForOverlayActions {
  stackItem: StackItem;
}

export default class OperatorModeStackItem extends Component<Signature> {
  @consume(GetCardContextName) declare private getCard: getCard;
  @consume(GetCardsContextName) declare private getCards: getCards;
  @consume(GetCardCollectionContextName)
  declare private getCardCollection: getCardCollection;
  @consume(CardContextName) declare private cardContext: CardContext;
  @consume(CardCrudFunctionsContextName)
  declare private cardCrudFunctions: CardCrudFunctions;

  @service declare private actionFailures: ActionFailuresService;
  @service declare private cardService: CardService;
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realm: RealmService;
  @service declare private store: StoreService;
  @service declare private workspacePins: WorkspacePinsService;

  @tracked private selectedCards = new TrackedSet<string>();

  private normalizeCardId(cardDefOrId: CardDefOrId): string {
    if (typeof cardDefOrId === 'string') {
      return cardDefOrId;
    }
    return cardDefOrId.id ?? cardDefOrId[localIdSymbol];
  }

  @tracked private showDeleteModal = false;
  @tracked private numberOfCardsToDelete = 0;
  @tracked private isDeletingCards = false;
  @tracked private deleteError: string | undefined;
  @tracked private cardResource: ReturnType<getCard> | undefined;
  @tracked private prerenderArmedForId: string | undefined;
  private lastPreviewScrollTop = 0;
  private pendingScrollElement: Element | undefined;

  private prerenderEntries = getRenderableSearchEntries(
    this,
    () => this.prerenderQuery,
    () => 'none',
    () => false,
    () => true,
  );

  private restorePreviewScroll() {
    let element = this.pendingScrollElement;
    let target = this.lastPreviewScrollTop;
    this.pendingScrollElement = undefined;
    if (!element || target <= 0) {
      return;
    }
    this.lastPreviewScrollTop = 0;
    let scroller =
      element.scrollHeight > element.clientHeight
        ? element
        : (element.querySelector('[data-stack-item-preview]') ?? element);
    if (
      scroller.scrollTop === 0 &&
      scroller.scrollHeight > scroller.clientHeight
    ) {
      scroller.scrollTop = target;
    }
  }

  private preserveScrollOnHydration = modifier(
    (element: Element, [isLive, isPreview]: [boolean, boolean]) => {
      if (isPreview) {
        let onScroll = () => {
          this.lastPreviewScrollTop = element.scrollTop;
        };
        element.addEventListener('scroll', onScroll, { passive: true });
        return () => {
          if (element.scrollTop > 0) {
            this.lastPreviewScrollTop = element.scrollTop;
          }
          element.removeEventListener('scroll', onScroll);
        };
      }
      if (isLive && this.lastPreviewScrollTop > 0) {
        this.pendingScrollElement = element;
        let token = scheduleOnce(
          'afterRender',
          this,
          this.restorePreviewScroll,
        );
        return () => {
          cancel(token);
          this.pendingScrollElement = undefined;
        };
      }
      return undefined;
    },
  );

  private armPrerenderPreview = modifier(
    (_element: Element, [canArm, cardId]: [boolean, string]) => {
      if (!canArm) {
        return;
      }
      let timer = setTimeout(() => {
        this.prerenderArmedForId = cardId;
      }, PRERENDER_PREVIEW_DELAY_MS);
      return () => clearTimeout(timer);
    },
  );

  private get canArmPrerenderPreview(): boolean {
    if (isTesting()) {
      return false;
    }
    let { item } = this.args;
    if (
      item.format !== 'isolated' ||
      item.type !== 'card' ||
      item.useBaseTemplate ||
      this.isBuried ||
      this.cardResource?.isLoaded ||
      this.card ||
      this.cardError
    ) {
      return false;
    }
    let cardId = item.id;
    if (!isHttpUrl(cardId) || isLikelyRealmIndexUrl(cardId)) {
      return false;
    }
    if (this.store.peek(cardId) || this.store.peekError(cardId)) {
      return false;
    }
    return true;
  }

  private get prerenderQuery(): SearchEntryWireQuery | undefined {
    if (
      !this.canArmPrerenderPreview ||
      this.prerenderArmedForId !== this.args.item.id
    ) {
      return undefined;
    }
    let cardId = this.args.item.id;
    let cardUrl = cardId.endsWith('.json') ? cardId : `${cardId}.json`;
    return {
      cardUrls: [cardUrl],
      scope: 'cards',
      filter: { eq: { htmlQuery: { eq: { format: 'isolated' } } } },
      fields: { entry: ['html'] },
    };
  }

  private get prerenderedPreviewEntry(): RenderableSearchEntry | undefined {
    if (!this.canArmPrerenderPreview || !this.prerenderQuery) {
      return undefined;
    }
    let targetId = removeCardJsonExtension(this.args.item.id);
    let entry = this.prerenderEntries.entries.find(
      (candidate) => removeCardJsonExtension(candidate.id) === targetId,
    );
    if (!entry || entry.isError) {
      return undefined;
    }
    let html = entry.html?.html;
    if (!html || html.trim() === '' || isRealmIndexBoilerplateHtml(html)) {
      return undefined;
    }
    return entry;
  }

  private get hasPrerenderedPreview(): boolean {
    return Boolean(this.prerenderedPreviewEntry);
  }

  private get isLiveCardReady(): boolean {
    return (
      Boolean(this.cardResource?.isLoaded) &&
      !this.showError &&
      Boolean(this.card)
    );
  }

  private get liveCard(): CardDef | undefined {
    return this.isLiveCardReady ? this.card : undefined;
  }

  @provide(PermissionsContextName)
  get permissions(): Permissions | undefined {
    if (this.url) {
      return this.realm.permissions(this.url);
    } else if (this.card?.[realmURL]) {
      return this.realm.permissions(this.card[realmURL]?.href);
    }
    return undefined;
  }

  @provide(RealmURLContextName)
  get realmURL() {
    return this.card ? this.card[realmURL] : undefined;
  }

  cardTracker = new ElementTracker();

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.args.setupStackItem(this.args.item, {
      deselectCard: this.deselectCard,
    });
  }

  private get participantId() {
    return participantIdFor(this.args.item);
  }

  private makeCardResource = () => {
    this.cardResource = this.getCard(this, () => this.args.item.id, {
      type: stackItemTypeToStoreReadType(this.args.item.type),
    });
  };

  private get url() {
    return this.card?.id ?? this.cardError?.id;
  }

  private get codeSubmodeOffered() {
    return this.operatorModeStateService.codeSubmodeOffered(
      this.url ?? this.args.item.id,
    );
  }

  private get renderedCardsForOverlayActions(): StackItemRenderedCardForOverlayActions[] {
    return this.cardTracker
      .filter(
        [
          { format: 'data' },
          { fieldType: 'linksTo' },
          { fieldType: 'linksToMany' },
        ],
        'or',
        // the only linksTo field with isolated format is in the index card,
        // we don't want to show overlays for those cards here
        { exclude: [{ fieldType: 'linksTo', format: 'isolated' }] },
      )
      .map((entry) => ({
        ...entry,
        stackItem: this.args.item,
      }));
  }

  private get isItemFullWidth() {
    return !this.isBuried && this.isWideFormat;
  }

  // The card's place in the stacked layout. It goes to the element through
  // the motion modifier, which owns the inline style: a bound style
  // attribute would wipe a transform the engine wrote mid-flight.
  private get stackedCardStyle(): Record<string, string | number> {
    const stackItemMaxWidth = 50; // unit: rem, 800px for 16px base
    const RATIO = 1.2;
    //  top card: 800px / (1.2 ^ 0) = 800px;
    //  buried card: 800px / (1.2 ^ 1) = ~666px;
    //  next buried card: 800px / (1.2 ^ 2) = ~555px;
    const maxWidthReductionPercent = 10; // Every new card on the stack is 10% wider than the previous one (for narrow viewport)
    const numberOfCards = this.args.stackItems.length;
    const invertedIndex = numberOfCards - this.args.index - 1;
    const isLastCard = this.args.index === numberOfCards - 1;
    const isSecondLastCard = this.args.index === numberOfCards - 2;

    // Expanded mode opts out of stacked-layout sizing — let natural
    // flow size the card so .item.expanded CSS rules apply cleanly
    // without fighting inline !important overrides. Mirrors host-mode
    // pattern: parent constrains height, children inherit.
    if (this.isExpanded || this.isPhoneLayout) {
      return { zIndex: this.args.index + 1 };
    }

    let marginTopPx = 0;

    if (invertedIndex > 2) {
      marginTopPx = -5; // If there are more than 3 cards, those cards are buried behind the header
    }

    if (numberOfCards > 1) {
      if (isLastCard) {
        marginTopPx = numberOfCards === 2 ? 30 : 50;
      } else if (isSecondLastCard && numberOfCards > 2) {
        marginTopPx = 25;
      }
    }

    let maxWidthPercent = 100 - invertedIndex * maxWidthReductionPercent;
    let width = this.isItemFullWidth
      ? '100%'
      : `${stackItemMaxWidth / Math.pow(RATIO, invertedIndex)}rem`;

    // margin-top rather than padding-top, to hide scrolled content from view.
    // A change of place or size is shown by the stack's motion region, which
    // measures the card before and after the render.
    //
    // Width and height go through custom properties that the stylesheet
    // reads, not inline width and height. A move borrows the inline width
    // and height for its flight and hands back what they held when it began,
    // so a size that changed mid-flight would be lost; with them empty, the
    // stylesheet's size, read from these properties, stands when the move
    // lets go.
    return {
      '--stacked-card-height': `calc(100% - ${marginTopPx}px)`,
      '--stacked-card-width': width,
      maxWidth: `${maxWidthPercent}%`,
      zIndex: this.args.index + 1,
      marginTop: `${marginTopPx}px`,
    };
  }

  private get isBuried() {
    return this.args.index + 1 < this.args.stackItems.length;
  }

  private get isTopCard() {
    return !this.isBuried;
  }

  private get isIndexCard() {
    return isRealmIndexCardId(
      this.url ? rri(this.url) : undefined,
      this.realmURL,
      this.network.virtualNetwork,
    );
  }

  // Element ref captured by submode-layout's expanded-card-header-slot.
  // Only used when isExpanded — projects the CardHeader into the top
  // bar pill, replacing the inline card header for the expanded mode.
  // Returns null when not expanded so the inline header renders as
  // usual (and the if/else branch picks the inline path).
  private get expandedCardHeaderSlot() {
    if (!this.isExpanded) return null;
    return this.operatorModeStateService.expandedCardHeaderElement;
  }

  @provide(CardContextName)
  // @ts-ignore "context" is declared but not used
  private get context(): StackItemCardContext {
    return {
      ...this.cardContext,
      cardComponentModifier: this.cardTracker.trackElement,
    };
  }

  private closeItem = () => {
    // Clear any persisted expand intent for this item — the item is
    // about to be removed from the stack, so the entry on the
    // service map should not linger (would re-apply if a card with
    // the same id ever returned).
    this.operatorModeStateService.setStackItemExpanded(this.args.item, false);
    this.args.dismissStackedCardsAbove(this.args.index - 1);
  };

  // Per-card expanded state. Persisted on operatorModeStateService
  // (keyed by stack-item instance) so the user's expand intent survives:
  //   - When this card is buried (pushed deeper in the stack),
  //     isExpanded reads as false (we render normally), but the
  //     stored intent is preserved.
  //   - When the card pops back to the top, isExpanded reads true
  //     again from storage and the card re-expands.
  private get isExpandedIntent(): boolean {
    return this.operatorModeStateService.isStackItemExpanded(this.args.item);
  }
  private get isExpanded(): boolean {
    return this.isTopCard && this.isExpandedIntent;
  }
  // On a phone every card in the stack keeps the full-width geometry,
  // buried or not, so pushing and popping slides cards over each other
  // instead of morphing them between stacked and expanded sizes.
  private get isPhoneLayout(): boolean {
    return (
      this.operatorModeStateService.isMobileViewport && this.isExpandedIntent
    );
  }
  // A phone card under another is only seen mid-slide, looking as it
  // did on top, so cards never get the `buried` hook that strips their
  // chrome.
  private get showsAsBuried(): boolean {
    return this.isBuried && !this.isPhoneLayout;
  }
  // Phone-width cards are always expanded, so there is nothing to toggle.
  private get canToggleExpanded(): boolean {
    return this.isTopCard && !this.operatorModeStateService.isMobileViewport;
  }
  private get onToggleExpanded() {
    return this.isExpanded && this.canToggleExpanded
      ? this.toggleExpanded
      : undefined;
  }
  // The card's change of size is shown by the stack's motion region, as a
  // move of the card it measured before and after the render.
  private toggleExpanded = () => {
    if (!this.canToggleExpanded) return;
    this.operatorModeStateService.setStackItemExpanded(
      this.args.item,
      !this.isExpandedIntent,
    );
  };

  @action private toggleSelect(cardDefOrId: CardDefOrId) {
    const cardId = this.normalizeCardId(cardDefOrId);

    if (this.selectedCards.has(cardId)) {
      this.selectedCards.delete(cardId);
    } else {
      this.selectedCards.add(cardId);
    }
  }

  private clearSelections = () => {
    this.selectedCards.clear();
  };

  // Drop one card/file from the selection when it is deleted out from under
  // the grid, so the selection chip and per-row checkmark stop counting a row
  // that no longer exists. The local set keys on `normalizeCardId` (a card
  // id's `.json` extension intact), while the delete flow may hand either the
  // extensionless card id or the `.json` file id, so match on the
  // extensionless form rather than an exact string.
  private deselectCard = (cardId: string) => {
    let target = removeCardJsonExtension(cardId);
    for (let selectedId of [...this.selectedCards]) {
      if (removeCardJsonExtension(selectedId) === target) {
        this.selectedCards.delete(selectedId);
      }
    }
  };

  private selectAll = () => {
    // Get all selectable cards from the current view using cardTracker
    const availableCards = this.renderedCardsForOverlayActions.map((entry) =>
      this.normalizeCardId(entry.cardDefOrId),
    );

    // Add all available cards to the set (Set naturally handles duplicates)
    availableCards.forEach((cardId) => {
      this.selectedCards.add(cardId);
    });
  };

  private confirmAndDeleteSelected = () => {
    this.numberOfCardsToDelete = this.selectedCards.size;
    this.showDeleteModal = true;
    this.deleteError = undefined;
  };

  private cancelDelete = () => {
    this.showDeleteModal = false;
    this.numberOfCardsToDelete = 0;
    this.deleteError = undefined;
  };

  private performBulkDelete = async () => {
    this.isDeletingCards = true;
    this.deleteError = undefined;

    const selectedIds = [...this.selectedCards];
    const failedDeletes: string[] = [];
    let successfulDeletes = 0;

    try {
      // Delete cards sequentially to avoid overwhelming the server
      for (const cardId of selectedIds) {
        try {
          await this.operatorModeStateService.deleteCard(cardId);
          successfulDeletes++;

          // Remove successfully deleted card from selection
          this.selectedCards.delete(cardId);
        } catch (error) {
          console.error('Failed to delete card:', error);
          failedDeletes.push(cardId);
        }
      }

      // Handle results and show appropriate message
      if (failedDeletes.length === 0) {
        // All deletions successful
        this.showDeleteModal = false;
        this.numberOfCardsToDelete = 0;
        this.selectedCards.clear();
        console.debug(`Successfully deleted ${successfulDeletes} items`);
      } else if (successfulDeletes > 0) {
        // Partial success
        this.deleteError = `Deleted ${successfulDeletes} of ${selectedIds.length} items. ${failedDeletes.length} failed.`;
        // Keep modal open for retry option
      } else {
        // All deletions failed
        this.deleteError = `Failed to delete ${pluralize('item', selectedIds.length, true)}. Please try again.`;
      }
    } catch (error) {
      console.error('Bulk delete operation failed:', error);
      this.deleteError = 'An unexpected error occurred. Please try again.';
    } finally {
      this.isDeletingCards = false;
    }
  };

  private get utilityMenu() {
    if (this.selectedCards.size === 0) {
      return undefined;
    }

    const selectedCount = this.selectedCards.size;
    const availableCards = this.renderedCardsForOverlayActions;
    const totalAvailableCount = availableCards.length;
    const allSelected = selectedCount >= totalAvailableCount;

    const menuItems: (MenuItem | MenuDivider)[] = [];

    // Inert teal header echoing the chip's count — uses the same
    // dark-circle-with-teal-check artwork as the per-card selection chip.
    menuItems.push(
      new MenuItem({
        label: `${selectedCount} Selected`,
        action: () => {},
        icon: SelectionCheckmark,
        header: true,
      }),
    );

    // Add "Select All" option if not all cards are selected
    if (!allSelected && totalAvailableCount > selectedCount) {
      menuItems.push(
        new MenuItem({
          label: 'Select All',
          icon: SelectAllIcon,
          action: this.selectAll,
          disabled: false,
        }),
      );
    }

    // Add "Deselect All" option
    menuItems.push(
      new MenuItem({
        label: 'Deselect All',
        icon: DeselectIcon,
        action: this.clearSelections,
      }),
    );

    // Bulk delete is offered only when the user may delete every selected
    // card, the same check that gates each card's own Delete. Every id is
    // read before any answer is used, so the cards still to be asked about
    // go to the realm together rather than one per answer.
    let deletable = [...this.selectedCards].map((id) =>
      this.operatorModeStateService.canDeleteCard(id),
    );
    if (deletable.every(Boolean)) {
      menuItems.push(new MenuDivider());
      menuItems.push(
        new MenuItem({
          label: `Delete ${pluralize('item', selectedCount, true)}`,
          action: this.confirmAndDeleteSelected,
          icon: IconTrash,
          dangerous: true,
        }),
      );
    }

    return {
      selectedCount,
      menuItems,
      label: `Selection menu, ${pluralize('item', selectedCount, true)} selected`,
    };
  }

  private get cardIdentifier() {
    return this.url;
  }

  private get headerType() {
    if (this.isIndexCard) {
      return 'Workspace';
    } else if (this.card) {
      return cardTypeDisplayName(this.card);
    }
    return undefined;
  }

  private get headerTitle() {
    let cardTitle = this.card?.cardTitle;
    if (this.card && cardTitle?.startsWith('Untitled ')) {
      let strippedTitle = cardTitle.slice('Untitled '.length);
      if (strippedTitle === cardTypeDisplayName(this.card)) {
        return 'Untitled';
      }
    }

    return cardTitle;
  }

  private get cardTitle() {
    return this.card ? this.card.cardTitle : undefined;
  }

  // The name a screen reader gives the card's region, which has one while
  // the card loads or fails to load too.
  private get regionLabel() {
    return (
      this.headerTitle ||
      this.headerType ||
      (this.cardResource?.isLoaded ? 'Card' : 'Loading card')
    );
  }

  private get moreOptionsMenuItemsForErrorCard() {
    if (this.isBuried) {
      return undefined;
    }
    let cardId = this.cardIdentifier;
    let items: MenuItemOptions[] = [
      {
        label: 'Copy Card URL',
        action: () =>
          cardId &&
          copyOpenableURLToClipboard(cardId, this.network.virtualNetwork),
        icon: IconLink,
        disabled: !cardId,
      },
    ];
    // A card that failed to load is deleted on the same check as any other.
    if (cardId && this.operatorModeStateService.canDeleteCard(cardId)) {
      items.push({
        label: 'Delete Card',
        action: () => this.cardCrudFunctions.deleteCard?.(cardId),
        icon: IconTrash,
        dangerous: true,
        disabled: !this.cardCrudFunctions.deleteCard,
      });
    }
    return this.actionFailures.menuItems(items, {
      subject: this.cardError?.meta?.cardTitle ?? undefined,
    });
  }

  private get moreOptionsMenuItems() {
    if (this.isBuried) {
      return undefined;
    }

    const items = this.actionFailures.menuItems(
      this.card?.[getMenuItems]?.({
        canEdit: this.url ? this.realm.canWrite(this.url as string) : false,
        canDelete: this.url
          ? this.operatorModeStateService.canDeleteCard(this.url as string)
          : false,
        cardCrudFunctions: this.cardCrudFunctions,
        menuContext: 'interact',
        toolContext: this.args.toolContext,
        format: this.cardFormat,
        useBaseTemplate: this.args.item.useBaseTemplate,
        workspacePin: this.url
          ? this.workspacePins.pinStateFor(rri(this.url))
          : undefined,
      }) ?? [],
      { subject: this.card?.cardTitle },
    );

    if (this.canToggleExpanded) {
      let expandItem = new MenuItem({
        label: this.isExpanded ? 'Restore Width' : 'Expand to Full Width',
        icon: Maximize,
        action: this.toggleExpanded,
      });
      let copyAsMarkdownIndex = items.findIndex(
        (item) => item.label === 'Copy as Markdown',
      );

      if (copyAsMarkdownIndex > -1) {
        items.splice(copyAsMarkdownIndex + 1, 0, expandItem);
      } else {
        items.push(expandItem);
      }
    }

    return items;
  }

  @cached
  private get card() {
    return this.cardResource?.card;
  }

  private get urlForRealmLookup() {
    if (!this.card) {
      throw new Error(
        `bug: cannot determine url for card realm lookup when there is no card. this is likely a template error, card must be present before this is invoked in template`,
      );
    }
    return urlForRealmLookup(this.card);
  }

  @cached
  private get cardError() {
    return this.cardResource?.cardError;
  }

  // A realm that responds 403 (archived) carries the X-Boxel-Realm-Archived
  // marker (exposed to cross-origin clients via Access-Control-Expose-Headers).
  // The realm only returns this to callers it has already authorized, so its
  // presence is an unambiguous signal to render the sealed state rather than a
  // generic card error.
  private get isArchivedRealmError() {
    return (
      this.cardError?.meta?.responseHeaders?.['x-boxel-realm-archived'] ===
      'true'
    );
  }

  private get isWideFormat() {
    if (!this.card) {
      return false;
    }
    let { constructor } = this.card;
    return Boolean(
      constructor &&
      'prefersWideFormat' in constructor &&
      constructor.prefersWideFormat,
    );
  }

  private get headerColor() {
    if (!this.card) {
      return undefined;
    }
    let cardDef = this.card.constructor;
    if (!cardDef || !('headerColor' in cardDef)) {
      return undefined;
    }
    if (cardDef.headerColor == null) {
      return undefined;
    }
    return cardDef.headerColor as string;
  }

  private doneEditing = () => {
    let item = this.args.item;
    let { request } = item;
    if (this.card) {
      request?.fulfill(this.card.id);
    }
    // Mutate format in place — keeps the StackItem instance, so the
    // CardRenderer subtree stays mounted (no remount, no scroll loss,
    // no width snap from prefersWideFormat re-evaluation) for CardDefs
    // that share a template between isolated + edit formats.
    this.operatorModeStateService.setItemFormat(item, 'isolated', { request });
  };

  private get canEdit() {
    return (
      this.card &&
      this.card[realmURL] &&
      !this.isBuried &&
      !this.isEditing &&
      !this.isFileCard &&
      this.realm.canWrite(this.card[realmURL].href)
    );
  }

  private get isEditing() {
    return (
      !this.isBuried && !this.isFileCard && this.args.item.format === 'edit'
    );
  }

  private get isFileCard() {
    return (
      this.args.item.type === 'file' ||
      (this.card ? isFileDefInstance(this.card) : false)
    );
  }

  private get keyboardShortcutLabels() {
    return {
      // Pencil button in view mode → enter edit (Ctrl+E on every platform;
      // Cmd+E is reserved by browsers for "Use Selection for Find").
      edit: this.isFileCard ? undefined : 'Ctrl+E',
      // Pencil button in edit mode → exit to view (Esc or Ctrl+E).
      finishEditing: this.isFileCard ? undefined : 'Esc or Ctrl+E',
      // Close button: Esc only closes when not editing — in edit mode
      // Esc means "exit edit", so don't claim it in the close tooltip.
      close: this.isEditing ? undefined : 'Esc',
    };
  }

  private get cardFormat() {
    return this.isFileCard ? 'isolated' : this.args.item.format;
  }

  private get defaultCodeRef() {
    return this.args.item.useBaseTemplate ? baseCardRef : undefined;
  }

  // Loading and error states have no body of their own to paint a
  // background, so an expanded card keeps its container's. A prerendered
  // preview paints the card's own body, so it counts as showing the card.
  private get isShowingCard() {
    return (
      (Boolean(this.cardResource?.isLoaded) && !this.showError) ||
      this.hasPrerenderedPreview
    );
  }

  private get showError() {
    // in edit format, prefer showing the stale card if possible so user can
    // attempt to fix the card error
    if (this.cardError && this.args.item.format === 'edit' && this.card) {
      return false;
    }
    return Boolean(this.cardError);
  }

  // Focus entering a card makes it the one keyboard shortcuts such as Escape
  // act on, so they follow the card the user is in.
  private markInteracted = () => {
    this.args.item.markInteracted();
  };

  private isTopCardNow = () => this.isTopCard;

  private setWindowTitle = () => {
    if (this.url && this.cardTitle) {
      this.operatorModeStateService.setCardTitle(this.url, this.cardTitle);
    }
  };

  private get cardErrorHeaderOptions() {
    if (!this.cardError) {
      return undefined;
    }
    return {
      isTopCard: this.isTopCard,
      moreOptionsMenuItems: this.moreOptionsMenuItemsForErrorCard,
      onClose: !this.isBuried ? this.closeItem : undefined,
    };
  }

  <template>
    {{consumeContext this.makeCardResource}}
    <div
      class={{cn
        'item'
        buried=this.showsAsBuried
        expanded=this.isExpanded
        phone-layout=this.isPhoneLayout
      }}
      data-test-stack-card-index={{@index}}
      data-test-stack-card={{this.cardIdentifier}}
      {{! In order to support scrolling cards into view
      we use a selector that is not pruned out in production builds }}
      data-stack-card={{this.cardIdentifier}}
      {{! present while the card loads too, so the item can take focus as it opens }}
      data-stack-item={{@item.instanceId}}
      {{! focusable, though no Tab stop: the card takes focus as it opens, and a
      click anywhere in it makes it the card Escape acts on }}
      tabindex='-1'
      role='region'
      aria-label={{this.regionLabel}}
      {{on 'focusin' this.markInteracted}}
      {{! the card takes focus as it opens and hands it back as it closes }}
      {{FollowFocus item=@item stack=@stackItems isTopCard=this.isTopCardNow}}
      {{! a participant of the stack's motion region (motion/stack-motion.gts),
      which shows the card opening, closing and moving; its stacked-layout
      geometry goes through the modifier, which owns the inline style }}
      {{motion
        id=this.participantId
        role=STACK_ITEM_ROLE
        style=this.stackedCardStyle
      }}
      {{this.armPrerenderPreview this.canArmPrerenderPreview @item.id}}
    >
      <CardContainer
        class={{cn 'stack-item-card' showing-card=this.isShowingCard}}
        style={{cssVar
          card-error-header-height='var(--stack-item-header-height)'
        }}
      >
        {{#if (and this.cardResource.isLoaded this.showError)}}
          {{! this is for types--this.cardError is always true in this case !}}
          {{#if this.cardError}}
            {{#if this.isArchivedRealmError}}
              <ArchivedRealmState
                @error={{this.cardError}}
                @headerOptions={{this.cardErrorHeaderOptions}}
                class='stack-item-header'
                style={{cssVar
                  boxel-card-header-icon-container-min-width=(if
                    this.isBuried '50px' '95px'
                  )
                  boxel-card-header-actions-min-width=(if
                    this.isBuried '50px' '95px'
                  )
                  boxel-card-header-background-color=this.headerColor
                  boxel-card-header-text-color=(getContrastColor
                    this.headerColor
                  )
                }}
                role={{if this.isBuried 'button' 'banner'}}
                {{on
                  'click'
                  (optional
                    (if this.isBuried (fn @dismissStackedCardsAbove @index))
                  )
                }}
                data-test-stack-card-header
              />
            {{else}}
              <CardError
                @error={{this.cardError}}
                @viewInCodeMode={{this.codeSubmodeOffered}}
                @headerOptions={{this.cardErrorHeaderOptions}}
                class='stack-item-header'
                style={{cssVar
                  boxel-card-header-icon-container-min-width=(if
                    this.isBuried '50px' '95px'
                  )
                  boxel-card-header-actions-min-width=(if
                    this.isBuried '50px' '95px'
                  )
                  boxel-card-header-background-color=this.headerColor
                  boxel-card-header-text-color=(getContrastColor
                    this.headerColor
                  )
                  realm-icon-background-color=(getContrastColor
                    this.headerColor 'transparent'
                  )
                  realm-icon-border-color=(getContrastColor
                    this.headerColor 'transparent' 'rgba(0 0 0 / 15%)'
                  )
                }}
                role={{if this.isBuried 'button' 'banner'}}
                {{on
                  'click'
                  (optional
                    (if this.isBuried (fn @dismissStackedCardsAbove @index))
                  )
                }}
                data-test-stack-card-header
              />
            {{/if}}
          {{/if}}
        {{else if (or this.isLiveCardReady this.hasPrerenderedPreview)}}
          {{#if this.liveCard}}
            {{this.setWindowTitle}}
            {{#let (this.realm.info this.urlForRealmLookup) as |realmInfo|}}
              {{#if this.expandedCardHeaderSlot}}
                {{#in-element this.expandedCardHeaderSlot}}
                  <CardHeader
                    @cardTypeDisplayName={{this.headerType}}
                    @cardTypeIcon={{cardTypeIcon this.liveCard}}
                    @cardTitle={{this.headerTitle}}
                    @isSaving={{this.cardResource.autoSaveState.isSaving}}
                    @isTopCard={{this.isTopCard}}
                    @lastSavedMessage={{this.cardResource.autoSaveState.lastSavedErrorMsg}}
                    @moreOptionsMenuItems={{this.moreOptionsMenuItems}}
                    @realmInfo={{realmInfo}}
                    @realmURLText={{this.realm.realmURLTextOf
                      this.urlForRealmLookup
                    }}
                    @utilityMenu={{this.utilityMenu}}
                    @onEdit={{if
                      this.canEdit
                      (fn this.cardCrudFunctions.editCard this.liveCard)
                    }}
                    @onExpand={{this.onToggleExpanded}}
                    @isExpanded={{this.isExpanded}}
                    @onFinishEditing={{if this.isEditing this.doneEditing}}
                    @onClose={{unless this.isBuried this.closeItem}}
                    class='expanded-card-header-pill'
                    data-test-stack-card-header
                  />
                {{/in-element}}
              {{else}}
                <CardHeader
                  @cardTypeDisplayName={{this.headerType}}
                  @cardTypeIcon={{cardTypeIcon this.liveCard}}
                  @cardTitle={{this.headerTitle}}
                  @isSaving={{this.cardResource.autoSaveState.isSaving}}
                  @isTopCard={{this.isTopCard}}
                  @lastSavedMessage={{this.cardResource.autoSaveState.lastSavedErrorMsg}}
                  @moreOptionsMenuItems={{this.moreOptionsMenuItems}}
                  @realmInfo={{realmInfo}}
                  @realmURLText={{this.realm.realmURLTextOf
                    this.urlForRealmLookup
                  }}
                  @utilityMenu={{this.utilityMenu}}
                  @onEdit={{if
                    this.canEdit
                    (fn this.cardCrudFunctions.editCard this.liveCard)
                  }}
                  @onExpand={{this.onToggleExpanded}}
                  @isExpanded={{this.isExpanded}}
                  @onFinishEditing={{if this.isEditing this.doneEditing}}
                  @onClose={{unless this.isBuried this.closeItem}}
                  @editShortcutHint={{this.keyboardShortcutLabels.edit}}
                  @finishEditingShortcutHint={{this.keyboardShortcutLabels.finishEditing}}
                  @closeShortcutHint={{this.keyboardShortcutLabels.close}}
                  class='stack-item-header'
                  style={{cssVar
                    boxel-card-header-icon-container-min-width=(if
                      this.isBuried '50px' '95px'
                    )
                    boxel-card-header-actions-min-width=(if
                      this.isBuried '50px' '95px'
                    )
                    boxel-card-header-background-color=this.headerColor
                    boxel-card-header-text-color=(getContrastColor
                      this.headerColor
                    )
                    realm-icon-background-color=(getContrastColor
                      this.headerColor 'transparent'
                    )
                    realm-icon-border-color=(getContrastColor
                      this.headerColor 'transparent' 'rgba(0 0 0 / 15%)'
                    )
                  }}
                  role={{if this.isBuried 'button' 'banner'}}
                  {{on
                    'click'
                    (optional
                      (if this.isBuried (fn @dismissStackedCardsAbove @index))
                    )
                  }}
                  data-test-stack-card-header
                />
              {{/if}}
            {{/let}}
          {{else if this.prerenderedPreviewEntry}}
            {{#if this.expandedCardHeaderSlot}}
              {{#in-element this.expandedCardHeaderSlot}}
                <CardHeader
                  @cardTypeDisplayName={{this.prerenderedPreviewEntry.displayName}}
                  @isTopCard={{this.isTopCard}}
                  @onExpand={{this.onToggleExpanded}}
                  @isExpanded={{this.isExpanded}}
                  @onClose={{unless this.isBuried this.closeItem}}
                  class='expanded-card-header-pill'
                  data-test-stack-card-header
                />
              {{/in-element}}
            {{else}}
              <CardHeader
                @cardTypeDisplayName={{this.prerenderedPreviewEntry.displayName}}
                @isTopCard={{this.isTopCard}}
                @onExpand={{this.onToggleExpanded}}
                @isExpanded={{this.isExpanded}}
                @onClose={{unless this.isBuried this.closeItem}}
                class='stack-item-header'
                style={{cssVar
                  boxel-card-header-icon-container-min-width=(if
                    this.isBuried '50px' '95px'
                  )
                  boxel-card-header-actions-min-width=(if
                    this.isBuried '50px' '95px'
                  )
                }}
                role={{if this.isBuried 'button' 'banner'}}
                {{on
                  'click'
                  (optional
                    (if this.isBuried (fn @dismissStackedCardsAbove @index))
                  )
                }}
                data-test-stack-card-header
              />
            {{/if}}
          {{/if}}
          {{! A buried card's content is covered: inert keeps focus and Tab out
          of it, while its header stays the control that closes the cards
          above it. The scroll container stays mounted across the handoff from
          prerendered HTML to live CardRenderer so scrollTop is preserved. }}
          <div
            class='stack-item-content'
            inert={{this.isBuried}}
            {{keepScrollWhileBuried buried=this.isBuried}}
            {{this.preserveScrollOnHydration
              this.isLiveCardReady
              this.hasPrerenderedPreview
            }}
            data-test-stack-item-content
          >
            {{#if this.liveCard}}
              <CardRenderer
                class='stack-item-preview'
                data-stack-item-preview
                @card={{this.liveCard}}
                @format={{this.cardFormat}}
                @codeRef={{this.defaultCodeRef}}
              />
              <OperatorModeOverlays
                @renderedCardsForOverlayActions={{this.renderedCardsForOverlayActions}}
                @requestDeleteCard={{@requestDeleteCard}}
                @toggleSelect={{this.toggleSelect}}
                @selectedCards={{this.selectedCards}}
                @viewCard={{this.cardCrudFunctions.viewCard}}
              />
            {{else if this.prerenderedPreviewEntry}}
              <div
                class='prerender-hydrating-bar'
                role='status'
                aria-label='Loading interactive card'
                data-test-stack-item-hydrating-bar
              ></div>
              <div
                class='stack-item-prerendered-preview'
                inert
                aria-busy='true'
                data-prerendered-preview
                data-test-stack-item-prerendered-preview
              >
                <this.prerenderedPreviewEntry.component />
              </div>
            {{/if}}
          </div>
        {{else if (not this.cardResource.isLoaded)}}
          <div class='loading' data-test-stack-item-loading-card>
            <LoadingIndicator @color='var(--boxel-dark)' />
            <span class='loading__message'>Loading card...</span>
          </div>
        {{/if}}
      </CardContainer>
    </div>
    <style scoped>
      :global(:root) {
        --stack-card-footer-height: 6rem;
      }

      .item {
        --stack-item-header-height: 3rem;
        justify-self: center;
        position: absolute;
        width: 89%;
        height: 100%;
        z-index: 0;
        pointer-events: none;
      }
      /* A stacked card's size, from the custom properties stackedCardStyle
         sets (expanded and phone cards set none and take the rules below) */
      .item:not(.expanded, .phone-layout) {
        width: var(--stacked-card-width);
        height: var(--stacked-card-height);
      }
      /* the card takes focus as it opens, as focus is handed back to it, and
         as it is clicked. A ring shows where the keyboard brought focus, so a
         keyboard user can see where it is; a click draws none */
      .item:focus {
        outline: none;
      }
      .item:focus-visible {
        outline: 2px solid var(--ring, var(--boxel-highlight));
        outline-offset: -2px;
      }
      .item.buried {
        --stack-item-header-height: 2.5rem;
        --realm-icon-border-radius: 4px;
      }

      .item.expanded,
      .item.phone-layout {
        top: 0;
        left: 0;
        width: 100%;
      }
      .item.expanded {
        pointer-events: auto;
      }
      /* A buried phone card is covered by the top card, so it is hidden,
         after a delay that keeps it in view under a card sliding over it.
         The stack's motion region sets the delay to outlast the slide
         (motion/stack-motion.gts); with motion off it is 0. A card that
         closes leaves as a picture kept by the region, so the card it
         uncovers shows at once. */
      .item.phone-layout:not(.expanded) {
        visibility: hidden;
        transition: visibility 0s linear var(--stack-item-covered-delay, 0s);
      }
      /* Its header moves to the top bar once it is the top card, so it
         is left out while buried to keep the content from jumping. */
      .item.phone-layout:not(.expanded) .showing-card .stack-item-header {
        display: none;
      }
      /* Propagate height through the chain so bottom-docked chrome
         lands at the viewport's bottom edge. .stack-item-content
         and .stack-item-preview default to overflow: auto with no
         height — without min-height: 0 the chain breaks and the
         studio's flex: 1 has no defined parent height. Keep
         overflow: auto (matches host-mode pattern) so isolated
         content longer than the viewport can scroll. */
      .item:is(.expanded, .phone-layout) .stack-item-content,
      .item:is(.expanded, .phone-layout) .stack-item-preview {
        min-height: 0;
      }
      .item:is(.expanded, .phone-layout) .stack-item-card {
        border-radius: 0;
        box-shadow: none;
      }
      .item:is(.expanded, .phone-layout) .stack-item-card.showing-card {
        /* With the corners and shadow gone, the tray's background
           dissolves too — the tray becomes a positioning anchor
           only. Body content (.stack-item-content)
           inside renders normally without inheriting transparency
           because background, not opacity, is what's faded. */
        background: transparent;
        /* Header is portaled into the top bar pill (see
           expanded-card-header-slot in submode-layout); the inline
           CardHeader is not rendered for expanded cards (the if/else
           in the template picks the in-element branch). Drop the
           grid header row so the body fills the entire card. */
        grid-template-rows: 1fr;
      }
      /* When the top card is expanded, fade out the underlying
         buried cards so the user isn't visually distracted by the
         stack history behind the expanded surface. Sibling selector
         within the stack's cards wrapper (.stack-cards); uses :has() to match
         buried items that have an expanded sibling AFTER them in the
         DOM (top card = last in DOM order). */
      .item:not(.expanded, .phone-layout):has(~ .item.expanded) {
        opacity: 0;
        transition: opacity 380ms ease;
      }
      /* A faded card takes no clicks either. The deepest buried cards
         rise into the top bar's strip, which passes clicks through to
         the stack, and a click must never act on a card the user can't
         see. */
      .item:not(.expanded):has(~ .item.expanded) > .stack-item-card {
        pointer-events: none;
      }

      .stack-item-card {
        position: relative;
        height: 100%;
        display: grid;
        grid-template-rows: var(--stack-item-header-height) auto;
        border-radius: var(--boxel-border-radius-xl);
        box-shadow: var(--boxel-deep-box-shadow);
        pointer-events: auto;
        overflow: hidden;
      }
      .stack-item-header {
        --boxel-card-header-padding: var(--boxel-sp-4xs) var(--boxel-sp-xs);
        border-radius: 0;
        z-index: 1;
        max-width: max-content;
        height: var(--stack-item-header-height);
        min-width: 100%;
      }

      .stack-item-content {
        position: relative;
        overflow: auto;
      }

      .stack-item-preview,
      .stack-item-prerendered-preview {
        border-radius: 0;
        box-shadow: none;
        overflow: auto;
      }

      .prerender-hydrating-bar {
        position: sticky;
        top: 0;
        z-index: 2;
        height: 2px;
        width: 100%;
        background: linear-gradient(
          90deg,
          transparent 0%,
          var(--ring, var(--boxel-highlight)) 50%,
          transparent 100%
        );
        background-size: 200% 100%;
        animation: prerender-hydrating-sweep 1.2s ease-in-out infinite;
        pointer-events: none;
      }

      @keyframes prerender-hydrating-sweep {
        0% {
          background-position: 200% 0;
        }
        100% {
          background-position: -200% 0;
        }
      }

      .buried > .stack-item-card {
        border-radius: var(--boxel-border-radius-lg);
        background-color: var(--boxel-200);
      }

      .buried .stack-item-header {
        font: 600 var(--boxel-font-xs);
        gap: var(--boxel-sp-xxxs);
        --boxel-card-header-text-font: var(--boxel-font-size-xs);
        --boxel-card-header-realm-icon-size: var(--boxel-icon-sm);
        --boxel-card-header-card-type-icon-size: var(--boxel-icon-xs);
      }

      .buried .stack-item-content {
        display: none;
      }

      .loading {
        grid-area: 2;
        display: flex;
        justify-content: center;
        align-items: center;
        height: calc(100% - var(--stack-item-header-height));
        padding: var(--boxel-sp);
        color: var(--boxel-dark);

        --icon-color: var(--boxel-dark);
      }
      .loading__message {
        margin-left: var(--boxel-sp-5xs);
      }
      .loading :deep(.boxel-loading-indicator) {
        display: flex;
        justify: center;
        align-items: center;
      }

      /* The portaled CardHeader inside takes pill styling — white
         rounded box, realm icon left-docked, actions right-docked,
         left-justified type/title. Reuses CardHeader's existing
         actions structure; just re-skinned via this class. */
      .expanded-card-header-pill {
        --boxel-card-header-padding: var(--boxel-sp-4xs)
          var(--operator-mode-spacing);
        --boxel-card-header-gap: var(--operator-mode-spacing);
        height: var(--container-button-size);
        background: var(--boxel-light);
        border-radius: var(--boxel-border-radius-2xl);
        box-shadow: var(--submode-bar-item-box-shadow);
        outline: var(--submode-bar-item-outline);
      }
      /* Title in the expanded pill stays left-justified inside the
         center column (overrides CardHeader's default text-align: center). */
      .expanded-card-header-pill :deep(.card-type-display-name) {
        text-align: left;
        text-box-trim: trim-both;
      }
      /* Pencil button in expanded edit mode — solid green with dark
         icon for contrast (matches the active expand button). */
      .expanded-card-header-pill :deep(.icon-save),
      .expanded-card-header-pill :deep(.icon-save:hover) {
        background-color: var(--boxel-highlight);
        color: var(--boxel-dark);
      }
    </style>

    {{! Delete confirmation modal }}
    {{#if this.showDeleteModal}}
      <DeleteModal
        @itemToDelete={{hash
          id='bulk-delete'
          selectedCount=this.numberOfCardsToDelete
        }}
        @isDeleteRunning={{this.isDeletingCards}}
        @error={{this.deleteError}}
        @onConfirm={{this.performBulkDelete}}
        @onCancel={{this.cancelDelete}}
      >
        <:content>
          Delete
          {{this.numberOfCardsToDelete}}
          {{pluralize 'item' this.numberOfCardsToDelete}}?
        </:content>
      </DeleteModal>
    {{/if}}
  </template>
}

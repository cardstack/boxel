import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { concat, fn } from '@ember/helper';
import { action } from '@ember/object';
import { service } from '@ember/service';
import { htmlSafe } from '@ember/template';
import { buildWaiter } from '@ember/test-waiters';
import { isTesting } from '@embroider/macros';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { gt } from '@cardstack/pretui/helpers';
import { dropTask, restartableTask, task, timeout } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';
import onKeyMod from 'ember-keyboard/modifiers/on-key';
import { modifier } from 'ember-modifier';
import { consume } from 'ember-provide-consume-context';

import window from 'ember-window-mock';
import { get } from 'lodash-es';

import { cn, MenuItem, MenuDivider } from '@cardstack/boxel-ui/helpers';
import {
  IconCode,
  IconSearch,
  Upload,
  type Icon,
} from '@cardstack/boxel-ui/icons';

import {
  chooseCard,
  CardContextName,
  GetCardContextName,
  GetCardsContextName,
  GetCardCollectionContextName,
  Deferred,
  cardTypeDisplayName,
  cardTypeIcon,
  codeRefWithAbsoluteIdentifier,
  identifyCard,
  isCardInstance,
  isFileDefInstance,
  isResolvedCodeRef,
  CardError,
  loadCardDef,
  localId as localIdSymbol,
  ri,
  rri,
  specRef,
  type getCard,
  type getCards,
  type getCardCollection,
  type CodeRef,
  type LooseSingleCardDocument,
  type LocalPath,
  type RealmIdentifier,
  type RealmResourceIdentifier,
  type ResolvedCodeRef,
  type Filter,
} from '@cardstack/runtime-common';

import {
  detectStackItemTypeForTarget,
  takesFileDeleteRoute,
  StackItem,
  type StackItemType,
} from '@cardstack/host/lib/stack-item';

import { stackBackgroundsResource } from '@cardstack/host/resources/stack-backgrounds';

import { idFromCardOrURL } from '@cardstack/host/utils/id-from-card-or-url';
import { usesEscape } from '@cardstack/host/utils/stack-item-focus';

import consumeContext from '../../helpers/consume-context';

import CreateFileModal from './create-file-modal';
import DeleteModal from './delete-modal';
import NeighborStackTriggerButton, {
  SearchSheetTriggers,
  type SearchSheetTrigger,
} from './interact-submode/neighbor-stack-trigger';
import OperatorModeStack from './stack';

import SubmodeLayout from './submode-layout';

import type CapabilitiesService from '../../services/capabilities';
import type CardService from '../../services/card-service';
import type FileUploadService from '../../services/file-upload';
import type HostRouteLinksService from '../../services/host-route-links';
import type LoaderService from '../../services/loader-service';
import type NetworkService from '../../services/network';
import type OperatorModeStateService from '../../services/operator-mode-state-service';
import type Realm from '../../services/realm';
import type RealmServer from '../../services/realm-server';
import type RecentCardsService from '../../services/recent-cards-service';
import type StoreService from '../../services/store';
import type ToolService from '../../services/tool-service';
import type { SearchResultKind } from '../../utils/search/types';
import type { NewFileOptions } from './new-file-button';
import type { StackItemComponentAPI } from './stack-item';
import type {
  CardContext,
  CardDef,
  FileDef,
  Format,
} from '@cardstack/base/card-api';
import type { Spec } from '@cardstack/base/spec';

const waiter = buildWaiter('operator-mode:interact-submode-waiter');

export type Stack = StackItem[];

const stackItemComponentAPI = new WeakMap<StackItem, StackItemComponentAPI>();

const CodeSubmodeNewFileOptions: TemplateOnlyComponent = <template>
  <ul class='code-mode-file-options'>
    <li>Card Definition .GTS</li>
    <li>Field Definition .GTS</li>
    <li>Card Instance .JSON</li>
  </ul>
  <style scoped>
    .code-mode-file-options {
      list-style-type: disc;
      padding-left: var(--boxel-sp);
      line-height: calc(18 / 11);
    }
  </style>
</template>;

interface CardToDelete {
  id: string;
  title: string;
  isFile?: boolean;
}

// The instance id of the stack item an event happened in, if any.
function stackItemOf(event: Event): string | undefined {
  let origin = event.composedPath()[0] ?? event.target;
  return origin instanceof Element
    ? (origin.closest('[data-stack-item]')?.getAttribute('data-stack-item') ??
        undefined)
    : undefined;
}

export default class InteractSubmode extends Component {
  @consume(GetCardContextName) declare private getCard: getCard;
  @consume(GetCardsContextName) declare private getCards: getCards;
  @consume(GetCardCollectionContextName)
  declare private getCardCollection: getCardCollection;
  @consume(CardContextName) declare private cardContext: CardContext;

  @service declare private capabilities: CapabilitiesService;
  @service declare private cardService: CardService;
  @service('file-upload') declare private fileUpload: FileUploadService;
  @service declare private toolService: ToolService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private store: StoreService;
  @service declare private realm: Realm;
  @service declare private realmServer: RealmServer;
  @service declare private recentCardsService: RecentCardsService;
  @service declare private loaderService: LoaderService;
  @service declare private network: NetworkService;
  @service('host-route-links')
  declare private hostRouteLinks: HostRouteLinksService;

  @tracked private searchSheetTrigger: SearchSheetTrigger | null = null;
  @tracked private cardToDelete: CardToDelete | undefined = undefined;
  @tracked private recentCardCollection:
    | ReturnType<getCardCollection>
    | undefined;

  // While interact mode shows, a plain click on a link to a routed address,
  // or to a card's own URL, opens the card in the stack the link is in, or
  // in the right-most stack for a link outside the stacks, such as in a
  // modal or the search sheet.
  // The browser loads an address the app can't show. See
  // `HostRouteLinksService.followRoutedLinks`.
  private followRoutedLinks = modifier((element: HTMLElement) =>
    this.hostRouteLinks.followRoutedLinks(element.ownerDocument, {
      // The stacks can change while the address resolves, so the stack is
      // found again after that: when the link's stack item was closed, the
      // click is dropped.
      opener: (event) => {
        let stackItem = stackItemOf(event);
        return (cardHref) => {
          let stackIndex =
            stackItem === undefined
              ? this.rightMostStackIndex
              : this.stacks.findIndex((stack) =>
                  stack.some((item) => item.instanceId === stackItem),
                );
          if (stackIndex !== -1) {
            this.viewCard(stackIndex, cardHref, 'isolated');
          }
        };
      },
      load: (href) => window.location.assign(href),
    }),
  );

  @action private handleEscape(event: KeyboardEvent) {
    // A modal owns Escape regardless of where focus is, including a native
    // modal dialog such as a drawer, which sets no class on the body.
    if (document.body.classList.contains('has-modal')) return;
    if (document.querySelector('dialog:modal')) return;
    // The workspace chooser covers the stacks, so Escape never reaches a
    // card hidden behind it.
    if (this.operatorModeStateService.workspaceChooserOpened) return;

    if (usesEscape(event.target)) {
      // Field inside a stack card: move focus out to the card, so a
      // second Escape can fall through to exit edit / close, and the
      // keyboard stays in the card.
      let card = (event.target as Element).closest<HTMLElement>(
        '[data-stack-item]',
      );
      if (card) {
        event.preventDefault();
        card.focus({ preventScroll: true });
        return;
      }
      // Field outside any stack card (search sheet, AI assistant, etc.):
      // defer to that field's own Escape handler.
      return;
    }

    let item = this.mostRecentlyInteractedStackItem;
    if (!item) return;

    // In edit mode, Escape exits to view mode (one level of "undo open").
    // In view mode, Escape closes the item.
    if (item.format === 'edit' && item.type !== 'file') {
      event.preventDefault();
      this.operatorModeStateService.setItemFormat(item, 'isolated', {
        request: new Deferred(),
      });
      return;
    }
    event.preventDefault();
    this.close(item);
  }

  @action private handleToggleEdit(event: KeyboardEvent) {
    // Ctrl+E works even when focus is in an input — that's the whole
    // point of the shortcut: flip in/out of edit without first having
    // to click somewhere else. Modals still own the keyboard, though.
    if (document.body.classList.contains('has-modal')) return;
    if (document.querySelector('dialog:modal')) return;
    // Nor does it change a card hidden behind the workspace chooser. The
    // shortcut is still the app's, so the browser doesn't act on it either.
    if (this.operatorModeStateService.workspaceChooserOpened) {
      event.preventDefault();
      return;
    }
    let item = this.mostRecentlyInteractedStackItem;
    // Files have no edit format; nothing to toggle.
    if (!item || item.type === 'file') return;
    event.preventDefault();
    let nextFormat: Format = item.format === 'edit' ? 'isolated' : 'edit';
    this.operatorModeStateService.setItemFormat(item, nextFormat, {
      request: new Deferred(),
    });
  }

  // The card the user is currently working with — i.e. the one a
  // keyboard shortcut should act on. "Last opened" alone is too coarse:
  // open A, open B, then click edit on A → A is the active card even
  // though B was opened more recently. Format changes count as
  // interactions (see StackItem.markInteracted), so this picks A.
  private get mostRecentlyInteractedStackItem(): StackItem | undefined {
    return this.operatorModeStateService.mostRecentlyInteractedTopItem();
  }

  get stacks() {
    return this.operatorModeStateService.state?.stacks ?? [];
  }

  private get allStackItems() {
    return this.operatorModeStateService.state?.stacks.flat() ?? [];
  }

  private createCard = async (
    stackIndex: number,
    ref: CodeRef,
    relativeTo: RealmResourceIdentifier | URL | undefined,
    opts?: {
      realmURL?: URL;
      localDir?: LocalPath;
      doc?: LooseSingleCardDocument; // fill in card data with values
      cardModeAfterCreation?: Format;
    },
  ): Promise<string | undefined> => {
    let addOpts = { realm: opts?.realmURL?.href, localDir: opts?.localDir };
    // A realm known to be readable and not writable takes the card only
    // through a grant to create it. Such a card is created on its own and
    // waited for: the realm refuses a card created as a side-load of another
    // write from a caller it admits by a grant, as a field linking to the card
    // would send it while it has no id. The id also says whether a grant lets
    // the user edit it. A realm whose permissions aren't known yet reads as
    // neither, and the card is created without waiting, as before.
    let realmHref = addOpts.realm;
    let throughPolicy =
      !!realmHref &&
      this.realm.canRead(realmHref) &&
      !this.realm.canWrite(realmHref);
    let instance: CardDef;
    if (opts?.doc) {
      instance = throughPolicy
        ? await this.store.addWithoutPersisting(opts.doc, addOpts)
        : await this.store.addWithoutWaiting(opts.doc, addOpts);
    } else {
      let CardKlass = await loadCardDef(
        codeRefWithAbsoluteIdentifier(
          ref,
          relativeTo,
          undefined,
          this.network.virtualNetwork,
        ),
        {
          loader: this.loaderService.loader,
        },
      );
      instance = new CardKlass() as CardDef;
      await (throughPolicy
        ? this.store.addWithoutPersisting(instance, addOpts)
        : this.store.addWithoutWaiting(instance, addOpts));
    }
    let localId = instance[localIdSymbol];
    // A card created through a grant opens to read while its create runs,
    // so the stack shows it saving rather than nothing, and to edit only
    // once the realm says a grant lets the user save edits to it.
    let newItem = new StackItem({
      id: localId,
      format:
        opts?.cardModeAfterCreation ?? (throughPolicy ? 'isolated' : 'edit'),
      request: new Deferred(),
      stackIndex,
      type: 'card',
    });
    this.addToStack(newItem);
    if (!throughPolicy) {
      return localId;
    }
    let saved = await this.store.add(instance, addOpts);
    // A create the realm refused stays open, showing its error, but names no
    // card for a field to link.
    if (!isCardInstance(saved) || !saved.id) {
      return undefined;
    }
    // The field links the card as soon as it has an id; whether it opens to
    // edit waits on one more question to the realm.
    if (!opts?.cardModeAfterCreation) {
      this.openToEditOnceGranted.perform(newItem, saved.id);
    }
    return localId;
  };

  private openToEditOnceGranted = task(
    async (item: StackItem, cardId: string) => {
      await this.withTestWaiters(async () => {
        if (
          (await this.operatorModeStateService.canEditCardOnceAnswered(
            cardId,
          )) &&
          this.allStackItems.includes(item)
        ) {
          this.operatorModeStateService.setItemFormat(item, 'edit');
        }
      });
    },
  );

  private viewCard = (
    stackIndex: number,
    cardOrURL: CardDef | URL | string,
    format: Format | Event = 'isolated',
    opts?: {
      type?: StackItemType;
      openCardInRightMostStack?: boolean;
      stackIndex?: number;
      fieldType?: 'linksTo' | 'linksToMany' | 'contains' | 'containsMany';
      fieldName?: string;
      useBaseTemplate?: boolean;
    },
  ): void => {
    if (format instanceof Event) {
      // common when invoked from template {{on}} modifier
      format = 'isolated';
    }
    // When toggling the isolated template for a card already on the stack,
    // replace the existing item in-place rather than pushing a new one.
    // Two separate checks are needed:
    //   1. CardDef instances (including local-id-only cards with no .id yet) —
    //      findCardInStackSafe matches by instance identity or local id.
    //   2. String/URL inputs — matched below by resolved cardId after the
    //      CardDef branch is skipped.
    if (
      format === 'isolated' &&
      !(typeof cardOrURL === 'string' || cardOrURL instanceof URL) &&
      this.stacks[stackIndex]
    ) {
      let item = this.operatorModeStateService.findCardInStackSafe(
        cardOrURL,
        stackIndex,
      );
      if (item) {
        this.operatorModeStateService.viewCardOnStack(
          stackIndex,
          cardOrURL,
          opts,
        );
        return;
      }
    }
    let cardId = idFromCardOrURL(cardOrURL);
    if (!cardId) {
      return;
    }
    if (format === 'isolated') {
      let stack = this.stacks[stackIndex];
      let isOnStack = stack?.some((item) => item.id === cardId);
      if (isOnStack) {
        this.operatorModeStateService.viewCardOnStack(
          stackIndex,
          cardOrURL as CardDef,
          opts,
        );
        return;
      }
    }
    if (opts?.openCardInRightMostStack) {
      stackIndex = this.stacks.length;
    } else if (typeof opts?.stackIndex === 'number') {
      let allowedIndex = this.stacks.length;
      if (opts.stackIndex !== allowedIndex) {
        throw new Error(
          `stackIndex must target index ${allowedIndex}, received ${opts.stackIndex}`,
        );
      }
      let targetedStack = this.stacks[opts.stackIndex];
      let targetStackItem = targetedStack?.[targetedStack.length - 1];
      if (targetStackItem?.id === cardId) {
        this.operatorModeStateService.closeWorkspaceChooser();
        return;
      }
      stackIndex = opts.stackIndex;
    }
    let stackItemType = opts?.type ?? this.getStackItemType(cardOrURL, cardId);
    let newItem = new StackItem({
      id: cardId,
      format,
      stackIndex,
      type: stackItemType,
      useBaseTemplate: opts?.useBaseTemplate,
      relationshipContext: opts?.fieldName
        ? {
            fieldName: opts.fieldName,
            fieldType:
              opts.fieldType === 'linksTo' || opts.fieldType === 'linksToMany'
                ? opts.fieldType
                : undefined,
          }
        : undefined,
    });
    this.addToStack(newItem);
    this.operatorModeStateService.closeWorkspaceChooser();
  };

  private editCard = (
    stackIndex: number,
    card: CardDef,
    opts?: { useBaseTemplate?: boolean },
  ): void => {
    let item =
      this.stacks[stackIndex] &&
      this.operatorModeStateService.findCardInStackSafe(card, stackIndex);
    if (item) {
      this.operatorModeStateService.editCardOnStack(stackIndex, card, opts);
    } else {
      this.viewCard(stackIndex, card, 'edit', opts);
    }
  };

  private getStackItemType(
    cardOrURL: CardDef | URL | string,
    cardId: string,
  ): StackItemType {
    return detectStackItemTypeForTarget(cardOrURL, cardId, this.store);
  }

  private saveCard = (id: string): void => {
    this.store.save(id);
  };

  stackBackgroundsState = stackBackgroundsResource(this);

  private get backgroundImageStyle() {
    // only return a background image when both stacks originate from the same realm
    // otherwise we delegate to each stack to handle this
    let { hasDifferingBackgroundURLs } = this.stackBackgroundsState;
    if (this.stackBackgroundsState.backgroundImageURLs.length === 0) {
      return htmlSafe('');
    }
    if (!hasDifferingBackgroundURLs) {
      return htmlSafe(
        `background-image: url(${this.stackBackgroundsState.backgroundImageURLs[0]});`,
      );
    }
    return htmlSafe('');
  }

  private close = (item: StackItem) => {
    // close the item first so user doesn't have to wait for the save to complete
    this.operatorModeStateService.trimItemsFromStack(item);
    let { request, id } = item;

    if (id && item.format === 'edit') {
      request?.fulfill(id);
    }
  };

  @action private onCancelDelete() {
    this.cardToDelete = undefined;
  }

  // dropTask will ignore any subsequent delete requests until the one in progress is done
  private delete = dropTask(async () => {
    if (!this.cardToDelete) {
      return;
    }
    let cardId = this.cardToDelete.id;
    let isFile = this.cardToDelete.isFile ?? false;
    for (let stack of this.stacks) {
      // Prune the deleted card/file from each stack item's selection (drives
      // the selection chip and per-row checkmarks). The component API matches
      // on the extensionless form itself.
      for (let item of stack) {
        stackItemComponentAPI.get(item)?.deselectCard(cardId);
      }
    }
    await this.withTestWaiters(async () => {
      // The dialog already classified this target; `deleteCard` would have to
      // re-derive it from store residency, which can have moved on since.
      await (isFile
        ? this.operatorModeStateService.deleteFile(cardId)
        : this.operatorModeStateService.deleteCard(cardId));
      await timeout(500); // task running message can be displayed long enough for the user to read it
    });

    this.cardToDelete = undefined;
  });

  private async withTestWaiters<T>(cb: () => Promise<T>) {
    let token = waiter.beginAsync();
    try {
      let result = await cb();
      // only do this in test env--this makes sure that we also wait for any
      // interior card instance async as part of our ember-test-waiters
      if (isTesting()) {
        await this.cardService.cardsSettled();
      }
      return result;
    } finally {
      waiter.endAsync(token);
    }
  }

  @action private addToStack(item: StackItem) {
    this.operatorModeStateService.addItemToStack(item);
  }

  @action
  private async requestDeleteCard(card: CardDef | URL | string): Promise<void> {
    let cardToDelete: CardToDelete | undefined;
    let id =
      typeof card === 'string' || card instanceof URL
        ? new URL(card).href
        : card.id;
    if (takesFileDeleteRoute(card, id, this.store)) {
      let fileDef = isFileDefInstance<FileDef>(card)
        ? card
        : await this.store.get(id, { type: 'file-meta' });
      // A file whose metadata fails to load is still deletable; fall back to
      // its URL's filename for the dialog.
      let title = isFileDefInstance<FileDef>(fileDef)
        ? fileDef.name
        : undefined;
      this.cardToDelete = {
        id,
        title: title || decodeURIComponent(id.split('/').pop() ?? id),
        isFile: true,
      };
      return;
    }
    if (typeof card === 'object' && 'id' in card) {
      let loadedCard = card as CardDef;
      cardToDelete = {
        id: loadedCard.id,
        title: loadedCard.cardTitle,
      };
    } else {
      let cardUrl = card instanceof URL ? card : new URL(card as string);
      let loadedCard = await this.store.get(cardUrl.href);
      if (isCardInstance(loadedCard)) {
        cardToDelete = {
          id: loadedCard.id,
          title: loadedCard.cardTitle,
        };
      } else {
        let error = loadedCard;
        if (error.meta != null) {
          let cardTitle = error.meta.cardTitle || 'Unknown';
          cardToDelete = {
            id: cardUrl.href,
            title: cardTitle,
          };
        } else {
          throw new CardError(error.message, error);
        }
      }
    }
    this.cardToDelete = cardToDelete;
  }

  private setupStackItem = (
    item: StackItem,
    componentAPI: StackItemComponentAPI,
  ) => {
    stackItemComponentAPI.set(item, componentAPI);
  };

  // This determines whether we show the left and right button that trigger the search sheet whose card selection will go to the left or right stack
  // (there is a single stack with at least one card in it)
  private get canCreateNeighborStack() {
    return (
      !this.operatorModeStateService.hasAnyStackItemExpanded &&
      this.allStackItems.length > 0 &&
      this.stacks.length === 1 &&
      !this.operatorModeStateService.workspaceChooserOpened
    );
  }

  private openSelectedSearchResultInStack = restartableTask(
    async (cardId: string, kind?: SearchResultKind) => {
      let waiterToken = waiter.beginAsync();
      try {
        let searchSheetTrigger = this.searchSheetTrigger; // Will be set by showSearchWithTrigger
        // The selected result carries its own card/file `kind`; honor it so the
        // stack item opens as the right type without re-deriving it. Absent
        // `kind` falls back to the existing detection (`getStackItemType` /
        // `viewCard`).

        // In case the left button was clicked, whatever is currently in stack with index 0 will be moved to stack with index 1,
        // and the card will be added to stack with index 0. shiftStack executes this logic.
        if (
          searchSheetTrigger ===
          SearchSheetTriggers.DropCardToLeftNeighborStackButton
        ) {
          let newItem = new StackItem({
            id: cardId,
            format: 'isolated',
            stackIndex: 0,
            type: kind ?? this.getStackItemType(cardId, cardId),
          });
          // it's important that we await the stack item readiness _before_
          // we mutate the stack, otherwise there are very odd visual artifacts
          // await newItem.ready();
          for (
            let stackIndex = this.stacks.length - 1;
            stackIndex >= 0;
            stackIndex--
          ) {
            this.operatorModeStateService.shiftStack(
              this.stacks[stackIndex],
              stackIndex + 1,
            );
          }
          this.addToStack(newItem);
          // In case the right button was clicked, the card will be added to stack with index 1.
        } else if (
          searchSheetTrigger ===
          SearchSheetTriggers.DropCardToRightNeighborStackButton
        ) {
          await this.viewCard(this.stacks.length, cardId, 'isolated', {
            type: kind,
          });
        } else {
          // In case, that the search was accessed directly without clicking right and left buttons,
          // the rightmost stack will be REPLACED by the selection
          let numberOfStacks = this.operatorModeStateService.numberOfStacks();
          let stackIndex = numberOfStacks - 1;
          let stack: Stack | undefined;

          if (
            numberOfStacks === 0 ||
            this.operatorModeStateService.stackIsEmpty(stackIndex)
          ) {
            await this.viewCard(0, cardId, 'isolated', { type: kind });
          } else {
            stack = this.operatorModeStateService.rightMostStack();
            if (stack) {
              let bottomMostItem = stack[0];
              if (bottomMostItem) {
                let stackItem = new StackItem({
                  id: cardId,
                  format: 'isolated',
                  stackIndex,
                  type: kind ?? this.getStackItemType(cardId, cardId),
                });
                // await stackItem.ready();
                this.operatorModeStateService.clearStackAndAdd(
                  stackIndex,
                  stackItem,
                );
              }
            }
          }
        }

        this.operatorModeStateService.closeWorkspaceChooser();
      } finally {
        waiter.endAsync(waiterToken);
      }
    },
  );

  @action private clearSearchSheetTrigger() {
    this.searchSheetTrigger = null;
  }

  @action private showSearchWithTrigger(
    openSearchCallback: () => void,
    searchSheetTrigger: SearchSheetTrigger,
  ) {
    if (
      searchSheetTrigger ==
        SearchSheetTriggers.DropCardToLeftNeighborStackButton ||
      searchSheetTrigger ==
        SearchSheetTriggers.DropCardToRightNeighborStackButton
    ) {
      this.searchSheetTrigger = searchSheetTrigger;
    }
    openSearchCallback();
  }

  private getRecentCardCollection = () => {
    this.recentCardCollection = this.cardContext?.getCardCollection(
      this,
      () => this.recentCardsService.recentCardIds,
    );
  };

  private getRecentCardMenuItems = () => {
    let recentCards = this.recentCardCollection?.cards;
    if (!recentCards) {
      return;
    }

    let items: { name: string; icon: Icon; ref: ResolvedCodeRef }[] = [];
    // A realm index card id and a recent card's id can be in different forms
    // (e.g. the base realm's alias `https://cardstack.com/base/index` vs an
    // instance's registered-prefix form `@cardstack/base/index`). Unresolve
    // both sides to the same form so index cards are excluded regardless.
    let { virtualNetwork } = this.network;
    const excludedCardIds = new Set(
      this.realmServer.availableRealmIndexCardIds.map((id) =>
        virtualNetwork.unresolveURL(id),
      ),
    );

    recentCards
      .filter(
        (card) => !excludedCardIds.has(virtualNetwork.unresolveURL(card.id)),
      ) // filter out realm index cards
      .map((card) => {
        let ref = identifyCard(card.constructor);
        let name = cardTypeDisplayName(card);
        if (isResolvedCodeRef(ref)) {
          if (
            items.find(
              (item) =>
                item.ref.module === ref.module &&
                item.ref.name === ref.name &&
                item.name === name,
            )
          ) {
            // do not add duplicate of the same card type
            return;
          }
          items.push({
            name,
            icon: cardTypeIcon(card) as Icon,
            ref,
          });
        }
      });

    let cardTypes = [...new Set(items)].slice(0, 2); // need only the 2 most-recent

    let menuItems: (MenuItem | MenuDivider)[] = [];
    if (cardTypes.length) {
      cardTypes.map(({ name, icon, ref }) => {
        menuItems.push(
          new MenuItem({
            label: name,
            action: () => this.createNewFromRecentType.perform(ref),
            icon,
          }),
        );
      });
    }
    return menuItems;
  };

  private get createNewMenuItems(): (MenuItem | MenuDivider)[] {
    let recentCardMenuItems = this.getRecentCardMenuItems();
    let menuItems = [
      new MenuItem({
        label: 'Choose a card type...',
        action: () => this.createCardInstance.perform(),
        icon: IconSearch,
      }),
      // An upload needs a writable destination, so the entry only appears
      // once one exists — which also covers the moment before realm info
      // has populated. The sibling entries pass an undefined realm through
      // to the store, which picks a default; an upload has no such path.
      ...(this.operatorModeStateService.getWritableRealmURL()
        ? [
            new MenuItem({
              label: 'Upload File…',
              action: () => this.triggerUploadFile(),
              icon: Upload,
            }),
          ]
        : []),
      new MenuDivider(),
      new MenuItem({
        label: 'Open Code Mode',
        action: this.createFileInCodeSubmode,
        subtextComponent: CodeSubmodeNewFileOptions,
        icon: IconCode,
      }),
    ];
    if (recentCardMenuItems) {
      return [...recentCardMenuItems, ...menuItems];
    }
    return menuItems;
  }

  private get newFileOptions(): NewFileOptions {
    return {
      menuItems: this.createNewMenuItems,
    };
  }

  private createFileInCodeSubmode = () => {
    this.operatorModeStateService.setNewFileDropdownOpen();
    this.operatorModeStateService.updateSubmode('code');
  };

  @action
  private triggerUploadFile() {
    // Same destination convention as the other create actions in this
    // menu: the current workspace when it is writable, otherwise the
    // default writable realm. The menu omits this entry when neither
    // exists, so the guard is a no-op backstop rather than an error path.
    let realm = this.operatorModeStateService.getWritableRealmURL();
    if (!realm) {
      return;
    }
    this.uploadFiles.perform(ri(realm.href)).catch((error) => {
      console.error('Unexpected error during file upload', error);
    });
  }

  private uploadFiles = dropTask(async (realm: RealmIdentifier) => {
    let results = await this.fileUpload.pickAndUploadFiles(realm);
    let firstSuccess = results.find((fileDef) => fileDef?.url);
    if (firstSuccess?.url) {
      this.viewCard(this.rightMostStackIndex, firstSuccess.url, 'isolated', {
        type: 'file',
      });
    }
  });

  private createCardInstance = restartableTask(async () => {
    let specFilter: Filter = {
      on: specRef,
      every: [{ eq: { isCard: true } }],
    };
    let specId = await chooseCard({ filter: specFilter });
    if (!specId) {
      return;
    }

    let spec = await this.store.get(specId);

    if (!spec) {
      throw new Error(`Could not find spec "${specId}" in the store`);
    }
    if (!isCardInstance<Spec>(spec)) {
      console.error(spec);
      throw new Error(`"${specId}" is not a card instance.`);
    }

    let absoluteRef = codeRefWithAbsoluteIdentifier(
      spec.ref,
      rri(specId),
      undefined,
      this.network.virtualNetwork,
    );
    if (
      isResolvedCodeRef(absoluteRef) &&
      (await this.createThroughPolicy(
        absoluteRef,
        spec.cardTitle ?? absoluteRef.name,
      ))
    ) {
      return;
    }

    // assumption: take actions in the right-most stack
    await this.createCard(this.rightMostStackIndex, spec.ref, rri(specId), {
      realmURL: this.operatorModeStateService.getWritableRealmURL(),
    });
  });

  private createNewFromRecentType = restartableTask(
    async (codeRef: ResolvedCodeRef) => {
      if (await this.createThroughPolicy(codeRef, codeRef.name)) {
        return;
      }
      // assumption: take actions in the right-most stack
      this.createCard(this.rightMostStackIndex, codeRef, undefined, {
        realmURL: this.operatorModeStateService.getWritableRealmURL(),
      });
    },
  );

  // The create dialog is rendered only once a create goes through it: it
  // loads every known realm's info as it renders, which nothing else here
  // needs.
  @tracked private createFileModalShown = false;
  #createFileModal = new Deferred<CreateFileModal>();

  private setupCreateFileModal = (createFileModal: CreateFileModal) => {
    this.#createFileModal.fulfill(createFileModal);
  };

  // A card created from the New menu in the open realm, where this session
  // may read the realm but not write it, goes through the create dialog when
  // the realm's policy lets it create the type somewhere there: the dialog
  // offers the directories the grants name, and creates nowhere they don't
  // reach. Answers whether it took the create; anywhere else the card is
  // created in a realm this session may write, as before.
  private async createThroughPolicy(
    ref: ResolvedCodeRef,
    displayName: string,
  ): Promise<boolean> {
    let realmURL = this.operatorModeStateService.openRealmURL;
    if (
      !realmURL ||
      this.realm.canWrite(realmURL) ||
      !this.realm.canRead(realmURL)
    ) {
      return false;
    }
    let paths = await this.capabilities.grantedPaths(realmURL, ref, 'create');
    if (!this.capabilities.grantsCreateDirectory(paths)) {
      return false;
    }
    this.createFileModalShown = true;
    let createFileModal = await this.#createFileModal.promise;
    let url = await createFileModal.createNewFile(
      { id: 'card-instance', displayName: 'Card Instance' },
      new URL(realmURL),
      { displayName, ref },
    );
    if (url) {
      // Opened to edit only where the store saves its edits: in a realm this
      // session may write, or under an `update` grant on the card. A grant
      // to create alone opens it to read.
      let cardId = url.href.replace(/\.json$/, '');
      let canEdit =
        await this.operatorModeStateService.canEditCardOnceAnswered(cardId);
      // assumption: take actions in the right-most stack
      this.viewCard(
        this.rightMostStackIndex,
        cardId,
        canEdit ? 'edit' : 'isolated',
      );
    }
    return true;
  }
  get rightMostStackIndex() {
    // assumption: take actions in the right-most stack
    let stackCount = this.operatorModeStateService.numberOfStacks();
    return stackCount > 0 ? stackCount - 1 : 0;
  }

  <template>
    {{consumeContext this.getRecentCardCollection}}
    <SubmodeLayout
      class='interact-submode-layout'
      @onSearchSheetClosed={{this.clearSearchSheetTrigger}}
      @onCardSelectFromSearch={{perform this.openSelectedSearchResultInStack}}
      @newFileOptions={{this.newFileOptions}}
      data-test-interact-submode
      as |search|
    >
      <div
        class={{cn
          'interact-submode'
          has-expanded-card=this.operatorModeStateService.hasAnyStackItemExpanded
        }}
        style={{this.backgroundImageStyle}}
        {{this.followRoutedLinks}}
        {{onKeyMod 'Escape' this.handleEscape}}
        {{! Ctrl+E (not Cmd+E — taken by browsers' "Use Selection for Find").
           Lowercase 'e' matches event.key, so Dvorak/AZERTY users get the
           shortcut on whatever key produces 'e' on their layout. }}
        {{onKeyMod 'ctrl+e' this.handleToggleEdit}}
      >
        {{#if this.canCreateNeighborStack}}
          <NeighborStackTriggerButton
            class='neighbor-stack-trigger stack-trigger-left'
            @triggerSide={{SearchSheetTriggers.DropCardToLeftNeighborStackButton}}
            @activeTrigger={{this.searchSheetTrigger}}
            @onTrigger={{fn
              this.showSearchWithTrigger
              search.openSearchToPrompt
            }}
          />
        {{/if}}
        <div class={{cn 'stacks' is-multi-stack=(gt this.stacks.length 1)}}>
          {{#each this.stacks as |stack stackIndex|}}
            {{#let
              (get
                this.stackBackgroundsState.differingBackgroundImageURLs
                stackIndex
              )
              as |backgroundImageURLSpecificToThisStack|
            }}
              <OperatorModeStack
                data-test-operator-mode-stack={{stackIndex}}
                class={{cn
                  'stack'
                  stack-with-bg-image=backgroundImageURLSpecificToThisStack
                }}
                style={{if
                  backgroundImageURLSpecificToThisStack
                  (htmlSafe
                    (concat
                      'background-image: url('
                      backgroundImageURLSpecificToThisStack
                      ')'
                    )
                  )
                }}
                @stackItems={{stack}}
                @stackIndex={{stackIndex}}
                {{! @glint-expect-error: fn partial application loses async return type }}
                @createCard={{fn this.createCard stackIndex}}
                @viewCard={{fn this.viewCard stackIndex}}
                @saveCard={{this.saveCard}}
                @editCard={{fn this.editCard stackIndex}}
                @deleteCard={{this.requestDeleteCard}}
                @toolContext={{this.toolService.toolContext}}
                @close={{this.close}}
                @setupStackItem={{this.setupStackItem}}
              />
            {{/let}}
          {{/each}}
        </div>
        {{#if this.canCreateNeighborStack}}
          <NeighborStackTriggerButton
            class='neighbor-stack-trigger stack-trigger-right'
            @triggerSide={{SearchSheetTriggers.DropCardToRightNeighborStackButton}}
            @activeTrigger={{this.searchSheetTrigger}}
            @onTrigger={{fn
              this.showSearchWithTrigger
              search.openSearchToPrompt
            }}
          />
        {{/if}}
        {{#if this.createFileModalShown}}
          <CreateFileModal
            @owner={{this}}
            @onCreate={{this.setupCreateFileModal}}
          />
        {{/if}}
        {{#if this.cardToDelete}}
          <DeleteModal
            @itemToDelete={{this.cardToDelete}}
            @onConfirm={{perform this.delete}}
            @onCancel={{this.onCancelDelete}}
            @isDeleteRunning={{this.delete.isRunning}}
          >
            <:content>
              Delete the
              {{if this.cardToDelete.isFile 'file' 'card'}}
              <strong>{{this.cardToDelete.title}}</strong>?
            </:content>
          </DeleteModal>
        {{/if}}
      </div>
    </SubmodeLayout>

    <style scoped>
      .interact-submode-layout {
        --submode-bar-item-outline: var(--boxel-border-flexible);
        --submode-bar-item-box-shadow: var(--boxel-deep-box-shadow);
      }

      /* The top bar floats over the stacks, and the headers of buried
         stack items peek out in the strip it covers. The bar's own box
         lets pointer events through to them; only its controls take
         clicks. */
      .interact-submode-layout :deep(.submode-layout-top-bar) {
        position: absolute;
        pointer-events: none;
      }
      .interact-submode-layout :deep(.submode-layout-top-bar > *) {
        pointer-events: auto;
      }

      .interact-submode {
        display: flex;
        justify-content: center;
        align-items: center;
        position: relative;
        background-position: center;
        background-size: cover;
        height: 100%;
      }
      /* The open notifications stand beside the stacks. */
      .stacks {
        flex: 1;
        min-width: 0;
        margin-right: var(--notification-room, 0);
        height: 100%;
        display: flex;
        justify-content: center;
        align-items: center;
      }
      .stack-with-bg-image:before {
        content: ' ';
        height: 100%;
        width: 2px;
        background-color: var(--boxel-dark);
        display: block;
        position: absolute;
        top: 0;
        left: -1px;
      }
      .stack-with-bg-image:first-child:before {
        display: none;
      }
      .neighbor-stack-trigger {
        flex: 0;
        flex-basis: var(--container-button-size);
        position: absolute;
        z-index: var(--boxel-layer-floating-button);
      }
      /* Glass-morphism effect on the background */
      .interact-submode.has-expanded-card {
        background-color: var(--boxel-light-hover-35);
        backdrop-filter: blur(10px) saturate(160%);
        -webkit-backdrop-filter: blur(10px) saturate(160%);
      }
      .interact-submode:not(.has-expanded-card)
        .stacks.is-multi-stack
        .stack:first-of-type {
        padding-right: var(--operator-mode-spacing);
      }
      .interact-submode:not(.has-expanded-card)
        .stacks.is-multi-stack
        .stack:last-of-type {
        padding-left: var(--operator-mode-spacing);
      }
      /* In a multi-stack layout, collapse the stack that doesn't hold
         the expanded card so the expanded card fills the full width. */
      .interact-submode.has-expanded-card
        .stacks
        > :deep(.operator-mode-stack:not(:has(.item.expanded))) {
        display: none;
      }
      .stack-trigger-right {
        right: calc(2px + var(--notification-room, 0px));
      }
      .stack-trigger-left {
        left: 2px;
      }
    </style>
  </template>
}

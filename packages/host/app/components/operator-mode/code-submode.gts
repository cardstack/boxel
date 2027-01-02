import { registerDestructor } from '@ember/destroyable';
import { hash } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import type Owner from '@ember/owner';
import { service } from '@ember/service';
import { capitalize } from '@ember/string';
import { buildWaiter } from '@ember/test-waiters';
import { isTesting } from '@embroider/macros';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { not } from '@cardstack/pretui/helpers';
import { dropTask, restartableTask, timeout } from 'ember-concurrency';

import perform from 'ember-concurrency/helpers/perform';

import FromElseWhere from 'ember-elsewhere/components/from-elsewhere';

import { modifier } from 'ember-modifier';

import { consume, provide } from 'ember-provide-consume-context';
import { use, resource } from 'ember-resources';
import window from 'ember-window-mock';

import { startCase } from 'lodash-es';
import { TrackedObject } from 'tracked-built-ins';

import {
  LoadingIndicator,
  ResizablePanelGroup,
} from '@cardstack/boxel-ui/components';
import { MenuItem, MenuDivider } from '@cardstack/boxel-ui/helpers';
import { File, Upload } from '@cardstack/boxel-ui/icons';

import type { CodeRef } from '@cardstack/runtime-common';
import {
  isCardDocumentString,
  isCardErrorJSONAPI,
  rri,
  RealmPaths,
  ri,
  type RealmIdentifier,
  type RealmResourceIdentifier,
  PermissionsContextName,
  GetCardContextName,
  type ResolvedCodeRef,
  type getCard,
  type LocalPath,
  CardContextName,
  hasExecutableExtension,
} from '@cardstack/runtime-common';
import { isEquivalentBodyPosition } from '@cardstack/runtime-common/schema-analysis-plugin';

import RecentFiles from '@cardstack/host/components/editor/recent-files';
import CodeSubmodeEditorIndicator from '@cardstack/host/components/operator-mode/code-submode/editor-indicator';
import ModuleInspector from '@cardstack/host/components/operator-mode/code-submode/module-inspector';

import consumeContext from '@cardstack/host/helpers/consume-context';
import type { FileResource } from '@cardstack/host/resources/file';
import type {
  ModuleDeclaration,
  State as ModuleState,
} from '@cardstack/host/resources/module-contents';
import type CapabilitiesService from '@cardstack/host/services/capabilities';
import type CardService from '@cardstack/host/services/card-service';
import type CodeSemanticsService from '@cardstack/host/services/code-semantics-service';
import type FileUploadService from '@cardstack/host/services/file-upload';
import type HostRouteLinksService from '@cardstack/host/services/host-route-links';
import type LoaderService from '@cardstack/host/services/loader-service';
import type NetworkService from '@cardstack/host/services/network';
import type {
  FileVersion,
  default as OpenFileSavesService,
} from '@cardstack/host/services/open-file-saves';
import type { FileView } from '@cardstack/host/services/operator-mode-state-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type PlaygroundPanelService from '@cardstack/host/services/playground-panel-service';
import type RealmService from '@cardstack/host/services/realm';
import type RecentFilesService from '@cardstack/host/services/recent-files-service';
import type SpecPanelService from '@cardstack/host/services/spec-panel-service';
import type StoreService from '@cardstack/host/services/store';
import {
  cardDefinitionsInModule,
  cardsInEntries,
  cardsUsingDefinitionsQuery,
} from '@cardstack/host/utils/cards-using-module';
import type { SearchResultKind } from '@cardstack/host/utils/search/types';

import {
  CodeModePanelWidths,
  CodeModePanelHeights,
} from '../../utils/local-storage-keys';
import { runWhileActive } from '../../utils/run-while-active';
import FileTree from '../editor/file-tree';

import CardURLBar from './card-url-bar';
import CodeEditor from './code-editor';
import InnerContainer from './code-submode/inner-container';
import CodeSubmodeLeftPanelToggle from './code-submode/left-panel-toggle';
import CreateFileModal, {
  type FileType,
  newFileTypes,
} from './create-file-modal';
import DeleteModal from './delete-modal';
import DetailPanel from './detail-panel';

import SubmodeLayout from './submode-layout';

import type { NewFileOptions } from './new-file-button';
import type {
  BaseDef,
  CardDef,
  Format,
  CardContext,
} from '@cardstack/base/card-api';
import type { SpecType } from '@cardstack/base/spec';

interface Signature {
  Args: {
    saveSourceOnClose: (
      id: RealmResourceIdentifier,
      content: string,
      version: FileVersion,
    ) => void;
  };
}

type PanelWidths = {
  rightPanel: number;
  codeEditorPanel: number;
  leftPanel: number;
  emptyCodeModePanel: number;
};

type PanelHeights = {
  filePanel: number;
  recentPanel: number;
};

// 14rem as a percentage of the layout width, at the current window size
function leftPanelDefaultWidth() {
  return (
    ((14.0 * parseFloat(getComputedStyle(document.documentElement).fontSize)) /
      (document.documentElement.clientWidth - 40 - 36)) *
    100
  );
}
const defaultLeftPanelWidth = leftPanelDefaultWidth();
const defaultPanelWidths: PanelWidths = {
  // 14rem as a fraction of the layout width
  leftPanel: defaultLeftPanelWidth,
  codeEditorPanel: (100 - defaultLeftPanelWidth) / 2,
  rightPanel: (100 - defaultLeftPanelWidth) / 2,
  emptyCodeModePanel: 100 - defaultLeftPanelWidth,
};

const ApproximateRecentPanelDefaultPercentage =
  ((43 + 40 * 3.5) / (document.documentElement.clientHeight - 140)) * 100; // room for about 3.5 recent files
const defaultPanelHeights: PanelHeights = {
  filePanel: 100 - ApproximateRecentPanelDefaultPercentage,
  recentPanel: ApproximateRecentPanelDefaultPercentage,
};

const waiter = buildWaiter('code-submode:waiter');

const CARDS_USING_LIST_LENGTH = 5;
const CARDS_USING_PAGE_SIZE = 100;

type CardsUsingLookup =
  | { file: URL; state: 'loading' | 'none' | 'failed' }
  | { file: URL; state: 'found'; cards: CardsUsingDefinition };

interface CardsUsingDefinition {
  definitions: ResolvedCodeRef[];
  realmURL: string;
  total: number;
  titles: string[];
}

function urlToFilename(url: URL) {
  if (url) {
    return decodeURIComponent(url.href?.split('/').pop() ?? '');
  }
  return undefined;
}

export default class CodeSubmode extends Component<Signature> {
  @consume(GetCardContextName) declare private getCard: getCard;
  @consume(CardContextName) declare private cardContext: CardContext;

  @service declare private capabilities: CapabilitiesService;
  @service declare private cardService: CardService;
  @service declare private codeSemanticsService: CodeSemanticsService;
  @service('file-upload') declare private fileUpload: FileUploadService;
  @service('host-route-links')
  declare private hostRouteLinks: HostRouteLinksService;
  @service declare private loaderService: LoaderService;
  @service declare private network: NetworkService;
  @service declare private openFileSaves: OpenFileSavesService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private playgroundPanelService: PlaygroundPanelService;
  @service declare private recentFilesService: RecentFilesService;
  @service declare private realm: RealmService;
  @service declare private specPanelService: SpecPanelService;
  @service declare private store: StoreService;

  @tracked private loadFileError: string | null = null;
  @tracked private userHasDismissedURLError = false;
  @tracked private sourceFileIsSaving = false;
  @tracked private writeError: string | undefined;
  @tracked private isCreateModalOpen = false;
  @tracked private itemToDelete: CardDef | URL | null | undefined;
  @tracked private cardsUsingLookup: CardsUsingLookup | undefined;
  @tracked private alsoDeleteCardsUsingItem = true;
  @tracked private deleteError: string | undefined;
  @tracked private cardResource: ReturnType<getCard> | undefined;

  private defaultPanelWidths: PanelWidths;
  // A file tree saved as collapsed (0) loads with no size to reopen at, so a
  // double-click on its handle would open it at half the window. Its minimum
  // gives the group the 14rem default to reopen at.
  private leftPanelMinSize: number | undefined;
  private defaultPanelHeights: PanelHeights;
  private updateCursorByName:
    | ((name: string, fieldName?: string) => void)
    | undefined;

  private createFileModal: CreateFileModal | undefined;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.operatorModeStateService.subscribeToOpenFileStateChanges(this);
    this.codeSemanticsService.setOnModuleEditCallback(this.onModuleEdit);

    let persistedDefaultPanelWidths = window.localStorage.getItem(
      CodeModePanelWidths,
    )
      ? // @ts-ignore Type 'null' is not assignable to type 'string'
        JSON.parse(window.localStorage.getItem(CodeModePanelWidths))
      : null;
    let persistedDefaultPanelHeights = window.localStorage.getItem(
      CodeModePanelHeights,
    )
      ? // @ts-ignore Type 'null' is not assignable to type 'string'
        JSON.parse(window.localStorage.getItem(CodeModePanelHeights))
      : null;
    let sum = (obj: Record<string, number>) =>
      Object.values(obj).reduce(
        (sum, value) => sum + (value ? Number(value.toFixed(0)) : 0),
        0,
      );

    this.defaultPanelWidths =
      persistedDefaultPanelWidths &&
      sum({
        ...persistedDefaultPanelWidths,
        emptyCodeModePanel: this.codePath
          ? 0
          : persistedDefaultPanelWidths.emptyCodeModePanel,
        codeEditorPanel: !this.codePath
          ? 0
          : persistedDefaultPanelWidths.codeEditorPanel,
        rightPanel: !this.codePath ? 0 : persistedDefaultPanelWidths.rightPanel,
      }) <= 100
        ? persistedDefaultPanelWidths
        : // Copy rather than alias. The layout callbacks below mutate whichever
          // object lands here, and `defaultPanelWidths` is module-level state
          // shared by every instance that ever falls back to it — mutating it
          // would make one instance's final layout the next one's starting
          // point, with nothing but a page load to clear it.
          { ...defaultPanelWidths };
    // Capped at half the group: reopening takes at most half from the others,
    // so a larger minimum in a narrow window would leave the tree closed.
    this.leftPanelMinSize = this.defaultPanelWidths.leftPanel
      ? undefined
      : Math.min(leftPanelDefaultWidth(), 50);
    this.defaultPanelHeights =
      persistedDefaultPanelHeights && sum(persistedDefaultPanelHeights) <= 100
        ? persistedDefaultPanelHeights
        : { ...defaultPanelHeights };

    registerDestructor(this, () => {
      this.operatorModeStateService.unsubscribeFromOpenFileStateChanges(this);
      this.codeSemanticsService.clearOnModuleEditCallback(this.onModuleEdit);
    });
  }

  // you cannot consume context in the constructor. the provider is wired up
  //  as part of the DOM rendering
  private makeCardResource = () => {
    this.cardResource = this.getCard(this, () => {
      if (!this.codePath || this.codePath.split('.').pop() !== 'json') {
        return undefined;
      }
      // this includes all JSON files, but the card resource is smart enough
      // to skip JSON that are not card instances
      return this.codePath.replace(/\.json$/, '');
    });
  };

  private get card() {
    return this.cardResource?.card;
  }

  private get cardError() {
    return this.cardResource?.cardError?.meta
      ? this.cardResource?.cardError
      : undefined;
  }

  @action setFileView(view: FileView) {
    this.operatorModeStateService.updateFileView(view);
  }

  private get realmURL() {
    return this.operatorModeStateService.realmURL;
  }

  private get canWriteToRealm() {
    return this.realm.canWrite(this.realmURL);
  }

  private get isCard() {
    return (
      this.isReady &&
      this.readyFile.name.endsWith('.json') &&
      isCardDocumentString(this.readyFile.content)
    );
  }

  get fileView() {
    return this.operatorModeStateService.state.fileView;
  }

  private get isFileOpen() {
    return !!(
      this.codeSemanticsService.codePath &&
      this.currentOpenFile?.state !== 'not-found'
    );
  }

  private get currentOpenFile() {
    return this.codeSemanticsService.currentOpenFile;
  }

  private get isReady() {
    return this.codeSemanticsService.isReady;
  }

  private get isLoading() {
    return this.currentOpenFile?.state === 'loading';
  }

  private get readyFile() {
    return this.codeSemanticsService.readyFile;
  }

  @action private resetLoadFileError() {
    this.loadFileError = null;
  }

  @action private dismissURLError() {
    this.userHasDismissedURLError = true;
  }

  @action private onModuleEdit(state: ModuleState) {
    let editedDeclaration = state.declarations.find(
      (newDeclaration: ModuleDeclaration) => {
        return this.selectedDeclaration
          ? this.selectedDeclaration.localName !== newDeclaration.localName &&
              isEquivalentBodyPosition(
                this.selectedDeclaration.path,
                newDeclaration.path,
              )
          : false;
      },
    );
    if (editedDeclaration) {
      this.goToDefinition(undefined, editedDeclaration.localName);
    }
  }

  // Adapter getter for components that expect the resource interface
  private get moduleAnalysis() {
    let file = this.isModule ? this.readyFile : undefined;
    let isModule = this.isModule;

    return {
      declarations: this.codeSemanticsService.getDeclarations(file, isModule),
      moduleError: this.codeSemanticsService.getModuleError(file, isModule),
      isLoading: this.codeSemanticsService.getIsLoading(file, isModule),
    };
  }

  private get selectedCardOrField() {
    return this.codeSemanticsService.selectedCardOrField;
  }

  private get selectedCodeRef(): ResolvedCodeRef | undefined {
    return this.codeSemanticsService.selectedCodeRef;
  }

  private get itemToDeleteAsCard() {
    return this.itemToDelete as CardDef;
  }

  private get itemToDeleteAsFile() {
    return this.itemToDelete as URL;
  }

  @action
  private selectDeclaration(dec: ModuleDeclaration) {
    this.goToDefinition(undefined, dec.localName);
  }

  @action
  private async goToDefinitionAndResetCursorPosition(
    codeRef: CodeRef | undefined,
    localName: string | undefined,
    fieldName?: string,
  ) {
    await this.goToDefinition(codeRef, localName, fieldName);
    if (this.codePath) {
      let codePath = this.codePath;
      this.recentFilesService.updateCursorPositionByURL(
        hasExecutableExtension(codePath) ? codePath : `${codePath}.gts`,
        undefined,
      );
    }
  }

  @action
  private async goToDefinition(
    codeRef: CodeRef | undefined,
    localName: string | undefined,
    fieldName?: string,
  ) {
    await this.operatorModeStateService.updateCodePathWithSelection({
      codeRef,
      localName,
      fieldName,
      onLocalSelection: this.updateCursorByName,
    });
    this.specPanelService.setSelection(null);
  }

  // Edits the realm refused to save over a newer version of the open file.
  private get hasRefusedEdits() {
    let { codePath } = this.operatorModeStateService.state;
    return Boolean(
      codePath && this.openFileSaves.refusedText(codePath) !== undefined,
    );
  }

  private get editorErrorMessage() {
    if (this.hasRefusedEdits) {
      return this.isSaving ? undefined : 'Not saved';
    }
    return this.writeError;
  }

  // The schema editor changes the loaded source, not the editor's text, so it
  // waits until refused edits are settled.
  private get isSchemaReadOnly() {
    return this.isReadOnly || this.hasRefusedEdits;
  }

  private get isSaving() {
    return (
      this.sourceFileIsSaving || !!this.cardResource?.autoSaveState?.isSaving
    );
  }

  @action
  private onSourceFileSave(status: 'started' | 'finished') {
    this.sourceFileIsSaving = status === 'started';
  }

  @action
  private onWriteError(message: string | undefined) {
    this.writeError = message;
  }

  @action
  private onHorizontalLayoutChange(layout: number[]) {
    if (layout.length > 2) {
      this.defaultPanelWidths.leftPanel = layout[0];
      this.defaultPanelWidths.codeEditorPanel = layout[1];
      this.defaultPanelWidths.rightPanel = layout[2];
    } else {
      this.defaultPanelWidths.leftPanel = layout[0];
      this.defaultPanelWidths.emptyCodeModePanel = layout[1];
    }

    window.localStorage.setItem(
      CodeModePanelWidths,
      JSON.stringify(this.defaultPanelWidths),
    );
  }

  @action
  private onVerticalLayoutChange(layout: number[]) {
    this.defaultPanelHeights.filePanel = layout[0];
    this.defaultPanelHeights.recentPanel = layout[1];

    window.localStorage.setItem(
      CodeModePanelHeights,
      JSON.stringify(this.defaultPanelHeights),
    );
  }

  private get menuItems(): (MenuItem | MenuDivider)[] {
    let items: (MenuItem | MenuDivider)[] = newFileTypes.flatMap(
      ({ id, icon, description, extension }) => {
        if (
          id === 'duplicate-instance' ||
          id === 'spec-instance' ||
          id === 'file-definition'
        ) {
          return [];
        }
        let displayName = capitalize(startCase(id));
        return [
          new MenuItem({
            label: displayName,
            action: () => this.createFile.perform({ id, displayName }),
            subtext: description,
            icon,
            postscript: extension,
          }),
        ];
      },
    );
    // An upload needs a destination realm, so the entry (and its divider)
    // only appears once the current file's realm is known.
    if (this.operatorModeStateService.realmURL) {
      items.push(new MenuDivider());
      items.push(
        new MenuItem({
          label: 'Upload File…',
          action: () => this.triggerUploadFile(),
          icon: Upload,
        }),
      );
    }
    return items;
  }

  private get newFileOptions(): NewFileOptions {
    return {
      menuItems: this.menuItems,
      isDisabled: this.isCreateModalOpen,
      onClose: this.operatorModeStateService.setNewFileDropdownClosed,
    };
  }

  onStateChange(state: FileResource['state']) {
    this.userHasDismissedURLError = false;
    if (state === 'ready') {
      this.loadFileError = null;
    } else {
      this.loadFileError = 'This resource does not exist';
      this.setFileView('browser');
    }
  }

  @action private setItemToDelete(item: CardDef | URL | null | undefined) {
    this.itemToDelete = item;
    this.cardsUsingLookup = undefined;
    this.alsoDeleteCardsUsingItem = true;
    this.deleteError = undefined;
    if (item instanceof URL && hasExecutableExtension(item.href)) {
      this.cardsUsingLookup = { file: item, state: 'loading' };
      this.findCardsUsingItemToDelete.perform(item);
    } else {
      this.findCardsUsingItemToDelete.cancelAll();
    }
  }

  private get cardsUsingItemToDelete() {
    let lookup = this.cardsUsingLookup;
    return lookup?.state === 'found' ? lookup.cards : undefined;
  }

  private get isFindingCardsUsingItemToDelete() {
    return this.cardsUsingLookup?.state === 'loading';
  }

  private get couldNotFindCardsUsingItemToDelete() {
    return this.cardsUsingLookup?.state === 'failed';
  }

  @action private toggleAlsoDeleteCardsUsingItem(event: Event) {
    this.alsoDeleteCardsUsingItem = (event.target as HTMLInputElement).checked;
  }

  private findCardsUsingItemToDelete = restartableTask(async (file: URL) => {
    let lookup = await this.withTestWaiters(() => this.findCardsUsing(file));
    // A lookup for a file the dialog has since moved on from is dropped:
    // cancelling the task does not stop the search it awaited.
    if (this.cardsUsingLookup?.file === file) {
      this.cardsUsingLookup = lookup;
    }
  });

  private async findCardsUsing(file: URL): Promise<CardsUsingLookup> {
    let realmURL = this.operatorModeStateService.realmURL;
    let definitions;
    try {
      definitions = await cardDefinitionsInModule(
        this.loaderService.loader,
        file,
        (identifier) => this.network.virtualNetwork.toURLHref(identifier),
      );
    } catch (error) {
      // A module that doesn't load leaves no working cards to break.
      console.warn(`Could not load ${file.href}`, error);
      return { file, state: 'none' };
    }
    if (definitions.length === 0) {
      return { file, state: 'none' };
    }
    try {
      let doc = await this.store.searchEntries(
        cardsUsingDefinitionsQuery(definitions, {
          number: 0,
          size: CARDS_USING_LIST_LENGTH,
        }),
        [realmURL],
      );
      let total = doc.meta.page.total;
      return total > 0
        ? {
            file,
            state: 'found',
            cards: {
              definitions,
              realmURL,
              total,
              titles: cardsInEntries(doc).map((card) => card.title),
            },
          }
        : { file, state: 'none' };
    } catch (error) {
      console.warn(`Could not find the cards that use ${file.href}`, error);
      return { file, state: 'failed' };
    }
  }

  // Every page is read before anything is deleted, so deleting never shifts
  // the pages still to be read.
  private async idsOfCardsUsing({
    definitions,
    realmURL,
  }: CardsUsingDefinition) {
    let ids: string[] = [];
    for (let number = 0; ; number++) {
      let doc = await this.store.searchEntries(
        cardsUsingDefinitionsQuery(definitions, {
          number,
          size: CARDS_USING_PAGE_SIZE,
        }),
        [realmURL],
      );
      ids.push(...cardsInEntries(doc).map((card) => card.id));
      if (
        doc.data.length === 0 ||
        (number + 1) * CARDS_USING_PAGE_SIZE >= doc.meta.page.total
      ) {
        return ids;
      }
    }
  }

  private get cardsUsingSummary() {
    let total = this.cardsUsingItemToDelete?.total ?? 0;
    return total === 1
      ? '1 card uses this definition and will stop loading:'
      : `${total} cards use this definition and will stop loading:`;
  }

  private get moreCardsUsingLabel() {
    let using = this.cardsUsingItemToDelete;
    let more = using ? using.total - using.titles.length : 0;
    return more > 0 ? `and ${more} more` : undefined;
  }

  private get alsoDeleteCardsLabel() {
    let total = this.cardsUsingItemToDelete?.total ?? 0;
    return total === 1
      ? 'Also delete this card'
      : `Also delete these ${total} cards`;
  }

  @action private deleteFileInTree(entryPath: LocalPath) {
    let url = new URL(entryPath, this.realmURL);
    this.setItemToDelete(url);
  }

  @action private onCancelDelete() {
    this.findCardsUsingItemToDelete.cancelAll();
    this.cardsUsingLookup = undefined;
    this.itemToDelete = undefined;
  }

  // dropTask will ignore any subsequent delete requests until the one in progress is done
  private delete = dropTask(async () => {
    let item = this.itemToDelete;
    if (!item) {
      return;
    }
    if (!(item instanceof URL)) {
      if (!item.id) {
        this.itemToDelete = undefined;
        // the card isn't actually saved yet, so do nothing
        return;
      }
    }

    if (!(item instanceof URL)) {
      let card = item;
      await this.withTestWaiters(async () => {
        await this.operatorModeStateService.deleteCard(card.id);
        this.playgroundPanelService.removeSelectionsByCardId(card.id);
      });
    } else {
      let file = item;
      // Delete stays disabled until the lookup settles, so this is the
      // answer the dialog showed. The cards are read again here: every card
      // using the definition when Delete is pressed goes with it.
      let cardsUsing = this.alsoDeleteCardsUsingItem
        ? this.cardsUsingItemToDelete
        : undefined;
      let kept = false;
      await this.withTestWaiters(async () => {
        if (cardsUsing) {
          let failed = await this.deleteCardsUsing(cardsUsing);
          if (failed > 0) {
            // Keep the definition, so the cards that are left still load.
            this.deleteError =
              failed === 1
                ? '1 card could not be deleted, so the definition was kept. Try again.'
                : `${failed} cards could not be deleted, so the definition was kept. Try again.`;
            kept = true;
            return;
          }
        }
        // TODO: This is a side effect of the recent-file service making assumptions about
        // what realm we are in. we should refactor that so that callers have to tell
        // it the realm of the file in question
        let realmURL = new URL(this.operatorModeStateService.realmURL);

        if (realmURL) {
          let realmPaths = new RealmPaths(realmURL);
          let filePath = realmPaths.local(file);
          this.recentFilesService.removeRecentFile(filePath);
        }
        await this.cardService.deleteSource(file);
        if (file.href.endsWith('.json')) {
          this.playgroundPanelService.removeSelectionsByCardId(
            file.href.replace('.json', ''),
          );
        }
      });
      if (kept) {
        // Leave the dialog open on the error; its lookup now counts only
        // the cards that are left.
        this.setItemToDeleteKeepingError(file);
        return;
      }
    }

    let recentFile = this.recentFilesService.recentFiles[0];
    if (recentFile) {
      let recentFileUrl = `${recentFile.realmURL}${recentFile.filePath}`;

      await this.operatorModeStateService.updateCodePath(
        new URL(recentFileUrl),
      );
    } else {
      await this.operatorModeStateService.updateCodePath(null);
    }

    await timeout(500); // task running message can be displayed long enough for the user to read it
    this.itemToDelete = undefined;
  });

  // Deletes every card it can, and answers how many it could not.
  private async deleteCardsUsing(cardsUsing: CardsUsingDefinition) {
    let realmPaths = new RealmPaths(new URL(cardsUsing.realmURL));
    let failed = 0;
    let ids: string[];
    try {
      ids = await this.idsOfCardsUsing(cardsUsing);
    } catch (error) {
      console.warn('Could not find the cards to delete', error);
      return cardsUsing.total;
    }
    for (let id of ids) {
      try {
        await this.operatorModeStateService.deleteCard(id);
      } catch (error) {
        console.warn(`Could not delete ${id}`, error);
        failed++;
        continue;
      }
      this.recentFilesService.removeRecentFile(
        realmPaths.local(new URL(`${id}.json`)),
      );
      this.playgroundPanelService.removeSelectionsByCardId(id);
    }
    return failed;
  }

  private setItemToDeleteKeepingError(file: URL) {
    let error = this.deleteError;
    this.setItemToDelete(file);
    this.deleteError = error;
  }

  // dropTask will ignore any subsequent create file requests until the one in progress is done
  private createFile = dropTask(
    async (
      fileType: FileType,
      definitionClass?: {
        displayName: string;
        ref: ResolvedCodeRef;
        specType?: SpecType;
      },
      sourceInstance?: CardDef,
    ) => {
      if (!this.createFileModal) {
        throw new Error(`bug: CreateFileModal not instantiated`);
      }

      let sourceURLs = [
        sourceInstance?.id,
        definitionClass?.ref?.module,
      ].filter(Boolean) as string[] | [];

      let destinationRealm: URL | undefined =
        this.operatorModeStateService.getWritableRealmURL(sourceURLs);
      let directory: string | undefined;

      // An instance of a type in a realm this session may read but not
      // write is created there, in the directory being browsed, when the
      // realm's policy lets it create the type somewhere in it.
      let openRealm = this.operatorModeStateService.realmURL;
      if (
        fileType.id === 'card-instance' &&
        definitionClass &&
        !this.realm.canWrite(openRealm) &&
        this.realm.canRead(openRealm)
      ) {
        let paths = await this.capabilities.grantedPaths(
          openRealm,
          definitionClass.ref,
          'create',
        );
        if (this.capabilities.grantsCreateDirectory(paths)) {
          destinationRealm = new URL(openRealm);
          let browsing =
            this.operatorModeStateService.codePathRelativeToRealm ?? '';
          directory = browsing.slice(0, browsing.lastIndexOf('/') + 1);
        }
      }

      if (!destinationRealm) {
        throw new Error('No writable realm found');
      }

      this.isCreateModalOpen = true;
      let url = await this.createFileModal.createNewFile(
        fileType,
        new URL(destinationRealm),
        definitionClass,
        sourceInstance,
        { directory },
      );
      this.isCreateModalOpen = false;
      if (url) {
        await this.operatorModeStateService.updateCodePath(url);
        // Previewed to edit only where the store saves its edits: in a realm
        // this session may write, or under an `update` grant on the card.
        let canEdit =
          await this.operatorModeStateService.canEditCardOnceAnswered(
            url.href.replace(/\.json$/, ''),
          );
        this.setCardPreviewFormat(canEdit ? 'edit' : 'isolated');
      }
    },
  );

  @action
  private triggerUploadFile() {
    // The menu omits this entry when no realm is known, so the guard is a
    // no-op backstop rather than an error path.
    let realm = this.operatorModeStateService.realmURL;
    if (!realm) {
      return;
    }
    this.uploadFiles.perform(ri(realm)).catch((error) => {
      console.error('Unexpected error during file upload', error);
    });
  }

  private uploadFiles = dropTask(async (realm: RealmIdentifier) => {
    let results = await this.fileUpload.pickAndUploadFiles(realm);
    let firstSuccess = results.find((fileDef) => fileDef?.url);
    if (firstSuccess?.url) {
      await this.operatorModeStateService.updateCodePath(
        new URL(firstSuccess.url),
      );
    }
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

  private setupCreateFileModal = (createFileModal: CreateFileModal) => {
    this.createFileModal = createFileModal;
  };

  private setupCodeEditor = (
    updateCursorByName: (name: string, fieldName?: string) => void,
  ) => {
    this.updateCursorByName = updateCursorByName;
  };

  @action private async openSearchResultInEditor(
    cardId: string,
    kind?: SearchResultKind,
  ) {
    // A card instance's id is the URL without `.json`, so its source file is
    // `<id>.json`; a file result's id is already the real file URL and opens
    // as-is. The search result carries its own card/file `kind`, so the target
    // is resolved from that rather than guessed from the id string. `kind` is
    // absent only for a selection that never came from a search entry — fall
    // back to the id's own `.json` shape there.
    let codePath =
      kind === 'file'
        ? rri(cardId)
        : rri(cardId.endsWith('.json') ? cardId : `${cardId}.json`);
    // Close first: resolving the canonical path is a network round-trip.
    this.operatorModeStateService.closeWorkspaceChooser();
    await this.operatorModeStateService.updateCodePath(codePath);
  }

  // While code mode shows, a plain click on a link to a routed address or
  // to a card's own URL, such as one in a card's preview, opens the card's
  // file here, as a click on a linked card in the preview does. An address
  // the app can't show opens in a new tab, so the editor stays open. See
  // `HostRouteLinksService.followRoutedLinks`.
  private followRoutedLinks = modifier((element: HTMLElement) =>
    this.hostRouteLinks.followRoutedLinks(element.ownerDocument, {
      // `cardHref` is always a card's URL, which has no `.json`, and which
      // can have a dot (`Milestone/v1.2`).
      opener: () => (cardHref) => {
        void this.operatorModeStateService.updateCodePath(
          rri(`${cardHref}.json`),
        );
      },
      load: (href) => {
        window.open(href, '_blank', 'noopener,noreferrer');
      },
    }),
  );

  get cardPreviewFormat() {
    return this.operatorModeStateService.state.cardPreviewFormat;
  }

  @action private setCardPreviewFormat(format: Format) {
    this.operatorModeStateService.updateCardPreviewFormat(format);
  }

  private get isNonModuleFile() {
    return !this.isModule && !isCardDocumentString(this.readyFile.content);
  }

  @use private fileDefResource = resource(({ on }) => {
    let state = new TrackedObject<{
      value: BaseDef | undefined;
      isLoading: boolean;
      error: unknown;
    }>({
      value: undefined,
      isLoading: false,
      error: undefined,
    });
    if (!this.isNonModuleFile) {
      return state;
    }
    let store = this.store;
    let fileUrl = this.readyFile.url;
    state.isLoading = true;
    runWhileActive(on, async (isActive) => {
      try {
        let result = await store.get(fileUrl, { type: 'file-meta' });
        if (!isActive()) {
          return;
        }
        if (isCardErrorJSONAPI(result)) {
          state.error = result;
          state.value = undefined;
        } else {
          state.value = result as unknown as BaseDef;
          state.error = undefined;
        }
      } catch (e) {
        if (!isActive()) {
          return;
        }
        state.error = e;
        state.value = undefined;
      } finally {
        if (isActive()) {
          state.isLoading = false;
        }
      }
    });
    return state;
  });

  get isReadOnly() {
    return (
      !this.realm.canWrite(this.readyFile.url) ||
      this.fileDefResource?.isLoading
    );
  }

  @provide(PermissionsContextName)
  get permissions() {
    // A card's preview may edit it where an update grant covers it; the
    // source itself stays read-only (`isReadOnly`).
    return this.isCard
      ? this.operatorModeStateService.cardPermissions(this.readyFile.url)
      : this.realm.permissions(this.readyFile.url);
  }

  get itemToDeleteId() {
    if (!this.itemToDelete) {
      return '';
    }
    return this.itemToDelete instanceof URL
      ? this.itemToDelete.href
      : this.itemToDelete.id;
  }

  get selectedDeclaration(): ModuleDeclaration | undefined {
    return this.codeSemanticsService.selectedDeclaration;
  }

  get isIncompatibleFile() {
    return this.codeSemanticsService.isIncompatibleFile;
  }

  get isModule() {
    return this.codeSemanticsService.isModule;
  }

  get codePath() {
    return this.codeSemanticsService.codePath;
  }

  private get scrollPositionKey() {
    return this.operatorModeStateService.state.codePath ?? undefined;
  }

  <template>
    {{consumeContext this.makeCardResource}}
    <SubmodeLayout
      class='code-submode-layout'
      @onCardSelectFromSearch={{this.openSearchResultInEditor}}
      @selectedCardRef={{this.selectedCodeRef}}
      @newFileOptions={{this.newFileOptions}}
      data-test-code-submode
    >
      <:topBar>
        <CardURLBar
          @loadFileError={{this.loadFileError}}
          @resetLoadFileError={{this.resetLoadFileError}}
          @userHasDismissedError={{this.userHasDismissedURLError}}
          @dismissURLError={{this.dismissURLError}}
          @realmURL={{this.realmURL}}
        />
      </:topBar>
      <:default as |search|>
        <div
          class='code-mode'
          {{this.followRoutedLinks}}
          data-test-code-mode
          data-test-save-idle={{not this.isSaving}}
        >
          <ResizablePanelGroup
            @orientation='horizontal'
            @onLayoutChange={{this.onHorizontalLayoutChange}}
            class='columns'
            as |ResizablePanel ResizeHandle|
          >
            <ResizablePanel
              @defaultSize={{this.defaultPanelWidths.leftPanel}}
              @minSize={{this.leftPanelMinSize}}
            >
              <div class='column'>
                <ResizablePanelGroup
                  @orientation='vertical'
                  @onLayoutChange={{this.onVerticalLayoutChange}}
                  @reverseCollapse={{true}}
                  as |VerticallyResizablePanel VerticallyResizeHandle|
                >
                  <VerticallyResizablePanel
                    @defaultSize={{this.defaultPanelHeights.filePanel}}
                  >
                    <CodeSubmodeLeftPanelToggle
                      @realmURL={{this.realmURL}}
                      @fileView={{this.fileView}}
                      @setFileView={{this.setFileView}}
                      @isFileOpen={{this.isFileOpen}}
                      @selectedDeclaration={{this.selectedDeclaration}}
                    >
                      <:inspector>
                        {{#if this.isReady}}
                          <DetailPanel
                            @moduleAnalysis={{this.moduleAnalysis}}
                            @cardInstance={{this.card}}
                            @readyFile={{this.readyFile}}
                            @selectedDeclaration={{this.selectedDeclaration}}
                            @selectDeclaration={{this.selectDeclaration}}
                            @delete={{this.setItemToDelete}}
                            @goToDefinition={{this.goToDefinitionAndResetCursorPosition}}
                            @createFile={{perform this.createFile}}
                            @openSearch={{search.openSearchToResults}}
                            @cardError={{this.cardError}}
                          />
                        {{else if this.isLoading}}
                          <LoadingIndicator class='loading-indicator' />
                        {{/if}}
                      </:inspector>
                      <:browser>
                        <FileTree
                          @realmURL={{this.realmURL}}
                          @selectedFile={{this.operatorModeStateService.codePathRelativeToRealm}}
                          @openDirs={{this.operatorModeStateService.currentRealmOpenDirs}}
                          @onFileSelected={{this.operatorModeStateService.onFileSelected}}
                          @onDirectorySelected={{this.operatorModeStateService.toggleOpenDir}}
                          @onDeleteFile={{if
                            this.canWriteToRealm
                            this.deleteFileInTree
                          }}
                          @scrollPositionKey={{this.scrollPositionKey}}
                        />
                      </:browser>
                    </CodeSubmodeLeftPanelToggle>
                  </VerticallyResizablePanel>
                  <VerticallyResizeHandle class='handle' />
                  <VerticallyResizablePanel
                    @defaultSize={{this.defaultPanelHeights.recentPanel}}
                    @minSize={{20}}
                  >
                    <InnerContainer
                      class='recent-files-panel'
                      as |InnerContainerContent InnerContainerHeader|
                    >
                      <InnerContainerHeader aria-label='Recent Files Header'>
                        Recent Files
                      </InnerContainerHeader>
                      <InnerContainerContent>
                        <RecentFiles />
                      </InnerContainerContent>
                    </InnerContainer>
                  </VerticallyResizablePanel>
                </ResizablePanelGroup>
              </div>
            </ResizablePanel>
            <ResizeHandle class='handle' data-test-file-tree-resize-handle />
            {{#if this.codePath}}
              <ResizablePanel
                @defaultSize={{this.defaultPanelWidths.codeEditorPanel}}
                @minSize={{20}}
              >
                <InnerContainer class='monaco-editor-panel'>
                  {{#if this.isReady}}
                    <CodeEditor
                      @file={{this.currentOpenFile}}
                      @moduleAnalysis={{this.moduleAnalysis}}
                      @selectedDeclaration={{this.selectedDeclaration}}
                      @saveSourceOnClose={{@saveSourceOnClose}}
                      @selectDeclaration={{this.selectDeclaration}}
                      @onFileSave={{this.onSourceFileSave}}
                      @onWriteError={{this.onWriteError}}
                      @onSetup={{this.setupCodeEditor}}
                      @isReadOnly={{this.isReadOnly}}
                    />

                    <CodeSubmodeEditorIndicator
                      @isSaving={{this.isSaving}}
                      @isReadOnly={{this.isReadOnly}}
                      @errorMessage={{this.editorErrorMessage}}
                    />
                  {{else if this.isLoading}}
                    <LoadingIndicator
                      @color='var(--boxel-light)'
                      class='loading-indicator'
                    />
                  {{/if}}
                </InnerContainer>
              </ResizablePanel>
              <ResizeHandle class='handle' />
              <ResizablePanel
                @defaultSize={{this.defaultPanelWidths.rightPanel}}
                {{! TODO in CS-8713: make this have a minimum width }}
                @collapsible={{false}}
              >
                <InnerContainer class='module-inspector-container'>
                  {{#if this.isReady}}
                    <ModuleInspector
                      @card={{this.card}}
                      @cardError={{this.cardError}}
                      @currentOpenFile={{this.currentOpenFile}}
                      @goToDefinitionAndResetCursorPosition={{this.goToDefinitionAndResetCursorPosition}}
                      @isCard={{this.isCard}}
                      @isIncompatibleFile={{this.isIncompatibleFile}}
                      @isModule={{this.isModule}}
                      @isReadOnly={{this.isSchemaReadOnly}}
                      @moduleAnalysis={{this.moduleAnalysis}}
                      @previewFormat={{this.cardPreviewFormat}}
                      @readyFile={{this.readyFile}}
                      @selectedCardOrField={{this.selectedCardOrField}}
                      @selectedCodeRef={{this.selectedCodeRef}}
                      @selectedDeclaration={{this.selectedDeclaration}}
                      @setPreviewFormat={{this.setCardPreviewFormat}}
                    />
                  {{else if this.isLoading}}
                    <LoadingIndicator class='loading-indicator' />
                  {{/if}}
                </InnerContainer>
              </ResizablePanel>
            {{else}}
              <ResizablePanel
                @defaultSize={{this.defaultPanelWidths.emptyCodeModePanel}}
              >
                <InnerContainer
                  class='empty-container'
                  data-test-empty-code-mode
                >
                  <File width='40' height='40' role='presentation' />
                  <h3 class='choose-file-prompt'>
                    Choose a file on the left to open it
                  </h3>
                </InnerContainer>
              </ResizablePanel>
            {{/if}}
          </ResizablePanelGroup>
        </div>
        {{#if this.itemToDelete}}
          <DeleteModal
            @itemToDelete={{hash id=this.itemToDeleteId}}
            @onConfirm={{perform this.delete}}
            @onCancel={{this.onCancelDelete}}
            @isDeleteRunning={{this.delete.isRunning}}
            @isConfirmDisabled={{this.isFindingCardsUsingItemToDelete}}
            @error={{this.deleteError}}
          >
            <:content>
              {{#if this.isCard}}
                Delete the card
                <strong>{{this.itemToDeleteAsCard.cardTitle}}</strong>?
              {{else}}
                Delete the file
                <strong>{{urlToFilename this.itemToDeleteAsFile}}</strong>?
                <div class='cards-using-status' role='status'>
                  {{#if this.isFindingCardsUsingItemToDelete}}
                    <p class='cards-using' data-test-cards-using-loading>
                      Checking which cards use this definition…
                    </p>
                  {{else if this.couldNotFindCardsUsingItemToDelete}}
                    <p class='cards-using' data-test-cards-using-failed>
                      Could not check which cards use this definition. Any that
                      do will stop loading.
                    </p>
                  {{else if this.cardsUsingItemToDelete}}
                    <div class='cards-using' data-test-cards-using-definition>
                      {{this.cardsUsingSummary}}
                      <ul class='cards-using-list'>
                        {{#each this.cardsUsingItemToDelete.titles as |title|}}
                          <li data-test-card-using-definition>{{title}}</li>
                        {{/each}}
                        {{#if this.moreCardsUsingLabel}}
                          <li>{{this.moreCardsUsingLabel}}</li>
                        {{/if}}
                      </ul>
                      <label class='also-delete-cards'>
                        <input
                          type='checkbox'
                          checked={{this.alsoDeleteCardsUsingItem}}
                          {{on 'change' this.toggleAlsoDeleteCardsUsingItem}}
                          data-test-also-delete-cards
                        />
                        {{this.alsoDeleteCardsLabel}}
                      </label>
                    </div>
                  {{/if}}
                </div>
              {{/if}}
            </:content>
          </DeleteModal>
        {{/if}}
      </:default>
    </SubmodeLayout>

    <CreateFileModal @owner={{this}} @onCreate={{this.setupCreateFileModal}} />
    <FromElseWhere @name='schema-editor-modal' />
    <FromElseWhere @name='playground-field-picker' />

    <style scoped>
      :global(:root) {
        --code-submode-background: #74707d;
        --code-mode-panel-background-color: #ebeaed;
        --code-mode-container-border-radius: 10px;
        --code-mode-realm-icon-size: 1.125rem;
        --code-mode-active-box-shadow: 0 3px 6px 0 rgba(0, 0, 0, 0.16);
        --monaco-background: var(--boxel-600);
        --monaco-selection-background: var(--boxel-500);
        --monaco-inactive-selection-background: var(--boxel-550);
        --monaco-readonly-background: #606060;
      }

      .code-submode-layout {
        --submode-bar-item-outline: 2px solid transparent;
        --submode-bar-item-box-shadow: none;
        background-color: var(--code-submode-background);
      }

      .code-mode {
        overflow: auto;
        flex: 1;
        box-sizing: border-box;
        padding-right: var(--notification-room, 0);
        background-color: var(--code-submode-background);
      }

      .columns {
        display: flex;
        flex-direction: row;
        flex-shrink: 0;
        height: 100%;
        border-top: 1px solid var(--boxel-dark);
      }

      .column {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp);
        height: 100%;
      }

      .handle {
        --boxel-panel-resize-separator-background-color: var(--boxel-dark);
      }

      .monaco-editor-panel {
        background-color: var(--monaco-background);
      }
      .monaco-editor-panel :deep(.binary-info) {
        --icon-color: var(--boxel-light);
        color: var(--boxel-light);
      }

      .choose-file-prompt {
        margin: 0;
        padding: var(--boxel-sp);
        font: 600 var(--boxel-font);
        letter-spacing: var(--boxel-lsp-xs);
      }

      .code-submode-layout
        :deep(
          .submode-layout-top-bar .ember-basic-dropdown-content-wormhole-origin
        ) {
        position: absolute;
      }

      .module-inspector-container {
        --boxel-format-chooser-height: var(--boxel-form-control-height);

        background-color: transparent;
      }

      .loading {
        margin: 40vh auto;
      }

      .empty-container {
        background-color: var(--boxel-light-100);
        align-items: center;
        justify-content: center;
      }

      .loading-indicator {
        height: 100%;
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
      }

      .cards-using {
        margin: var(--boxel-sp-sm) 0 0;
        font-weight: 400;
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .cards-using-list {
        margin: var(--boxel-sp-xxs) 0 0;
        padding: 0;
        list-style: none;
        font-weight: 600;
        overflow-wrap: break-word;
      }
      .also-delete-cards {
        display: inline-flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        margin-top: var(--boxel-sp-sm);
        min-height: 1.5rem;
        cursor: pointer;
      }
    </style>
  </template>
}

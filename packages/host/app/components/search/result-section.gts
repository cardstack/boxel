import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { schedule } from '@ember/runloop';
import { service } from '@ember/service';
import { buildWaiter } from '@ember/test-waiters';
import { isTesting } from '@embroider/macros';
import Component from '@glimmer/component';

import HistoryIcon from '@cardstack/boxel-icons/history';
import { eq } from '@cardstack/pretui/helpers';
import { modifier } from 'ember-modifier';
import pluralize from 'pluralize';
import { trackedFunction } from 'reactiveweb/function';

import { Button, GridContainer } from '@cardstack/boxel-ui/components';
import { cn, type FittedFormatId } from '@cardstack/boxel-ui/helpers';

import {
  ensureTrailingSlash,
  isResolvedCodeRef,
  type RenderableSearchEntryLike,
} from '@cardstack/runtime-common';
import { codeRefWithAbsoluteIdentifier } from '@cardstack/runtime-common/code-ref';

import RealmURLTooltip from '@cardstack/host/components/realm-url-tooltip';
import { urlForRealmLookup } from '@cardstack/host/lib/utils';
import type CapabilitiesService from '@cardstack/host/services/capabilities';
import type NetworkService from '@cardstack/host/services/network';
import type RealmService from '@cardstack/host/services/realm';
import { UNKNOWN_REALM_NAME } from '@cardstack/host/services/realm';
import { gridColumnCount } from '@cardstack/host/utils/grid-column-count';

import type {
  OfferToCreate,
  RealmSection,
  RecentsSection,
  SearchSheetSection,
  UrlSection,
} from '@cardstack/host/utils/search/sections';

import {
  removeCardJsonExtension,
  type NewCardArgs,
  type SearchResultKind,
} from '@cardstack/host/utils/search/types';

import { SECTION_SHOW_MORE_INCREMENT } from './constants';
import ResultTile from './result-tile';

import SearchSheetSectionHeader from './section-header';

import type { RealmSectionPager } from './realm-section-pager';

import type { ModifierLike } from '@glint/template';

// Reports how many tiles fit in a row of the grid view, on insert and
// whenever the grid is resized, so "Show More" can page by rows. Only a
// section laid out as a grid reports: the sections share one count, so one
// that falls back to a strip (no rows to show) or is collapsed must not
// overwrite what a grid measured.
const measureColumnsWaiter = buildWaiter('result-section:measure-columns');
const measureColumnsModifier = modifier(
  (
    element: HTMLElement,
    [isGrid, onColumnsChange]: [boolean, ((columns: number) => void)?],
  ) => {
    if (!isGrid || !onColumnsChange) return;
    let token: unknown = measureColumnsWaiter.beginAsync();
    let observer = new ResizeObserver(() => {
      let style = getComputedStyle(element);
      if (style.display === 'grid') {
        onColumnsChange(gridColumnCount(element));
      }
      if (token) {
        measureColumnsWaiter.endAsync(token);
        token = undefined;
      }
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (token) {
        measureColumnsWaiter.endAsync(token);
      }
    };
  },
);

// Reports that a section's grid shows one cell before its results (the
// create-new tile) while the element is rendered, so whole-row rounding
// counts it.
const leadingCellModifier = modifier(
  (
    _element: HTMLElement,
    [sectionId, onLeadingCellsChange]: [
      string | undefined,
      ((sectionId: string, cells: number) => void)?,
    ],
  ) => {
    if (!sectionId || !onLeadingCellsChange) return;
    // The count it changes was read in this render, so it's written after.
    schedule('afterRender', () => onLeadingCellsChange(sectionId, 1));
    return () =>
      schedule('afterRender', () => onLeadingCellsChange(sectionId, 0));
  },
);

// Tracks which realm URLs we've already warned about to keep the diagnostic
// to one-per-realm-per-test-run. Only populated under `isTesting()` (the
// warning is silenced in production), so growth is bounded by realms
// touched within a single test run / page session — typically a handful.
const placeholderWarnedFor = new Set<string>();

// did-insert / did-update modifier that emits a one-shot console.warn per
// realm URL when the section renders with the placeholder realm name.
// The warning lands in the browser log captured by Ember Exam, so a
// future recurrence of the realm-info race shows up in CI logs even
// without a DOM dump. Kept off the render path (no side effects in
// getters) and gated to test runs (no production logging or set growth).
const warnPlaceholderModifier = modifier(
  (
    _element: Element,
    [realmUrl, isPlaceholder]: [string | undefined, boolean],
  ) => {
    if (!isTesting()) return;
    if (!isPlaceholder || !realmUrl) return;
    if (placeholderWarnedFor.has(realmUrl)) return;
    placeholderWarnedFor.add(realmUrl);
    console.warn(
      `result-section: rendering with placeholder realm name for ${realmUrl} — realm.info() returned "${UNKNOWN_REALM_NAME}" because fetchInfo has not resolved yet. If a test failed selecting on data-test-realm here, this is the race.`,
    );
  },
);

interface Signature {
  Element: HTMLElement;
  Args: {
    section: SearchSheetSection;
    viewOption?: string;
    isCompact?: boolean;
    handleSelect: (
      selection: string | NewCardArgs,
      kind?: SearchResultKind,
    ) => void;
    isFocused?: boolean;
    isCollapsed?: boolean;
    onFocusSection?: (sectionId: string | null) => void;
    getDisplayedCount?: (sectionId: string, totalCount: number) => number;
    onShowMore?: (sectionId: string, totalCount: number) => void;
    // How many results "Show More" reveals; it ends on a whole row in the
    // grid view.
    showMoreStep?: (sectionId: string, totalCount: number) => number;
    onColumnsChange?: (columns: number) => void;
    onLeadingCellsChange?: (sectionId: string, cells: number) => void;
    // Loads a realm section's rows past the first page the main search
    // returned.
    pager?: RealmSectionPager;
    selectedCards?: (string | NewCardArgs)[];
    multiSelect?: boolean;
    offerToCreate?: OfferToCreate;
    onSubmit?: (
      selection: string | NewCardArgs,
      kind?: SearchResultKind,
    ) => void;
    // When true, the tiles render the Adorn visual treatment (teal hover
    // type-label tab + selection chip) rather than the plain grey
    // hover/selection visuals.
    adorn?: boolean;
    // The outline class yielded by the enclosing <AdornContext>, threaded
    // down to each tile.
    adornStrokeClass?: string;
    // The pre-wired label positioner yielded by the enclosing <AdornContext>,
    // threaded down to each tile.
    adornPositionLabel?: ModifierLike<{
      Element: HTMLElement;
      Args: { Positional: [cardEl: HTMLElement | undefined] };
    }>;
    // Opt-in visual variant. 'mini' forces single-strip rows, suppresses the
    // per-section "show only" toggle, and un-hides the recents count.
    variant?: 'default' | 'mini';
  };
  Blocks: {};
}

// One section of the search-results pane — a realm group, the URL-paste row, or
// the recents row. Lays its rows out into a grid of `ResultTile`s; each tile
// renders through the entry rendering surface (an entry's
// `entry.component`, or a live `CardDef` for the URL paste / live-recents
// fallback).
export default class ResultSection extends Component<Signature> {
  @service declare realm: RealmService;
  @service declare private capabilities: CapabilitiesService;
  @service declare private network: NetworkService;

  recentsIcon = HistoryIcon;

  private get loadedRealmCards(): RenderableSearchEntryLike[] {
    const section = this.realmSection;
    if (!section) return [];
    return this.args.pager?.cards ?? section.cards;
  }

  get isLoadingMore(): boolean {
    return this.args.pager?.isLoading ?? false;
  }

  get loadMoreFailed(): boolean {
    return this.args.pager?.failed ?? false;
  }

  get realmSection(): RealmSection | null {
    return this.args.section.type === 'realm' ? this.args.section : null;
  }

  get urlSection(): UrlSection | null {
    return this.args.section.type === 'url' ? this.args.section : null;
  }

  get recentsSection(): RecentsSection | null {
    return this.args.section.type === 'recents' ? this.args.section : null;
  }

  get sectionRealmName(): string | undefined {
    if (this.realmSection) {
      return this.realmSection.realmInfo.name;
    }
    if (this.urlSection) {
      return this.urlSection.realmInfo.name;
    }
    return undefined;
  }

  // Stable identifier for the realm section regardless of whether
  // `realm.info()` has resolved the user-visible name yet. When
  // `data-test-realm` (the name) is still showing the placeholder
  // ("Unknown Workspace"), this attribute pins the section to a known
  // URL so failures are diagnosable and tests can wait reliably.
  get sectionRealmUrl(): string | undefined {
    if (this.realmSection) {
      return this.realmSection.realmUrl;
    }
    if (this.urlSection) {
      return this.urlSection.realmUrl;
    }
    return undefined;
  }

  // True when the section header is showing the placeholder name returned
  // by `RealmService#info()` before its fetchInfo resolves. Surfaced as a
  // data-test attribute and consumed by `warnPlaceholderModifier`, so
  // future CI failures involving `[data-test-realm="<Name>"]` selectors
  // are immediately diagnosable (the browser log will show which realm
  // URL raced its info fetch).
  get sectionRealmInfoIsPlaceholder(): boolean {
    return this.sectionRealmName === UNKNOWN_REALM_NAME;
  }

  @action
  handleShowOnlyChange(checked: boolean) {
    const sid = this.args.section.sid;
    if (sid) {
      this.args.onFocusSection?.(checked ? sid : null);
    }
  }

  @action
  handleShowMore(totalCount: number) {
    if (this.loadMoreFailed) {
      this.args.pager?.retry();
      return;
    }
    const sid = this.args.section.sid;
    const onShowMore = this.args.onShowMore;
    if (sid && onShowMore) {
      onShowMore(sid, totalCount);
    }
  }

  get displayedRealmCards() {
    const section = this.realmSection;
    if (!section) return [];
    const sid = this.args.section.sid;
    const getDisplayedCount = this.args.getDisplayedCount;
    if (!sid || !getDisplayedCount) return section.cards;
    const limit = getDisplayedCount(sid, section.totalCount);
    return this.loadedRealmCards.slice(0, limit);
  }

  get displayedRecentsCards() {
    const section = this.recentsSection;
    if (!section) return [];
    if (this.args.isCompact) {
      // do not limit the cards in the quick menu and keep last-updated sort order
      return section.cards;
    }
    const sid = this.args.section.sid;
    const getDisplayedCount = this.args.getDisplayedCount;
    if (!sid || !getDisplayedCount) return section.cards;
    const limit = getDisplayedCount(sid, section.totalCount);
    return section.cards.slice(0, limit);
  }

  get displayedPrerenderedRecents() {
    const section = this.recentsSection;
    if (!section || section.kind !== 'prerendered') return [];
    return this.displayedRecentsCards as typeof section.cards;
  }

  get displayedLiveRecents() {
    const section = this.recentsSection;
    if (!section || section.kind !== 'live') return [];
    return this.displayedRecentsCards as typeof section.cards;
  }

  get hasMoreCards() {
    const section = this.args.section;
    const sid = this.args.section.sid;
    const getDisplayedCount = this.args.getDisplayedCount;
    if (!sid || !getDisplayedCount) return false;
    if (section.type === 'url') return false;
    const total = section.totalCount;
    const displayed = getDisplayedCount(sid, total);
    return displayed < total;
  }

  get remainingCount() {
    const section = this.args.section;
    const sid = this.args.section.sid;
    const getDisplayedCount = this.args.getDisplayedCount;
    if (!sid || !getDisplayedCount) return 0;
    if (section.type === 'url') return 0;
    const total = section.totalCount;
    const displayed = getDisplayedCount(sid, total);
    return total - displayed;
  }

  get nextShowMoreCount() {
    const section = this.args.section;
    const step =
      section.sid && section.type !== 'url' && this.args.showMoreStep
        ? this.args.showMoreStep(section.sid, section.totalCount)
        : SECTION_SHOW_MORE_INCREMENT;
    return Math.min(step, this.remainingCount);
  }

  get isMini(): boolean {
    return this.args.variant === 'mini';
  }

  // Recents rows go through FittedCardContainer, which writes an inline
  // `width: <single-strip width>px` unless @fullWidthItem is set. The mini
  // variant wants every row to fill the chooser's narrow envelope, same
  // as strip-view does in the full search sheet, and a grid-view tile fills
  // its column.
  get useFullWidthItem(): boolean {
    return this.viewClass === 'strip-view' || this.isMini || this.isGridView;
  }

  get isGridView(): boolean {
    return this.viewClass === 'grid-view';
  }

  // GridContainer's own grid columns have a fixed width, so the grid view
  // leaves @size off and sizes its columns in the `.grid-view` rule below.
  get containerSize(): FittedFormatId | undefined {
    return this.isGridView ? undefined : this.cardSize;
  }

  get viewClass() {
    if (this.args.isCompact || this.isMini) {
      return 'compact-view';
    } else if (
      this.args.viewOption === 'grid' &&
      (this.displayedRealmCards.length > 0 ||
        this.displayedRecentsCards.length > 0 ||
        this.urlSection)
    ) {
      return 'grid-view';
    } else {
      return 'strip-view';
    }
  }

  get viewFormat() {
    return this.viewClass === 'grid-view' ? 'grid' : 'list';
  }

  get displayShowMore() {
    return (this.hasMoreCards || this.loadMoreFailed) && !this.args.isCompact;
  }

  showCreateForRealm = (realmUrl: string): boolean => {
    return (
      !!this.args.offerToCreate &&
      (this.realm.canWrite(realmUrl) ||
        this.policyCreateDirectory.value != null)
    );
  };

  // For a workspace this session may read but not write, the directory its
  // grants let it create the offered type in: the first one `grantedPaths`
  // names that the realm agrees to a create aimed at, relative to the realm
  // with a trailing slash, or '' for the root. Undefined where no grant
  // reaches, and where the realm doesn't answer, since then nothing says the
  // create could land anywhere.
  private policyCreateDirectory = trackedFunction(
    this,
    async (): Promise<string | undefined> => {
      let realmUrl = this.realmSection?.realmUrl;
      let offer = this.args.offerToCreate;
      if (
        !offer ||
        !realmUrl ||
        this.realm.canWrite(realmUrl) ||
        !this.realm.canRead(realmUrl)
      ) {
        return undefined;
      }
      let type = codeRefWithAbsoluteIdentifier(
        offer.ref,
        offer.relativeTo,
        undefined,
        this.network.virtualNetwork,
      );
      if (!isResolvedCodeRef(type)) {
        return undefined;
      }
      let realmURL = ensureTrailingSlash(realmUrl);
      let directories = this.capabilities.grantedCreateDirectories(
        await this.capabilities.grantedPaths(realmURL, type, 'create'),
        type,
      );
      if (directories.length === 0) {
        return undefined;
      }
      try {
        let answers = await this.capabilities.check(
          realmURL,
          directories.map((directory) => ({
            target: { module: type.module, name: type.name },
            operation: 'create',
            ...(directory ? { directory } : {}),
          })),
        );
        return directories.find((_, index) => answers[index]?.allowed);
      } catch {
        return undefined;
      }
    },
  );

  isCardSelected = (cardUrl: string): boolean => {
    const selected = this.args.selectedCards;
    if (!selected) return false;
    const normalized = cardUrl.replace(/\.json$/, '');
    return selected.some(
      (s) => typeof s === 'string' && s.replace(/\.json$/, '') === normalized,
    );
  };

  showSelectedCheckmark = (cardUrl: string): boolean => {
    return this.isMini && this.isCardSelected(cardUrl);
  };

  get isCreateNewSelected(): boolean {
    const selected = this.args.selectedCards;
    if (!this.realmSection || !selected) {
      return false;
    }
    return selected.some(
      (s) =>
        typeof s !== 'string' && s.realmURL === this.realmSection!.realmUrl,
    );
  }

  newCardArgs = (realmUrl: string): NewCardArgs => {
    if (!this.args.offerToCreate) {
      throw new Error(
        'cannot create newCardArgs without offerToCreate argument',
      );
    }
    const { ref, relativeTo } = this.args.offerToCreate;
    // In a workspace this session may not write, the card is created where
    // a grant lets it be, which the store names without a trailing slash.
    let directory = this.realm.canWrite(realmUrl)
      ? undefined
      : this.policyCreateDirectory.value?.replace(/\/$/, '');
    return {
      ref,
      relativeTo: relativeTo ? relativeTo.href : undefined,
      realmURL: realmUrl,
      ...(directory ? { localDir: directory } : {}),
    };
  };

  private get cardSize(): FittedFormatId {
    if (this.viewClass === 'compact-view') {
      return 'single-strip';
    } else if (this.viewClass === 'strip-view') {
      return 'double-wide-strip';
    } else {
      return 'cardsgrid-tile';
    }
  }

  <template>
    <div
      class={{cn
        'search-result-block'
        search-result-block--collapsed=@isCollapsed
        search-result-block--mini=this.isMini
      }}
      data-test-realm={{this.sectionRealmName}}
      data-test-realm-url={{this.sectionRealmUrl}}
      data-test-realm-info-placeholder={{if
        this.sectionRealmInfoIsPlaceholder
        'true'
      }}
      {{warnPlaceholderModifier
        this.sectionRealmUrl
        this.sectionRealmInfoIsPlaceholder
      }}
      ...attributes
    >
      {{#if this.realmSection}}
        <SearchSheetSectionHeader
          @realmInfo={{this.realmSection.realmInfo}}
          @title={{this.realmSection.realmInfo.name}}
          @isCurrent={{this.realmSection.isCurrent}}
          @realmURL={{this.sectionRealmUrl}}
          @totalCount={{this.realmSection.totalCount}}
          @showOnlyLabel={{unless this.isMini this.realmSection.realmInfo.name}}
          @showOnlyChecked={{@isFocused}}
          @onShowOnlyChange={{this.handleShowOnlyChange}}
        />
        <GridContainer
          class='cards {{this.viewClass}}'
          @viewFormat={{this.viewFormat}}
          @size={{this.containerSize}}
          {{measureColumnsModifier this.isGridView @onColumnsChange}}
          data-test-search-cards-result
        >
          {{#if (this.showCreateForRealm this.realmSection.realmUrl)}}
            <ResultTile
              class='result-tile'
              {{leadingCellModifier @section.sid @onLeadingCellsChange}}
              @newCard={{this.newCardArgs this.realmSection.realmUrl}}
              @newCardRealmName={{this.realmSection.realmInfo.name}}
              @isSelected={{this.isCreateNewSelected}}
              @multiSelect={{@multiSelect}}
              @onSelect={{@handleSelect}}
              @onSubmit={{@onSubmit}}
              @adorn={{@adorn}}
              @adornStrokeClass={{@adornStrokeClass}}
              @adornPositionLabel={{@adornPositionLabel}}
            />
          {{/if}}
          {{#each this.displayedRealmCards as |card i|}}
            {{#unless card.isError}}
              <ResultTile
                class='result-tile'
                @entry={{card}}
                @isSelected={{this.isCardSelected card.id}}
                @showSelectedCheckmark={{this.showSelectedCheckmark card.id}}
                @multiSelect={{@multiSelect}}
                @onSelect={{@handleSelect}}
                @onSubmit={{@onSubmit}}
                @adorn={{@adorn}}
                @adornStrokeClass={{@adornStrokeClass}}
                @adornPositionLabel={{@adornPositionLabel}}
                data-test-search-sheet-search-result={{i}}
              />
            {{/unless}}
          {{/each}}
        </GridContainer>
        {{#if this.displayShowMore}}
          <Button
            class='show-more'
            @kind='secondary-light'
            @size='small'
            @loading={{this.isLoadingMore}}
            @disabled={{this.isLoadingMore}}
            {{on 'click' (fn this.handleShowMore this.realmSection.totalCount)}}
            data-test-search-sheet-show-more
            data-test-show-more-cards
            data-test-show-more-failed={{if this.loadMoreFailed 'true'}}
          >
            {{#if this.loadMoreFailed}}
              Could not load more results. Retry
            {{else}}
              Show
              {{this.nextShowMoreCount}}
              more
              {{pluralize 'result' this.nextShowMoreCount}}
              ({{this.remainingCount}}
              not shown)
            {{/if}}
          </Button>
        {{/if}}
      {{else if this.urlSection}}
        <SearchSheetSectionHeader
          @realmInfo={{this.urlSection.realmInfo}}
          @title={{this.urlSection.realmInfo.name}}
          @urlInRealm={{urlForRealmLookup this.urlSection.card}}
          @totalCount={{1}}
        />
        <GridContainer
          class='cards {{this.viewClass}}'
          @viewFormat={{this.viewFormat}}
          @size={{this.containerSize}}
        >
          <ResultTile
            class='result-tile'
            @card={{this.urlSection.card}}
            @isSelected={{this.isCardSelected this.urlSection.card.id}}
            @multiSelect={{@multiSelect}}
            @showSelectedCheckmark={{this.isMini}}
            @onSelect={{@handleSelect}}
            @onSubmit={{@onSubmit}}
            @adorn={{@adorn}}
            @adornStrokeClass={{@adornStrokeClass}}
            @adornPositionLabel={{@adornPositionLabel}}
            data-test-search-sheet-search-result='0'
          />
        </GridContainer>
      {{else if this.recentsSection}}
        {{#unless @isCompact}}
          {{#if this.isMini}}
            <SearchSheetSectionHeader
              @icon={{this.recentsIcon}}
              @title='Recents'
              @totalCount={{this.recentsSection.totalCount}}
            />
          {{else}}
            <SearchSheetSectionHeader
              @icon={{this.recentsIcon}}
              @title='Recents'
              @hideCount={{true}}
              @showOnlyLabel='Recents'
              @showOnlyChecked={{@isFocused}}
              @onShowOnlyChange={{this.handleShowOnlyChange}}
            />
          {{/if}}
        {{/unless}}

        {{#if (eq this.recentsSection.kind 'prerendered')}}
          <GridContainer
            class='cards recent-cards {{this.viewClass}}'
            @items={{this.displayedPrerenderedRecents}}
            @viewFormat={{this.viewFormat}}
            @size={{this.containerSize}}
            @fullWidthItem={{this.useFullWidthItem}}
            {{measureColumnsModifier this.isGridView @onColumnsChange}}
            data-test-recent-cards-result
            as |card GridItem|
          >
            <GridItem
              class={{if @isCompact 'recent-card-item--compact'}}
              @size={{this.cardSize}}
            >
              <:default>
                <ResultTile
                  class='result-tile'
                  @entry={{card}}
                  @isSelected={{this.isCardSelected card.id}}
                  @multiSelect={{@multiSelect}}
                  @showSelectedCheckmark={{this.isMini}}
                  @onSelect={{@handleSelect}}
                  @onSubmit={{@onSubmit}}
                  @adorn={{@adorn}}
                  @adornStrokeClass={{@adornStrokeClass}}
                  @adornPositionLabel={{@adornPositionLabel}}
                  data-test-recent-card-result={{removeCardJsonExtension
                    card.id
                  }}
                />
              </:default>
              <:after>
                {{#let (this.realm.info card.realmUrl) as |realmInfo|}}
                  <RealmURLTooltip
                    class='realm-name-tooltip'
                    @realmURL={{card.realmUrl}}
                    @announce={{true}}
                  >
                    <div
                      class={{cn
                        'realm-name'
                        realm-name--compact=@isCompact
                        realm-name--multi-select=@multiSelect
                        boxel-ellipsize=@isCompact
                      }}
                      data-test-realm-name
                    >
                      in
                      {{realmInfo.name}}
                    </div>
                  </RealmURLTooltip>
                {{/let}}
              </:after>
            </GridItem>
          </GridContainer>
        {{else}}
          <GridContainer
            class='cards recent-cards {{this.viewClass}}'
            @items={{this.displayedLiveRecents}}
            @viewFormat={{this.viewFormat}}
            @size={{this.containerSize}}
            @fullWidthItem={{this.useFullWidthItem}}
            {{measureColumnsModifier this.isGridView @onColumnsChange}}
            data-test-recent-cards-result
            as |card GridItem|
          >
            <GridItem
              class={{if @isCompact 'recent-card-item--compact'}}
              @size={{this.cardSize}}
            >
              <:default>
                <ResultTile
                  class='result-tile'
                  @card={{card}}
                  @isSelected={{this.isCardSelected card.id}}
                  @multiSelect={{@multiSelect}}
                  @showSelectedCheckmark={{this.isMini}}
                  @onSelect={{@handleSelect}}
                  @onSubmit={{@onSubmit}}
                  @adorn={{@adorn}}
                  @adornStrokeClass={{@adornStrokeClass}}
                  @adornPositionLabel={{@adornPositionLabel}}
                  data-test-recent-card-result={{card.id}}
                />
              </:default>
              <:after>
                {{#if card}}
                  {{#let
                    (this.realm.info (urlForRealmLookup card))
                    as |realmInfo|
                  }}
                    <RealmURLTooltip
                      class='realm-name-tooltip'
                      @urlInRealm={{urlForRealmLookup card}}
                      @announce={{true}}
                    >
                      <div
                        class={{cn
                          'realm-name'
                          realm-name--compact=@isCompact
                          realm-name--multi-select=@multiSelect
                          boxel-ellipsize=@isCompact
                        }}
                        data-test-realm-name
                      >
                        in
                        {{realmInfo.name}}
                      </div>
                    </RealmURLTooltip>
                  {{/let}}
                {{/if}}
              </:after>
            </GridItem>
          </GridContainer>
        {{/if}}

        {{#if this.displayShowMore}}
          <Button
            class='show-more'
            @kind='secondary-light'
            @size='small'
            {{on
              'click'
              (fn this.handleShowMore this.recentsSection.totalCount)
            }}
            data-test-search-sheet-show-more
            data-test-show-more-cards
          >
            Show
            {{this.nextShowMoreCount}}
            more
            {{pluralize 'result' this.nextShowMoreCount}}
            ({{this.remainingCount}}
            not shown)
          </Button>
        {{/if}}
      {{/if}}
    </div>
    <style scoped>
      .search-result-block {
        /* The cardsgrid-tile fitted format's size (170px × 250px). */
        --_tile-width: 10.625rem;
        --_tile-height: 15.625rem;
        display: flex;
        flex-direction: column;
        margin-bottom: var(--boxel-sp-lg);
      }
      .search-result-block--collapsed {
        opacity: 0.6;
      }
      .search-result-block--collapsed :deep(.search-sheet-section-header) {
        margin-bottom: 0;
        padding-bottom: var(--boxel-sp-lg);
        border-bottom: 1px solid var(--boxel-400);
      }
      .search-result-block--collapsed .cards,
      .search-result-block--collapsed .show-more {
        display: none;
      }
      /* Columns grow from the tile width to share the leftover width, so
         each row reaches the right edge. Recents rows carry a realm caption
         under the tile, so their height stays auto. */
      .grid-view {
        grid-template-columns: repeat(
          auto-fill,
          minmax(min(var(--_tile-width), 100%), 1fr)
        );
      }
      .grid-view:not(.recent-cards) {
        grid-auto-rows: var(--_tile-height);
      }
      /* A tile's 1px border sits outside its 100% size, so in the grid it
         would spill 2px past its cell and past the grid's edge. */
      .grid-view .result-tile {
        box-sizing: border-box;
      }
      .grid-view :deep(.create-new-button) {
        flex-direction: column;
        justify-content: center;
      }
      .show-more {
        margin-top: var(--boxel-sp);
        width: fit-content;
      }
      .search-result-block--mini .show-more {
        border-radius: var(--boxel-border-radius-xl);
        padding: var(--boxel-sp-xs) var(--boxel-sp);
        font-weight: 600;
      }
      .search-result-block--mini {
        margin-bottom: var(--boxel-sp);
      }
      /* The recents/realm "in {realm}" caption is rendered as a GridItem
         :after — hide it in the mini variant so each row collapses to icon
         + name only. The Spec card type also renders a `spec-tag-pill`
         badge inside its prerendered body; suppress it for the same
         single-line reason. */
      .search-result-block--mini .realm-name-tooltip,
      .search-result-block--mini .realm-name,
      .search-result-block--mini :deep(.spec-tag-pill) {
        display: none;
      }
      /* `.compact-view` was authored for the horizontal quick-menu strip
         (row of cards scrolling sideways). The mini chooser wants the
         opposite — a vertical list of single-line rows, one per card. */
      .search-result-block--mini .compact-view {
        flex-flow: column nowrap;
        gap: 0;
      }
      /* The realm/recents section header is bottom-margined for the full
         search-sheet layout; in mini it sits right above the rows, so
         tighten the gap. */
      .search-result-block--mini :deep(.search-sheet-section-header) {
        margin-bottom: var(--boxel-sp-xxs);
        padding-block: var(--boxel-sp-xs);
      }
      /* Rows in the mini variant are bare — no border or hover shadow.
         Selection is signaled by a teal fill + a black checkmark on the
         right, matching the design. */
      .search-result-block--mini :deep(.item-button) {
        border: none;
        background-color: transparent;
        border-radius: var(--boxel-border-radius);
      }
      .search-result-block--mini :deep(.item-button:hover) {
        box-shadow: none;
        background-color: var(--boxel-200);
      }
      .search-result-block--mini :deep(.item-button.selected),
      .search-result-block--mini :deep(.item-button.selected:hover) {
        background-color: var(--boxel-highlight);
        box-shadow: none;
        border: none;
        --background: transparent;
        --card: transparent;
      }
      /* The Button's own scoped CSS sets `background-color` via the
         `--boxel-button-color` variable; override that var here too so
         the teal fill wins regardless of which selector lands first. */
      .search-result-block--mini :deep(.item-button.selected) {
        --boxel-button-color: var(--boxel-highlight);
      }
      /* The fitted-format card template (and the prerendered HTML for
         each card type) renders with its own opaque background — that
         covers the Button's teal so only the strip of padding around
         the card would show through. Force every descendant of a
         selected row to transparent so the teal reads end-to-end.
         SVG fills (e.g. the CheckMark icon) aren't `background-color`,
         so the icon glyph stays visible. */
      .search-result-block--mini :deep(.item-button.selected *) {
        background-color: transparent;
        background-image: none;
      }
      .realm-name {
        padding-top: var(--boxel-sp-4xs);
        color: var(--boxel-450);
        font-size: var(--boxel-font-size-xs);
        font-weight: 500;
      }
      .compact-view {
        display: flex;
        flex-flow: row nowrap;
        gap: var(--boxel-sp-xs);
      }
      .recent-card-item--compact {
        display: flex;
        flex-direction: column;
        align-items: self-end;
      }
      /* A selected tile's checkmark hangs below the tile's bottom-right corner,
         so a long caption wraps before reaching it. Only multi-select shows it. */
      .realm-name--multi-select:not(.realm-name--compact) {
        padding-inline-end: var(--boxel-sp);
      }
      .realm-name--compact {
        max-width: 15rem;
      }
      .realm-name-tooltip {
        max-width: 100%;
      }
    </style>
  </template>
}

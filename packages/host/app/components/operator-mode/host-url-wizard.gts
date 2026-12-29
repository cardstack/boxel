import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import Info from '@cardstack/boxel-icons/info-circle';
import Lock from '@cardstack/boxel-icons/lock';
import Sparkles from '@cardstack/boxel-icons/sparkles';
import World from '@cardstack/boxel-icons/world';
import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { Chip } from '@cardstack/pretui/components/chip';
import { Spinner } from '@cardstack/pretui/components/spinner';
import { Wizard, type WizardStep } from '@cardstack/pretui/components/wizard';
import { eq, not } from '@cardstack/pretui/helpers';
import { restartableTask, task } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';

import type {
  HostURLHomePage,
  VisitorAccessReport,
} from '@cardstack/runtime-common/realm-operations';

import HostURLHomePageProblem from '@cardstack/host/components/operator-mode/host-url-home-page-problem';
import {
  suggestPublicCards,
  SuggestionError,
} from '@cardstack/host/lib/suggest-public-cards';
import focusOnInsert from '@cardstack/host/modifiers/focus-on-insert';
import type CardService from '@cardstack/host/services/card-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';
import { writeVisitorRules } from '@cardstack/host/utils/visitor-access-policy';

import { cardCount } from './host-url-wizard/card-count';
import HowItWorks from './host-url-wizard/how-it-works';
import VisitorCards from './host-url-wizard/visitor-cards';

// The three steps that put a workspace on the web: how it works, which cards
// visitors who aren't signed in can see, and the address. The Host URLs dialog
// shows it for a workspace with no host URL.
//
// A site needs its home card and that card's code to be public (ADR 033 §1.6),
// so the home card always is. Every other card is public only when the owner
// chooses it: an AI model suggests which (`lib/suggest-public-cards.ts`), or
// the owner starts from the home page alone, and either way they can move
// cards before they save. The save writes policy rules that name exactly those
// cards. Nothing changes before it.

// Where the list of public cards under review came from.
type Origin = 'suggested' | 'basic' | 'saved';

const ADDRESS_STEP = 2;

interface Signature {
  Args: {
    realmURL: string;
    realmName: string;
    homePage: HostURLHomePage | undefined;
    // An address the workspace can have, shown in the first step's drawing.
    exampleAddress: string | undefined;
    // Checks the home page again after a save, until visitors can view it or
    // a short while has passed.
    recheckHomePage: () => Promise<void>;
  };
  Blocks: {
    // The form that mounts the workspace at an address.
    address: [];
  };
}

export default class HostURLWizard extends Component<Signature> {
  @service declare private cardService: CardService;
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;

  @tracked private step = 0;
  @tracked private report: VisitorAccessReport | undefined;
  @tracked private loadError: string | undefined;
  // The public cards under review, by id. Undefined until there is a list.
  @tracked private publicIds: Set<string> | undefined;
  @tracked private origin: Origin | undefined;
  // The cards visitors can see now. Undefined while everyone can read the
  // whole workspace, which no list of cards describes.
  @tracked private savedIds: Set<string> | undefined;
  @tracked private suggestionError: string | undefined;
  @tracked private saveError: string | undefined;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.loadTask.perform();
  }

  private loadTask = restartableTask(async () => {
    this.loadError = undefined;
    if (!this.canWrite) {
      return;
    }
    try {
      let report = await this.realmServer.visitorAccess(this.args.realmURL);
      this.report = report;
      if (report.everyoneCanRead) {
        return;
      }
      this.savedIds = new Set(
        report.cards.filter((card) => card.isPublic).map(({ id }) => id),
      );
      if (report.homeCardId && this.savedIds.has(report.homeCardId)) {
        this.review(this.savedIds, 'saved');
        // The owner chose what visitors can see before, so only the address
        // is left.
        if (this.isHomePageViewable) {
          this.step = ADDRESS_STEP;
        }
      }
    } catch (error) {
      this.loadError = messageOf(error);
    }
  });

  private get isLoading() {
    return this.loadTask.isRunning && !this.report && !this.loadError;
  }

  private get canWrite() {
    return this.realm.canWrite(this.args.realmURL);
  }

  private get isHomePageViewable() {
    return this.args.homePage?.anonymousCanView ?? false;
  }

  private get redirects() {
    return Boolean(this.args.homePage?.redirectTo);
  }

  // The wizard writes rules only to a policy card in this workspace: one in
  // another workspace can govern other workspaces too.
  private get foreignPolicyCard(): string | undefined {
    let { report } = this;
    return report?.policyCard && !report.policyCardInRealm
      ? report.policyCard
      : undefined;
  }

  // ── Steps ──

  private get steps(): WizardStep[] {
    return [
      { id: 'how', label: 'How it works' },
      {
        id: 'access',
        label: 'Who can see your site',
        valid: this.isHomePageViewable && !this.hasUnsavedChoice,
        blockedReason: this.blockedReason,
      },
      { id: 'address', label: 'Where it lives' },
    ];
  }

  private get blockedReason() {
    if (this.redirects) {
      return 'The workspace needs a home page before it can go on the web.';
    }
    return this.publicIds
      ? 'Make the cards public to go on.'
      : 'Choose which cards visitors can see to go on.';
  }

  private goToStep = (step: number) => {
    this.step = step;
  };

  // ── What visitors can see now ──

  private get summary(): { lead: string; rest: string } {
    let name = this.args.realmName;
    let others = `only to you and the people you share ${name} with`;
    if (this.report?.everyoneCanRead) {
      return {
        lead: `Right now anyone can see every card in ${name}.`,
        rest: `Choose which cards stay public. Everything else becomes visible ${others}.`,
      };
    }
    let count = this.savedIds?.size ?? 0;
    if (count > 0) {
      return {
        lead: `Right now visitors can see ${cardCount(count)} in ${name}, but not its home page.`,
        rest: `Choose which cards anyone on the internet can see. Everything else stays visible ${others}.`,
      };
    }
    return {
      lead: `Right now ${name} is private.`,
      rest: `Someone who opens your site’s address sees a sign-in page. Choose which cards anyone on the internet can see. Everything else stays visible ${others}.`,
    };
  }

  // ── Choosing ──

  private get reachedCount() {
    return (this.report?.cards ?? []).filter(({ reachedBy }) => reachedBy)
      .length;
  }

  // Shows a list for review. The home card, and the cards a rule the wizard
  // didn't write opens, are public whatever the list says.
  private review(ids: Iterable<string>, origin: Origin) {
    let { cards = [], homeCardId } = this.report ?? {};
    this.publicIds = new Set([
      ...ids,
      ...cards
        .filter((card) => card.openedByOtherRule || card.id === homeCardId)
        .map(({ id }) => id),
    ]);
    this.origin = origin;
    this.suggestionError = undefined;
    this.saveError = undefined;
  }

  private suggestTask = restartableTask(async () => {
    let { report } = this;
    if (!report) {
      return;
    }
    let abort = new AbortController();
    try {
      let ids = await suggestPublicCards(
        report,
        this.args.realmURL,
        ({ url, requestBody, signal }) =>
          this.realmServer.requestForward({
            url,
            method: 'POST',
            requestBody,
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            signal,
          }),
        abort.signal,
      );
      this.review(ids, 'suggested');
    } catch (error) {
      if (!(error instanceof SuggestionError)) {
        throw error;
      }
      this.suggestionError = error.message;
    } finally {
      // Stops the request when the dialog closes before the answer.
      abort.abort();
    }
  });

  private useBasicSetup = () => {
    this.review([], 'basic');
  };

  private moveCard = (id: string, side: 'public' | 'hidden') => {
    let ids = new Set(this.publicIds);
    if (side === 'public') {
      ids.add(id);
    } else {
      ids.delete(id);
    }
    this.publicIds = ids;
  };

  private get isSaved() {
    let { publicIds, savedIds } = this;
    return Boolean(
      publicIds &&
      savedIds &&
      publicIds.size === savedIds.size &&
      [...publicIds].every((id) => savedIds.has(id)),
    );
  }

  private get hasUnsavedChoice() {
    return Boolean(this.publicIds) && !this.isSaved;
  }

  private get reviewIntro() {
    switch (this.origin) {
      case 'suggested':
        return 'Here is what AI suggests.';
      case 'basic':
        return 'Only your home page. Cards it shows or links to are left out for visitors until you make them public too.';
      default:
        return 'This is what visitors can see now.';
    }
  }

  private get saveLabel() {
    return `Make ${cardCount(this.publicIds?.size ?? 0)} public`;
  }

  private saveTask = task(async () => {
    let { report, publicIds } = this;
    if (!report || !publicIds) {
      return;
    }
    let { realmURL } = this.args;
    this.saveError = undefined;
    try {
      let openedByOthers = new Set(
        report.cards
          .filter((card) => card.openedByOtherRule)
          .map(({ id }) => id),
      );
      let rules = await this.realmServer.proposeVisitorAccess(
        realmURL,
        [...publicIds].filter((id) => !openedByOthers.has(id)),
      );
      // The new rules are written before the workspace-wide permission is
      // removed, so the home page stays public while it changes.
      let policyCard = await writeVisitorRules(this.cardService, {
        realmURL,
        policyCard: report.policyCard,
        rules,
      });
      this.report = { ...report, policyCard, policyCardInRealm: true };
      if (report.everyoneCanRead) {
        await this.realm.revokePublicRead(realmURL);
        this.report = { ...this.report, everyoneCanRead: false };
      }
      await this.args.recheckHomePage();
      this.savedIds = publicIds;
    } catch (error) {
      this.saveError = messageOf(error);
    }
  });

  <template>
    {{#if this.isLoading}}
      <p class='muted' data-test-host-urls-loading>Loading…</p>
    {{else}}
      <Wizard
        class='wizard'
        @steps={{this.steps}}
        @activeIndex={{this.step}}
        @onStepChange={{this.goToStep}}
        @label='Steps to put the workspace on the web'
        @railVariant='track'
        @hideTitle={{true}}
        data-test-host-url-wizard
      >
        <:step as |step|>
          {{#if (eq step.id 'how')}}
            <HowItWorks
              @realmName={{@realmName}}
              @address={{@exampleAddress}}
            />
          {{else if (eq step.id 'access')}}
            <div class='access' data-test-visitor-access>
              <h3 class='step-title'>Who can see your site</h3>
              {{#if this.redirects}}
                {{#if @homePage}}
                  <HostURLHomePageProblem @homePage={{@homePage}} />
                {{/if}}
              {{else if this.loadError}}
                <Alert
                  @tone='danger'
                  @title='The workspace’s cards could not be loaded'
                  data-test-visitor-access-load-error
                >
                  <:default>{{this.loadError}}</:default>
                  <:action>
                    <Button
                      @appearance='outlined'
                      @size='sm'
                      {{on 'click' (perform this.loadTask)}}
                      data-test-visitor-access-retry-load
                    >Retry</Button>
                  </:action>
                </Alert>
              {{else if (not this.canWrite)}}
                <Alert
                  @tone='info'
                  @title='You can’t change what visitors see'
                  data-test-visitor-access-read-only
                >
                  Ask someone who can edit
                  {{@realmName}}
                  to choose which cards are public.
                </Alert>
              {{else if this.foreignPolicyCard}}
                <Alert
                  @tone='info'
                  @title='This workspace’s policy is stored in another workspace'
                  data-test-visitor-access-foreign-policy
                >
                  Its rules may govern other workspaces too, so this wizard
                  doesn’t change them. To choose what visitors can see, edit
                  <code>{{this.foreignPolicyCard}}</code>.
                </Alert>
              {{else if this.publicIds}}
                <div
                  class='access review'
                  role='group'
                  aria-label='Cards visitors can see'
                  tabindex='-1'
                  {{focusOnInsert}}
                  data-test-visitor-access-review={{this.origin}}
                >
                  <p class='muted'>
                    {{this.reviewIntro}}
                    Select a group to see its cards or move one.
                  </p>
                  {{#if this.report}}
                    <VisitorCards
                      @realmURL={{@realmURL}}
                      @cards={{this.report.cards}}
                      @homeCardId={{this.report.homeCardId}}
                      @publicIds={{this.publicIds}}
                      @isDisabled={{this.saveTask.isRunning}}
                      @onMove={{this.moveCard}}
                    />
                    {{#if this.report.truncated}}
                      <p class='muted' data-test-visitor-access-truncated>
                        Your site leads to too many cards to follow every link,
                        so check the hidden cards for ones it needs.
                      </p>
                    {{/if}}
                    {{#if this.report.unjudgedGrants}}
                      <p class='muted' data-test-visitor-access-unjudged>
                        Other rules in this workspace’s policy may also let
                        visitors see cards. These lists don’t include them.
                      </p>
                    {{/if}}
                  {{/if}}
                  <p class='note' data-test-visitor-access-later-note>
                    <Info
                      class='note-icon'
                      width='16'
                      height='16'
                      aria-hidden='true'
                    />
                    <span>
                      Cards you add later stay hidden. To make one public, add
                      it to your workspace’s policy card.
                    </span>
                  </p>
                  <p class='muted' data-test-visibility-note>
                    When a public card links to a hidden one, visitors see the
                    public card without it.
                  </p>
                  <div class='actions'>
                    <Button
                      @tone='primary'
                      @appearance='accent'
                      @size='sm'
                      @busy={{this.saveTask.isRunning}}
                      @busyLabel='Saving'
                      @disabled={{this.isSaved}}
                      {{on 'click' (perform this.saveTask)}}
                      data-test-visitor-access-save
                    >{{this.saveLabel}}</Button>
                    <span role='status'>
                      {{#if this.isSaved}}
                        <Chip
                          @tone='success'
                          @dot={{false}}
                          @label='Visitors can see these cards now'
                          data-test-visitor-access-saved
                        />
                      {{/if}}
                    </span>
                  </div>
                  {{#if this.saveError}}
                    <p
                      class='error'
                      role='alert'
                      data-test-visitor-access-save-error
                    >
                      Couldn’t save your choice. Change it or try again.
                      {{this.saveError}}
                    </p>
                  {{/if}}
                  {{#if this.isSaved}}
                    {{#if @homePage}}
                      {{#unless @homePage.anonymousCanView}}
                        <HostURLHomePageProblem @homePage={{@homePage}} />
                      {{/unless}}
                    {{/if}}
                  {{/if}}
                </div>
              {{else}}
                <div class='summary' data-test-visitor-access-current>
                  {{#if this.report.everyoneCanRead}}
                    <World
                      class='note-icon'
                      width='16'
                      height='16'
                      aria-hidden='true'
                    />
                  {{else}}
                    <Lock
                      class='note-icon'
                      width='16'
                      height='16'
                      aria-hidden='true'
                    />
                  {{/if}}
                  <p>
                    <strong>{{this.summary.lead}}</strong>
                    {{this.summary.rest}}
                  </p>
                </div>
                {{#if this.suggestionError}}
                  <Alert
                    @tone='danger'
                    @title='Couldn’t get a suggestion'
                    tabindex='-1'
                    {{focusOnInsert}}
                    data-test-suggestion-error
                  >
                    <:default>
                      {{this.suggestionError}}
                      Try again, or use the basic setup: only your home page
                      becomes public, and everything else stays hidden. You can
                      add more cards yourself on the next screen.
                    </:default>
                    <:action>
                      <Button
                        @appearance='outlined'
                        @size='sm'
                        @busy={{this.suggestTask.isRunning}}
                        {{on 'click' (perform this.suggestTask)}}
                        data-test-suggest-again
                      >Try again</Button>
                      <Button
                        @tone='primary'
                        @appearance='accent'
                        @size='sm'
                        @disabled={{this.suggestTask.isRunning}}
                        {{on 'click' this.useBasicSetup}}
                        data-test-basic-setup
                      >Use the basic setup</Button>
                    </:action>
                  </Alert>
                {{else}}
                  <div>
                    <Button
                      @tone='primary'
                      @appearance='accent'
                      @size='l'
                      @busy={{this.suggestTask.isRunning}}
                      {{on 'click' (perform this.suggestTask)}}
                      data-test-suggest-public-cards
                    >
                      <Sparkles width='16' height='16' aria-hidden='true' />
                      Let AI choose what to make public
                    </Button>
                  </div>
                  <p class='muted'>
                    It looks at your home page and the cards it leads to, and
                    leaves drafts and private notes hidden. You check the result
                    before anything changes. It sends card titles and short
                    excerpts to an AI model and uses your AI credits.
                  </p>
                {{/if}}
                <p class='progress' role='status'>
                  {{~#if this.suggestTask.isRunning~}}
                    <Spinner aria-hidden='true' />
                    Looking at your home page and the
                    {{cardCount this.reachedCount}}
                    your site leads to…
                  {{~/if~}}
                </p>
              {{/if}}
            </div>
          {{else}}
            <div class='access' data-test-host-url-address-step>
              <h3 class='step-title'>Where it lives</h3>
              <p class='muted'>Pick an address. You can add more later.</p>
              {{yield to='address'}}
            </div>
          {{/if}}
        </:step>
        <:footer as |wizard|>
          {{#unless wizard.isFirst}}
            <Button
              @appearance='outlined'
              {{on 'click' wizard.back}}
              data-test-wizard-back
            >Back</Button>
          {{/unless}}
          {{#if wizard.isLast}}
            <span class='muted'>
              Your choices so far are saved. Closing keeps them.
            </span>
          {{else}}
            <Button
              class='next'
              @tone='primary'
              @appearance='accent'
              aria-disabled={{if wizard.canAdvance 'false' 'true'}}
              {{on 'click' wizard.next}}
              data-test-wizard-next
            >Next</Button>
          {{/if}}
        </:footer>
      </Wizard>
    {{/if}}

    <style scoped>
      .wizard {
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .step-title {
        font-size: var(--boxel-font-size);
        font-weight: 600;
        line-height: var(--boxel-line-height);
      }
      .access {
        display: flex;
        --_access-gap: var(--boxel-sp-sm);
        flex-direction: column;
        gap: var(--_access-gap);
        min-width: 0;
      }
      .review:focus {
        outline: none;
      }
      .muted {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .summary,
      .note {
        display: flex;
        gap: var(--boxel-sp-xs);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-radius: var(--boxel-border-radius);
        background: var(--muted);
      }
      .note-icon {
        flex: none;
        /* Centers the icon on the first line of the text beside it. */
        margin-block-start: calc((1lh - 1rem) / 2);
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      .progress {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      /* Empty, it stays in the page so that a screen reader announces its
         text, and takes back the gap above it. */
      .progress:empty {
        margin-block-start: calc(-1 * var(--_access-gap));
      }
      .error {
        color: var(--destructive-ink);
      }
      .next {
        margin-inline-start: auto;
      }
      .next[aria-disabled='true'] {
        opacity: 0.45;
      }
      /* The width at which the wizard stacks its footer's buttons, each as
         wide as the wizard. */
      @container (max-width: 22rem) {
        .next {
          margin-inline-start: 0;
        }
      }
      code {
        overflow-wrap: break-word;
      }
    </style>
  </template>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

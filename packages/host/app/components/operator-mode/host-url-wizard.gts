import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import { schedule } from '@ember/runloop';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import Info from '@cardstack/boxel-icons/info-circle';
import Lock from '@cardstack/boxel-icons/lock';
import World from '@cardstack/boxel-icons/world';
import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { Chip } from '@cardstack/pretui/components/chip';
import { Wizard, type WizardStep } from '@cardstack/pretui/components/wizard';
import { and, eq, not } from '@cardstack/pretui/helpers';
import { restartableTask, task } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';

import type {
  HostURLHomePage,
  VisitorAccessReport,
} from '@cardstack/runtime-common/realm-operations';

import HostURLHomePageProblem from '@cardstack/host/components/operator-mode/host-url-home-page-problem';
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
// The second step has one button. It makes the home page and every card it
// leads to public, except cards the workspace's policy already has a rule for,
// and it lists them all first. The realm server works out which they are
// (`lib/visitor-access.ts` there). The save writes policy rules that name
// exactly those cards. Nothing changes before it.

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
  @tracked private saveError: string | undefined;
  // Why the home page couldn't be checked again after a save.
  @tracked private recheckError: string | undefined;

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
      this.report = await this.realmServer.visitorAccess(this.args.realmURL);
      // The cards were made public before, so only the address is left.
      if (
        this.report.isSaved &&
        !this.report.isRendering &&
        this.isHomePageViewable
      ) {
        this.step = ADDRESS_STEP;
      }
    } catch (error) {
      this.loadError = messageOf(error);
    }
  });

  private checkCardsTask = task(async (event: MouseEvent) => {
    let keepFocus = keepFocusInStep(event);
    await this.loadTask.perform();
    keepFocus();
  });

  private checkHomePageTask = task(async (event: MouseEvent) => {
    let keepFocus = keepFocusInStep(event);
    await this.recheckTask.perform();
    keepFocus();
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

  // Whether the button can be offered at all.
  private get canSave() {
    return Boolean(
      this.canWrite &&
      this.report &&
      !this.foreignPolicyCard &&
      !this.redirects,
    );
  }

  private get isSaved() {
    return Boolean(this.report?.isSaved) && !this.saveTask.isRunning;
  }

  // ── Steps ──

  private get steps(): WizardStep[] {
    return [
      { id: 'how', label: 'How it works' },
      {
        id: 'access',
        label: 'Who can see your site',
        // A workspace everyone can read is ready as it is.
        valid:
          this.isHomePageViewable &&
          (this.isSaved || !this.canSave || this.report?.everyoneCanRead),
        blockedReason: this.blockedReason,
      },
      { id: 'address', label: 'Where it lives' },
    ];
  }

  private get blockedReason() {
    if (this.redirects) {
      return 'The workspace needs a home page before it can go on the web.';
    }
    return this.canSave && !this.isSaved
      ? 'Make the cards public to go on.'
      : 'Visitors need to see your home page before you can go on.';
  }

  private goToStep = (step: number) => {
    this.step = step;
  };

  // ── Making the cards public ──

  private get publicIds() {
    return (this.report?.cards ?? [])
      .filter(({ access }) => access === 'public')
      .map(({ id }) => id);
  }

  // What visitors can see now.
  private get now() {
    let name = this.args.realmName;
    if (this.isSaved) {
      return 'These cards are public.';
    }
    if (this.report?.everyoneCanRead) {
      return `Right now anyone can see every card in ${name}.`;
    }
    let count = (this.report?.cards ?? []).filter(
      ({ isPublic }) => isPublic,
    ).length;
    return count > 0
      ? `Right now visitors can see ${cardCount(count)} in ${name}.`
      : `Right now ${name} is private.`;
  }

  private get isShownToVisitors() {
    return (
      this.isSaved ||
      this.report?.everyoneCanRead ||
      this.report?.cards.some(({ isPublic }) => isPublic)
    );
  }

  private get whatTheButtonDoes() {
    let exception = this.report?.cards.some(({ access }) => access === 'policy')
      ? ', except cards your policy already has a rule for'
      : '';
    if (this.isSaved) {
      return `Anyone can see your home page and everything it leads to${exception}.`;
    }
    let rest = this.report?.everyoneCanRead
      ? ' All other cards become visible only to you and your team.'
      : '';
    return `The button below makes your home page and everything it leads to public${exception}.${rest} Open a group to see its cards. To keep one of them private, add a rule for it to your policy card first.`;
  }

  private get saveLabel() {
    return `Make ${cardCount(this.publicIds.length)} public`;
  }

  private saveTask = task(async () => {
    let { report } = this;
    if (!report) {
      return;
    }
    let { realmURL } = this.args;
    this.saveError = undefined;
    try {
      let rules = await this.realmServer.proposeVisitorAccess(
        realmURL,
        this.publicIds,
      );
      // The new rules are written before the workspace-wide permission is
      // removed, so the home page stays public while it changes.
      let policyCard = await writeVisitorRules(this.cardService, {
        realmURL,
        policyCard: report.policyCard,
        rules,
      });
      if (report.everyoneCanRead) {
        await this.realm.revokePublicRead(realmURL);
      }
      this.report = {
        ...report,
        policyCard,
        policyCardInRealm: true,
        everyoneCanRead: false,
        isSaved: true,
      };
    } catch (error) {
      this.saveError = messageOf(error);
      await this.reloadReport();
      return;
    }
    await this.recheckTask.perform();
  });

  // A save is refused when the cards it lists are out of date, so the lists are
  // read again after one that failed. The save's error is the message the user
  // needs, so a failed reread adds nothing more to show.
  private async reloadReport() {
    try {
      this.report = await this.realmServer.visitorAccess(this.args.realmURL);
    } catch {
      // The lists stay as they were.
    }
  }

  private recheckTask = task(async () => {
    this.recheckError = undefined;
    try {
      await this.args.recheckHomePage();
    } catch (error) {
      this.recheckError = messageOf(error);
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
            <div
              class='access'
              tabindex='-1'
              data-access-step
              data-test-visitor-access
            >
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
                  to make its cards public.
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
              {{else if this.report}}
                <div class='summary' data-test-visitor-access-current>
                  {{#if this.isShownToVisitors}}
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
                    <strong>{{this.now}}</strong>
                    {{this.whatTheButtonDoes}}
                  </p>
                </div>
                {{#if this.report.isRendering}}
                  <Alert
                    @tone='info'
                    @title='Boxel is still preparing your site'
                    data-test-visitor-access-rendering
                  >
                    <:default>Some cards your site leads to may be missing
                      below. Wait a minute, then check again.</:default>
                    <:action>
                      <Button
                        @appearance='outlined'
                        @size='sm'
                        @busy={{this.checkCardsTask.isRunning}}
                        {{on 'click' (perform this.checkCardsTask)}}
                        data-test-visitor-access-check-cards
                      >Check again</Button>
                    </:action>
                  </Alert>
                {{/if}}
                <VisitorCards @realmURL={{@realmURL}} @report={{this.report}} />
                {{#if this.report.truncated}}
                  <p class='muted' data-test-visitor-access-truncated>
                    Your site leads to more cards than Boxel can list here. The
                    rest stay visible only to you and your team.
                  </p>
                {{/if}}
                <p class='note' data-test-visitor-access-later-note>
                  <Info
                    class='note-icon'
                    width='16'
                    height='16'
                    aria-hidden='true'
                  />
                  <span>
                    Cards you add later stay hidden. To make one public, add it
                    to your workspace’s policy card.
                  </span>
                </p>
                <div class='actions'>
                  <Button
                    @tone='primary'
                    @appearance='accent'
                    @busy={{this.saveTask.isRunning}}
                    @busyLabel='Saving'
                    @disabled={{this.isSaved}}
                    {{on 'click' (perform this.saveTask)}}
                    data-test-visitor-access-save
                  >{{this.saveLabel}}</Button>
                  <span role='status'>
                    {{#if (and this.isSaved this.isHomePageViewable)}}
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
                    Couldn’t make the cards public. Check the lists and try
                    again.
                    {{this.saveError}}
                  </p>
                {{/if}}
                {{#if this.recheckError}}
                  <Alert
                    @tone='danger'
                    @title='The cards are public, but your home page couldn’t be checked'
                    data-test-visitor-access-recheck-error
                  >
                    <:default>{{this.recheckError}}</:default>
                    <:action>
                      <Button
                        @appearance='outlined'
                        @size='sm'
                        @busy={{this.checkHomePageTask.isRunning}}
                        {{on 'click' (perform this.checkHomePageTask)}}
                        data-test-visitor-access-recheck
                      >Check again</Button>
                    </:action>
                  </Alert>
                {{else if this.isSaved}}
                  {{#if @homePage}}
                    {{#unless @homePage.anonymousCanView}}
                      <HostURLHomePageProblem @homePage={{@homePage}} />
                      <div class='actions'>
                        <Button
                          @appearance='outlined'
                          @busy={{this.checkHomePageTask.isRunning}}
                          {{on 'click' (perform this.checkHomePageTask)}}
                          data-test-visitor-access-recheck
                        >Check again</Button>
                        <span class='muted'>
                          A change can take a minute to reach visitors.
                        </span>
                      </div>
                    {{/unless}}
                  {{/if}}
                {{/if}}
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
        flex-direction: column;
        gap: var(--boxel-sp-sm);
        min-width: 0;
      }
      /* It takes focus only from code, after the cards are checked again. */
      .access:focus {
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
      .error {
        color: var(--destructive-ink);
        overflow-wrap: break-word;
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

// A button that finds nothing left to fix goes away with the message it was in.
// Focus then moves to the step, so a keyboard or screen reader user keeps their
// place.
function keepFocusInStep(event: MouseEvent) {
  let button = event.currentTarget as HTMLElement;
  let step = button.closest<HTMLElement>('[data-access-step]');
  return () =>
    schedule('afterRender', () => {
      if (!button.isConnected) {
        step?.focus();
      }
    });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

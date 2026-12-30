import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import { renderSettled } from '@ember/renderer';
import { schedule } from '@ember/runloop';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import Check from '@cardstack/boxel-icons/check';
import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { Wizard, type WizardStep } from '@cardstack/pretui/components/wizard';
import { cn, eq, not, or } from '@cardstack/pretui/helpers';
import { restartableTask, task } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';
import { isEqual } from 'lodash-es';

import type {
  HostURLHomePage,
  VisitorAccessReport,
} from '@cardstack/runtime-common/realm-operations';

import HostURLHomePageProblem from '@cardstack/host/components/operator-mode/host-url-home-page-problem';
import focusOnInsert from '@cardstack/host/modifiers/focus-on-insert';
import type CardService from '@cardstack/host/services/card-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';
import { writeVisitorRules } from '@cardstack/host/utils/visitor-access-policy';

import HowItWorks from './host-url-wizard/how-it-works';

// The three steps that put a workspace on the web: how it works, whether
// visitors who aren't signed in can see the home page, and the address. They
// stay available once the workspace is mounted, so the owner can go back to
// any of them.
//
// The second step has one check. When visitors can't see the home page, its
// button writes the policy rules that let them, which the realm server works
// out (`lib/visitor-access.ts` there). The rules open the home page alone. The
// step also warns of the cards the page shows that no policy rule names,
// and leaves them to the owner. When everyone can read the whole workspace, it
// offers to stop that and keep only the home page public.
//
// The wizard opens at the first step that has something for the owner to do.

const HOW_STEP = 0;
const ACCESS_STEP = 1;
const ADDRESS_STEP = 2;

// How many of the hidden cards the warning names.
const NAMED_CARDS = 3;

interface Signature {
  Args: {
    realmURL: string;
    realmName: string;
    homePage: HostURLHomePage | undefined;
    // Whether the workspace has a host URL.
    isMounted: boolean;
    // The workspace's address, or one it can have, shown in the first step's
    // drawing.
    address: string | undefined;
    // Checks the home page again after a save, until visitors can view it or
    // a short while has passed.
    recheckHomePage: () => Promise<void>;
  };
  Blocks: {
    // The workspace's host URLs, and the form that mounts it at an address.
    address: [];
  };
}

export default class HostURLWizard extends Component<Signature> {
  @service declare private cardService: CardService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;

  // Undefined until the wizard knows which step to open at.
  @tracked private step: number | undefined;
  @tracked private report: VisitorAccessReport | undefined;
  @tracked private loadError: string | undefined;
  @tracked private saveError: string | undefined;
  // Why the home page couldn't be checked again after a save.
  @tracked private recheckError: string | undefined;
  @tracked private areRulesWritten = false;
  // Hiding every card but the home page waits for the user to confirm it.
  @tracked private isConfirmingHide = false;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    if (!this.isHomePageViewable) {
      this.step = this.args.isMounted ? ACCESS_STEP : HOW_STEP;
    } else if (!this.canWrite) {
      this.step = ADDRESS_STEP;
    }
    this.loadTask.perform();
  }

  private loadTask = restartableTask(async () => {
    this.loadError = undefined;
    if (!this.canWrite) {
      return;
    }
    try {
      this.report = await this.realmServer.visitorAccess(this.args.realmURL);
    } catch (error) {
      this.loadError = messageOf(error);
    }
    // With a public home page, what is left is the hidden cards, when there
    // are any, and the address.
    this.step ??= this.hiddenCardCount > 0 ? ACCESS_STEP : ADDRESS_STEP;
  });

  private get canWrite() {
    return this.realm.canWrite(this.args.realmURL);
  }

  private get isHomePageViewable() {
    return this.args.homePage?.anonymousCanView ?? false;
  }

  private get everyoneCanRead() {
    return this.realm.info(this.args.realmURL).isPublic;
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

  private get canSave() {
    return this.canWrite && !this.foreignPolicyCard;
  }

  // Whether to offer to stop everyone reading the whole workspace.
  private get canHide() {
    return (
      this.everyoneCanRead &&
      this.canSave &&
      Boolean(this.report) &&
      !this.isConfirmingHide
    );
  }

  // Whether the rules were written, and only the check that they reached
  // visitors is left.
  private get isSaved() {
    return this.areRulesWritten && !this.isSaving;
  }

  private get isSaving() {
    return this.saveTask.isRunning || this.hideTask.isRunning;
  }

  // ── Steps ──

  // What the second step still needs. The footer says so beside Next, and
  // pressing Next says it as an alert instead.
  private get blockedReason() {
    return this.redirects
      ? 'The workspace needs a home page before it can go on the web.'
      : 'Make your home page public to go on.';
  }

  // A step ahead of the active one shows as done when it is, as every step of a
  // workspace on the web can be. The last step is never closed to a mounted
  // workspace, which is unmounted there.
  private get steps(): WizardStep[] {
    let { step = HOW_STEP, isHomePageViewable } = this;
    let { isMounted } = this.args;
    return [
      { id: 'how', label: 'How it works' },
      {
        id: 'access',
        label: 'Who can see your site',
        valid: isHomePageViewable || isMounted,
        blockedReason: this.blockedReason,
        state:
          isHomePageViewable && step < ACCESS_STEP ? 'complete' : undefined,
      },
      {
        id: 'address',
        label: 'Where it lives',
        state: isMounted && step < ADDRESS_STEP ? 'complete' : undefined,
      },
    ];
  }

  // Making the home page public is then what the step is for, so Next steps back.
  private get isNextSecondary() {
    return (
      this.step === ACCESS_STEP &&
      this.args.isMounted &&
      !this.isHomePageViewable
    );
  }

  private goToStep = (step: number) => {
    this.step = step;
  };

  // ── The warning about hidden cards ──

  private get hiddenCardCount() {
    return this.report?.hiddenCardCount ?? 0;
  }

  private get warningTitle() {
    let count = this.hiddenCardCount;
    return `Your home page links to ${count} ${count === 1 ? 'card' : 'cards'} visitors can’t see`;
  }

  private get warningText() {
    let named = (this.report?.hiddenCards ?? [])
      .slice(0, NAMED_CARDS)
      .map(({ title }) => title);
    let rest = this.hiddenCardCount - named.length;
    let last = rest > 0 ? `${rest} more` : named.pop();
    let list = named.length > 0 ? `${named.join(', ')} and ${last}` : last;
    let them = this.hiddenCardCount === 1 ? 'it' : 'them';
    return `${list}. No policy lets visitors see ${them} yet. People signed in to Boxel may still be able to read ${them}.`;
  }

  // The button makes the policy card when the workspace has none, so the card
  // is offered only once the home page is public.
  private get policyCard() {
    return this.isHomePageViewable ? this.report?.policyCard : undefined;
  }

  // Shows the card in interact mode, which closes the dialog with host mode.
  private openPolicyCard = () => {
    if (this.policyCard) {
      this.operatorModeStateService.openCardInInteractMode(this.policyCard);
    }
  };

  // ── Making the home page public ──

  private saveTask = task(async (event: MouseEvent) => {
    let { report } = this;
    if (!report) {
      return;
    }
    let keepFocus = keepFocusInStep(event);
    this.saveError = undefined;
    try {
      await this.writeRules(report);
    } catch (error) {
      this.saveError = `Couldn’t make your home page public. Try again. ${messageOf(error)}`;
      return;
    }
    await this.recheck();
    await keepFocus();
  });

  private async writeRules(report: VisitorAccessReport) {
    let policyCard = await writeVisitorRules(this.cardService, {
      realmURL: this.args.realmURL,
      policyCard: report.policyCard,
      rules: report.homePageRules,
    });
    this.report = { ...report, policyCard, policyCardInRealm: true };
    this.areRulesWritten = true;
  }

  // ── Hiding every card but the home page ──

  private askToHide = () => {
    this.isConfirmingHide = true;
  };

  private cancelHide = (event: Event) => {
    let step = stepOf(event);
    this.isConfirmingHide = false;
    schedule('afterRender', () => {
      step?.querySelector<HTMLElement>('[data-hide-cards]')?.focus();
    });
  };

  // Takes back the permission that lets everyone read the workspace. The home
  // page's rules are written first, so visitors can go on seeing it.
  private hideTask = task(async (event: MouseEvent) => {
    let { report } = this;
    if (!report) {
      return;
    }
    let keepFocus = keepFocusInStep(event);
    this.saveError = undefined;
    try {
      await this.writeRules(report);
      await this.realm.revokePublicRead(this.args.realmURL);
    } catch (error) {
      this.saveError = `Couldn’t hide your other cards. Try again. ${messageOf(error)}`;
      return;
    }
    this.isConfirmingHide = false;
    await this.recheck();
    // The cards the home page links to are hidden now, so the warning names
    // them.
    await this.loadTask.perform();
    await keepFocus();
  });

  // The home page may need other rules than the ones written, when its code
  // changed meanwhile. The button that writes them is then offered again.
  private recheckTask = task(async (event: MouseEvent) => {
    let keepFocus = keepFocusInStep(event);
    await this.recheck();
    if (!this.isHomePageViewable && !this.recheckError) {
      try {
        let written = this.report?.homePageRules;
        this.report = await this.realmServer.visitorAccess(this.args.realmURL);
        this.areRulesWritten = isEqual(this.report.homePageRules, written);
      } catch (error) {
        this.recheckError = messageOf(error);
      }
    }
    await keepFocus();
  });

  private async recheck() {
    this.recheckError = undefined;
    try {
      await this.args.recheckHomePage();
    } catch (error) {
      this.recheckError = messageOf(error);
    }
  }

  <template>
    {{#if (eq this.step undefined)}}
      <p class='muted' data-test-host-url-wizard-loading>Loading…</p>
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
            <HowItWorks @realmName={{@realmName}} @address={{@address}} />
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
              {{else}}
                <div
                  class={{cn 'state' is-public=this.isHomePageViewable}}
                  data-test-visitor-access-state
                >
                  <p role='status'>
                    {{#if this.isHomePageViewable}}
                      <Check
                        class='state-icon'
                        width='16'
                        height='16'
                        aria-hidden='true'
                      />
                      <strong>Visitors can see your home page.</strong>
                      {{#if this.everyoneCanRead}}
                        Every card in the workspace is public, including new
                        ones.
                      {{/if}}
                    {{else}}
                      <strong>Visitors can’t see your home page yet.</strong>
                      {{#if this.isSaved}}
                        A change can take a minute to reach them.
                      {{/if}}
                    {{/if}}
                  </p>
                  {{#unless this.isHomePageViewable}}
                    {{#if this.isSaved}}
                      <Button
                        @appearance='outlined'
                        @busy={{this.recheckTask.isRunning}}
                        {{on 'click' (perform this.recheckTask)}}
                        data-test-visitor-access-recheck
                      >Check again</Button>
                    {{else if this.canSave}}
                      <Button
                        @tone='primary'
                        @appearance='accent'
                        @busy={{this.isSaving}}
                        @busyLabel='Saving'
                        @disabled={{not this.report}}
                        {{on 'click' (perform this.saveTask)}}
                        data-test-visitor-access-save
                      >Make home page public</Button>
                    {{/if}}
                  {{else if this.canHide}}
                    <Button
                      @appearance='outlined'
                      data-hide-cards
                      {{on 'click' this.askToHide}}
                      data-test-visitor-access-hide
                    >Make only the home page public</Button>
                  {{/unless}}
                </div>
                {{#if this.isConfirmingHide}}
                  <Alert
                    @tone='warning'
                    @title='Hide every card but the home page?'
                    role='group'
                    aria-label='Hide every card but the home page'
                    tabindex='-1'
                    {{focusOnInsert}}
                    data-test-visitor-access-confirm-hide
                  >
                    <:default>
                      Visitors will see only your home page. To show them other
                      cards again, add rules for those cards in the policy card.
                    </:default>
                    <:action>
                      <Button
                        @tone='neutral'
                        @appearance='plain'
                        @size='sm'
                        @disabled={{this.hideTask.isRunning}}
                        {{on 'click' this.cancelHide}}
                        data-test-visitor-access-cancel-hide
                      >Cancel</Button>
                      <Button
                        @tone='primary'
                        @appearance='accent'
                        @size='sm'
                        @busy={{this.hideTask.isRunning}}
                        @busyLabel='Hiding'
                        {{on 'click' (perform this.hideTask)}}
                        data-test-visitor-access-confirm-hide-button
                      >Hide other cards</Button>
                    </:action>
                  </Alert>
                {{/if}}
                {{#if this.saveError}}
                  <p
                    class='error'
                    role='alert'
                    data-test-visitor-access-save-error
                  >
                    {{this.saveError}}
                  </p>
                {{/if}}
                {{#if this.recheckError}}
                  <p
                    class='error'
                    role='alert'
                    data-test-visitor-access-recheck-error
                  >
                    Couldn’t check your home page.
                    {{this.recheckError}}
                  </p>
                {{/if}}
                {{#unless this.isHomePageViewable}}
                  {{#if this.isSaved}}
                    {{#if @homePage}}
                      <HostURLHomePageProblem @homePage={{@homePage}} />
                    {{/if}}
                  {{else if (not this.canWrite)}}
                    <Alert
                      @tone='info'
                      @title='You can’t change what visitors see'
                      data-test-visitor-access-read-only
                    >
                      Ask someone who can edit
                      {{@realmName}}
                      to make its home page public.
                    </Alert>
                  {{else if this.foreignPolicyCard}}
                    <Alert
                      @tone='info'
                      @title='This workspace’s policy is stored in another workspace'
                      data-test-visitor-access-foreign-policy
                    >
                      Its rules may govern other workspaces too, so this wizard
                      doesn’t change them. To make your home page public, edit
                      <code>{{this.foreignPolicyCard}}</code>.
                    </Alert>
                  {{/if}}
                {{/unless}}
                {{#if this.loadError}}
                  <Alert
                    @tone='danger'
                    @title='The cards your home page links to could not be loaded'
                    data-test-visitor-access-load-error
                  >
                    <:default>{{this.loadError}}</:default>
                    <:action>
                      <Button
                        class='alert-button'
                        @tone='neutral'
                        @appearance='outlined'
                        @size='sm'
                        {{on 'click' (perform this.loadTask)}}
                        data-test-visitor-access-retry-load
                      >Retry</Button>
                    </:action>
                  </Alert>
                {{else if this.loadTask.isRunning}}
                  <p class='muted' data-test-visitor-access-loading>Loading…</p>
                {{else if this.hiddenCardCount}}
                  <Alert
                    @tone='warning'
                    @title={{this.warningTitle}}
                    data-test-visitor-access-hidden-cards
                  >
                    {{this.warningText}}
                    {{#if this.policyCard}}
                      <div class='policy-action'>
                        <Button
                          class='alert-button'
                          @tone='neutral'
                          @appearance='outlined'
                          @size='sm'
                          {{on 'click' this.openPolicyCard}}
                          data-test-visitor-access-open-policy
                        >Adjust card visibility policies in the policy card</Button>
                      </div>
                    {{/if}}
                  </Alert>
                {{/if}}
              {{/if}}
            </div>
          {{else}}
            <div class='access' data-test-host-url-address-step>
              <h3 class='step-title'>Where it lives</h3>
              {{#unless @isMounted}}
                <p class='muted'>Pick an address. You can add more later.</p>
              {{/unless}}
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
              Changes are saved as you make them.
            </span>
          {{else}}
            {{#unless (or wizard.canAdvance wizard.refused)}}
              <span class='muted' data-test-wizard-hint>
                {{this.blockedReason}}
              </span>
            {{/unless}}
            <Button
              class='next'
              @tone={{if this.isNextSecondary 'neutral' 'primary'}}
              @appearance={{if this.isNextSecondary 'outlined' 'accent'}}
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
      /* It takes focus only from code, when the button that had it goes away. */
      .access:focus {
        outline: none;
      }
      .muted {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .state {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--boxel-sp-xs) var(--boxel-sp);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-radius: var(--boxel-border-radius);
        background: var(--muted);
      }
      .is-public {
        background: color-mix(in oklab, var(--success) 12%, var(--background));
      }
      .state-icon {
        /* Sits on the line of the text beside it. */
        vertical-align: text-bottom;
      }
      .policy-action {
        margin-top: var(--boxel-sp-2xs);
      }
      /* Stands out from the alert's tint. The policy card's label is longer
         than a narrow dialog is wide. */
      .alert-button {
        --pretui-button-secondary-bg: var(--background);
        white-space: normal;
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

// A button goes away once what it does is done. Focus then moves to the step, so
// a keyboard or screen reader user keeps their place.
function keepFocusInStep(event: MouseEvent) {
  let button = event.currentTarget as HTMLElement;
  let step = stepOf(event);
  return async () => {
    await renderSettled();
    if (!button.isConnected) {
      step?.focus();
    }
  };
}

function stepOf(event: Event) {
  return (event.currentTarget as HTMLElement).closest<HTMLElement>(
    '[data-access-step]',
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

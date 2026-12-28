import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import type Owner from '@ember/owner';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { Checkbox } from '@cardstack/pretui/components/checkbox';
import { RadioGroup } from '@cardstack/pretui/components/radio-group';
import { eq, or } from '@cardstack/pretui/helpers';
import { restartableTask, task } from 'ember-concurrency';

import type {
  VisitorAccessCard,
  VisitorAccessFoundType,
  VisitorAccessOption,
  VisitorAccessPreview,
  VisitorAccessReport,
  VisitorAccessRule,
} from '@cardstack/runtime-common/realm-operations';

import { Submodes } from '@cardstack/host/components/submode-switcher';
import type CardService from '@cardstack/host/services/card-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';

import {
  readPolicyCard,
  sameRules,
  visitorRulesIn,
  writeVisitorRules,
} from '@cardstack/host/utils/visitor-access-policy';

// The Host URLs dialog's choice of what visitors who aren't signed in can see.
//
// A site needs its home card and that card's code open to them (ADR 033 §1.6).
// Opening the whole realm does that, and opens every draft with it, so the
// dialog recommends a narrower opening: rules in the realm's policy that open
// the home card and the cards a visitor reaches from it. Before anything is
// saved, it shows which cards a visitor would see and which stay private,
// counting the rules someone else wrote as well as the dialog's own.
//
// "Make private again" removes what the dialog opened: its own rules, which
// it finds by the mark it writes on them (`utils/visitor-access-policy.ts`),
// and the permission that lets everyone read the realm. Rules anyone else
// wrote stay.
//
// A search in a card's template can show cards nothing links to. The dialog
// lists their types, and opens only the ones the user checks: the server
// proposes the rules again for each choice.
//
// The two choices it writes are shortcuts for common setups. A third, custom
// choice writes nothing: it explains that the policy card can open anything
// else, and opens that card in code mode.

type Choice = VisitorAccessOption | 'everyone' | 'custom';

type Linked = NonNullable<VisitorAccessReport['options']['linked']>;

// What visitors can see now, as far as the dialog can tell.
type Current =
  | Choice
  // The dialog's rules are in the policy, but no longer match what it
  // proposes: the realm changed since they were written.
  | 'outdated'
  // Only rules someone else wrote open anything, if they do.
  | 'policy'
  | 'private';

// How many cards each list in the preview names before it says how many more
// there are.
const LISTED = 8;

// How many cards each found type names.
const FOUND_LISTED = 3;

const CHOICE_LABELS: Record<Choice, string> = {
  linked: 'The home card and the cards it leads to',
  everyone: 'Every card in this workspace',
  custom: 'Custom rules in the policy card',
};

interface Signature {
  Args: {
    realmURL: string;
    // Whether the workspace is mounted at a host URL, so that making it
    // private takes its sites offline and asks first.
    mounted: boolean;
    // Called after a change, so the dialog can check the home page again.
    // `opensHomePage` says whether the saved choice lets visitors who aren't
    // signed in view the home page. It is undefined when the save failed.
    onChange: (opensHomePage?: boolean) => Promise<void> | void;
    // Closes the dialog, before the policy card opens in code mode.
    onLeave?: () => void;
  };
}

export default class HostURLVisitorAccess extends Component<Signature> {
  @service declare private cardService: CardService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;

  @tracked private report: VisitorAccessReport | undefined;
  // The proposal for the found types the user checked, once they change the
  // ones the report opened.
  @tracked private proposal: Linked | undefined;
  // The found types the user checked, by type key.
  @tracked private chosenFound: string[] | undefined;
  // The rules the dialog wrote before, as found in the policy card.
  @tracked private dialogRules: VisitorAccessRule[] = [];
  // How many rules in the policy card someone else wrote.
  @tracked private otherRuleCount = 0;
  @tracked private choice: Choice | undefined;
  @tracked private loadError: string | undefined;
  @tracked private saveError: string | undefined;
  // Making a mounted workspace private waits for the user to confirm it.
  @tracked private confirmingPrivate = false;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.loadTask.perform();
  }

  private loadTask = restartableTask(async () => {
    this.loadError = undefined;
    try {
      let report = await this.realmServer.visitorAccess(this.args.realmURL);
      let dialogRules: VisitorAccessRule[] = [];
      let otherRuleCount = 0;
      if (report.policyCard && report.policyCardInRealm) {
        let { rules } = await readPolicyCard(
          this.cardService,
          report.policyCard,
        );
        dialogRules = visitorRulesIn(rules);
        otherRuleCount = rules.length - dialogRules.length;
      }
      this.report = report;
      this.proposal = undefined;
      this.chosenFound = undefined;
      this.dialogRules = dialogRules;
      this.otherRuleCount = otherRuleCount;
      this.choice = undefined;
    } catch (error) {
      this.loadError = messageOf(error);
    }
  });

  // A failure leaves the last proposal, so nothing is saved for a choice it
  // didn't read.
  private proposalTask = restartableTask(async (found: string[]) => {
    this.saveError = undefined;
    try {
      let report = await this.realmServer.visitorAccess(
        this.args.realmURL,
        found,
      );
      this.proposal = report.options.linked;
    } catch (error) {
      this.chosenFound = undefined;
      this.saveError = messageOf(error);
    }
  });

  private get linked(): Linked | undefined {
    return this.proposal ?? this.report?.options.linked;
  }

  private get foundTypes(): VisitorAccessFoundType[] {
    return this.linked?.foundTypes ?? [];
  }

  private get foundInOpenFolders(): VisitorAccessFoundType[] {
    return this.linked?.foundInOpenFolders ?? [];
  }

  private isFoundChosen = (type: VisitorAccessFoundType) =>
    this.chosenFound ? this.chosenFound.includes(typeKey(type)) : type.included;

  @action
  private toggleFound(type: VisitorAccessFoundType, checked: boolean) {
    let key = typeKey(type);
    let chosen = this.foundTypes
      .filter((t) => this.isFoundChosen(t))
      .map(typeKey)
      .filter((k) => k !== key);
    this.chosenFound = checked ? [...chosen, key] : chosen;
    this.proposalTask.perform(this.chosenFound);
  }

  // "Author in people/: Ada (people/ada), people/bob and 3 more."
  private foundSample = (type: VisitorAccessFoundType) => {
    let names = type.cards
      .slice(0, FOUND_LISTED)
      .map((card) => this.label(card));
    let more = type.count - names.length;
    let sample =
      more > 0 ? `${names.join(', ')} and ${more} more` : names.join(', ');
    return `${type.targetType.name} in ${type.paths.join(', ')}: ${sample}.`;
  };

  // The sample, then "If checked, every Author in people/ is shown,
  // including ones added later." The rule opens the whole folder, so it
  // opens cards there that the search left out too.
  private foundSummary = (type: VisitorAccessFoundType) => {
    let folders = type.paths.filter((path) => path.endsWith('/'));
    let folderLine =
      folders.length > 0
        ? ` If checked, every ${type.targetType.name} in ${folders.join(', ')} is shown, including ones added later.`
        : '';
    return `${this.foundSample(type)}${folderLine}`;
  };

  private openFolderSummary = (type: VisitorAccessFoundType) =>
    `${this.foundSample(type)} Visitors see these anyway, because linked ${type.targetType.name} cards open the same folder.`;

  // Whether the checked found types open other cards than the saved rules.
  private get foundChanged(): boolean {
    return Boolean(
      this.proposal && !sameRules(this.dialogRules, this.proposal.rules),
    );
  }

  private get current(): Current {
    let report = this.report;
    if (!report) {
      return 'private';
    }
    if (report.everyoneCanRead) {
      return 'everyone';
    }
    if (this.dialogRules.length > 0) {
      let proposal = report.options.linked;
      return proposal && sameRules(this.dialogRules, proposal.rules)
        ? 'linked'
        : 'outdated';
    }
    return this.otherRuleCount > 0 ? 'policy' : 'private';
  }

  // The choice the radio group shows: the user's, or else what is open now,
  // or else the recommended one.
  private get selected(): Choice {
    if (this.choice) {
      return this.choice;
    }
    let current = this.current;
    if (current === 'everyone' || current === 'linked') {
      return current;
    }
    // Rules someone else wrote are a custom setup.
    if (current === 'policy') {
      return 'custom';
    }
    return this.canWritePolicy ? 'linked' : 'everyone';
  }

  // The dialog writes rules only to a policy card in this realm: one in
  // another realm can govern other realms too, and rule paths are judged in
  // each of them.
  private get canWritePolicy(): boolean {
    let report = this.report;
    return Boolean(report && (!report.policyCard || report.policyCardInRealm));
  }

  private get foreignPolicyCard(): string | undefined {
    let report = this.report;
    return report?.policyCard && !report.policyCardInRealm
      ? report.policyCard
      : undefined;
  }

  // The file of the policy card that governs this realm, wherever it is.
  private get policyCardFile(): string | undefined {
    let card = this.report?.policyCard;
    if (!card) {
      return undefined;
    }
    return card.endsWith('.json') ? card : `${card}.json`;
  }

  private get policyCardPath(): string | undefined {
    let file = this.policyCardFile;
    return file ? this.path(file) : undefined;
  }

  @action
  private async openPolicyCard() {
    let file = this.policyCardFile;
    if (!file) {
      return;
    }
    this.args.onLeave?.();
    this.operatorModeStateService.updateSubmode(Submodes.Code);
    await this.operatorModeStateService.updateCodePath(new URL(file));
  }

  private get options() {
    let narrow = !this.canWritePolicy;
    return [
      {
        value: 'linked',
        label: `${CHOICE_LABELS.linked} (recommended)`,
        description:
          'The home card, the pages the workspace’s routes serve, and the cards a visitor reaches from them by following links, with their images and code. A new card of the same type in the same folder, or in a folder inside it, is shown too, so keep drafts in a folder outside the ones this opens.',
        disabled: narrow,
      },
      {
        value: 'everyone',
        label: CHOICE_LABELS.everyone,
        description:
          'Every card, file and module in the workspace, including drafts and cards that nothing links to.',
      },
      // Not a setup the dialog writes: it points to the policy card, where
      // rules can open anything the two shortcuts above don't.
      {
        value: 'custom',
        label: CHOICE_LABELS.custom,
        description:
          'Write rules in the workspace’s policy card for exactly what visitors can see: some folders, only some card types, signed-in users, rate limits.',
      },
    ];
  }

  private get preview(): VisitorAccessPreview | undefined {
    let selected = this.selected;
    return selected === 'everyone' || selected === 'custom'
      ? undefined
      : this.linked?.preview;
  }

  private get currentSummary(): string {
    switch (this.current) {
      case 'everyone':
        return 'Anyone, signed in or not, can read every card in this workspace.';
      case 'linked':
        return 'Anyone, signed in or not, can read the home card and the cards it leads to.';
      case 'outdated':
        return 'Anyone, signed in or not, can read the cards this dialog opened earlier. The workspace has changed since, so saving again opens what it holds now.';
      case 'policy':
        return 'Visitors who are not signed in can read only what the rules in this workspace’s policy open to them.';
      default:
        return 'Visitors who are not signed in can’t read any card in this workspace.';
    }
  }

  private get isSaveDisabled(): boolean {
    let selected = this.selected;
    return (
      !this.report ||
      this.proposalTask.isRunning ||
      selected === 'custom' ||
      (selected === this.current &&
        !(selected === 'linked' && this.foundChanged)) ||
      (selected !== 'everyone' && !this.canWritePolicy)
    );
  }

  private get canMakePrivate(): boolean {
    let current = this.current;
    return (
      current === 'everyone' || current === 'linked' || current === 'outdated'
    );
  }

  private get isBusy() {
    return this.saveTask.isRunning || this.proposalTask.isRunning;
  }

  @action
  private choose(value: string) {
    this.choice = value as Choice;
  }

  @action
  private save() {
    this.saveTask.perform(this.selected);
  }

  @action
  private makePrivate() {
    if (this.args.mounted) {
      this.confirmingPrivate = true;
    } else {
      this.saveTask.perform('private');
    }
  }

  @action
  private cancelMakePrivate() {
    this.confirmingPrivate = false;
  }

  @action
  private confirmMakePrivate() {
    this.confirmingPrivate = false;
    this.saveTask.perform('private');
  }

  private saveTask = task(async (target: Choice | 'private') => {
    let report = this.report;
    if (!report || target === 'custom') {
      return;
    }
    this.saveError = undefined;
    let realmURL = this.args.realmURL;
    let policyCard = report.policyCardInRealm ? report.policyCard : undefined;
    let opensHomePage: boolean | undefined = target !== 'private';
    try {
      if (target === 'everyone') {
        await this.realm.grantPublicRead(realmURL);
        if (policyCard && this.dialogRules.length > 0) {
          await writeVisitorRules(this.cardService, {
            realmURL,
            policyCard,
            rules: [],
          });
        }
      } else {
        let rules = target === 'private' ? [] : (this.linked?.rules ?? []);
        if (this.canWritePolicy) {
          // The new rules are written before the realm-wide permission is
          // removed, so the home page stays open while it changes.
          await writeVisitorRules(this.cardService, {
            realmURL,
            policyCard,
            rules,
          });
        }
        if (report.everyoneCanRead) {
          await this.realm.revokePublicRead(realmURL);
        }
      }
    } catch (error) {
      this.saveError = messageOf(error);
      opensHomePage = undefined;
    }
    await this.loadTask.perform();
    await this.args.onChange(opensHomePage);
  });

  private label = (card: VisitorAccessCard) =>
    card.title ? `${card.title} (${this.path(card.id)})` : this.path(card.id);

  private path = (id: string) =>
    id.startsWith(this.args.realmURL)
      ? id.slice(this.args.realmURL.length)
      : id;

  private listed = <T,>(items: T[]) => items.slice(0, LISTED);

  private more = (total: number, items: unknown[]) =>
    Math.max(0, total - Math.min(items.length, LISTED));

  private refusedLinksListed = (preview: VisitorAccessPreview) =>
    preview.refusedLinks.slice(0, LISTED);

  <template>
    <div class='visitor-access' data-test-visitor-access>
      {{#if this.loadError}}
        <p class='error' role='alert' data-test-visitor-access-load-error>
          {{this.loadError}}
        </p>
      {{else if this.report}}
        <p data-test-visitor-access-current={{this.current}}>
          {{this.currentSummary}}
        </p>
        {{#if this.foreignPolicyCard}}
          <Alert
            @tone='info'
            @title='This workspace’s policy is stored in another workspace'
            data-test-visitor-access-foreign-policy
          >
            Its rules may govern other workspaces too, so this dialog doesn’t
            change them. To open less than the whole workspace, add rules to
            <code>{{this.foreignPolicyCard}}</code>.
          </Alert>
        {{/if}}

        <h4 id='visitor-access-choice' class='subtitle'>Visitors can see</h4>
        <RadioGroup
          @options={{this.options}}
          @value={{this.selected}}
          @onValueChange={{this.choose}}
          @disabled={{this.isBusy}}
          aria-labelledby='visitor-access-choice'
          data-test-visitor-access-choice
        />

        {{#if this.preview}}
          <div class='preview' data-test-visitor-access-preview>
            {{#if (or this.foundTypes.length this.foundInOpenFolders.length)}}
              <fieldset class='found' data-test-visitor-access-found>
                <legend class='subtitle'>Cards only a page’s search shows</legend>
                <p class='muted'>
                  No card links to these cards, but a search in a card’s
                  template shows them.
                  {{#if this.foundTypes.length}}
                    Check each type visitors can see.
                  {{/if}}
                </p>
                {{! Each proposal lists the same types in the same order, so
                    keying by index keeps the checkbox someone just toggled,
                    and its focus. }}
                {{#each this.foundTypes key='@index' as |type|}}
                  <Checkbox
                    @checked={{this.isFoundChosen type}}
                    @disabled={{this.saveTask.isRunning}}
                    @onCheckedChange={{fn this.toggleFound type}}
                    data-test-visitor-access-found-type={{type.targetType.name}}
                  >{{this.foundSummary type}}</Checkbox>
                {{/each}}
                {{#each this.foundInOpenFolders as |type|}}
                  <p
                    data-test-visitor-access-found-open={{type.targetType.name}}
                  >{{this.openFolderSummary type}}</p>
                {{/each}}
              </fieldset>
            {{/if}}
            <div role='status' data-test-visitor-access-status>
              {{#if this.proposalTask.isRunning}}
                <p class='muted' data-test-visitor-access-updating>
                  Updating what visitors will see…
                </p>
              {{/if}}
              <p data-test-visitor-access-opened-count>
                Visitors will see
                {{this.preview.openedCount}}
                {{if (eq this.preview.openedCount 1) 'card' 'cards'}}.
              </p>
            </div>
            <ul class='cards' data-test-visitor-access-opened>
              {{#each (this.listed this.preview.opened) as |card|}}
                <li data-test-visitor-access-opened-card={{card.id}}>
                  {{this.label card}}
                </li>
              {{/each}}
              {{#let
                (this.more this.preview.openedCount this.preview.opened)
                as |more|
              }}
                {{#if more}}
                  <li class='muted'>and {{more}} more</li>
                {{/if}}
              {{/let}}
            </ul>
            <p data-test-visitor-access-private-count>
              {{this.preview.privateCount}}
              {{if (eq this.preview.privateCount 1) 'card stays' 'cards stay'}}
              private.
            </p>
            {{#if this.preview.privateCount}}
              <ul class='cards' data-test-visitor-access-private>
                {{#each (this.listed this.preview.private) as |card|}}
                  <li data-test-visitor-access-private-card={{card.id}}>
                    {{this.label card}}
                  </li>
                {{/each}}
                {{#let
                  (this.more this.preview.privateCount this.preview.private)
                  as |more|
                }}
                  {{#if more}}
                    <li class='muted'>and {{more}} more</li>
                  {{/if}}
                {{/let}}
              </ul>
            {{/if}}
            {{#if this.preview.fileCount}}
              <p data-test-visitor-access-file-count>
                Visitors will also see
                {{this.preview.fileCount}}
                {{if (eq this.preview.fileCount 1) 'file' 'files'}}
                that these cards show.
              </p>
              <ul class='cards' data-test-visitor-access-files>
                {{#each (this.listed this.preview.files) as |file|}}
                  <li data-test-visitor-access-file={{file}}>{{file}}</li>
                {{/each}}
                {{#let
                  (this.more this.preview.fileCount this.preview.files)
                  as |more|
                }}
                  {{#if more}}
                    <li class='muted'>and {{more}} more</li>
                  {{/if}}
                {{/let}}
              </ul>
            {{/if}}
            {{#if this.preview.refusedLinks.length}}
              <Alert
                @tone='warning'
                @title='Some linked cards will be left out'
                data-test-visitor-access-refused-links
              >
                Visitors may not read these linked cards, so they’re left out of
                the card that links to them:
                <ul class='cards'>
                  {{#each (this.refusedLinksListed this.preview) as |link|}}
                    <li data-test-visitor-access-refused-link={{link.to}}>
                      {{this.path link.from}}
                      →
                      {{this.path link.to}}
                    </li>
                  {{/each}}
                </ul>
              </Alert>
            {{/if}}
            {{#if this.preview.unjudgedGrants}}
              <p class='muted' data-test-visitor-access-unjudged>
                Other rules in this workspace’s policy may also let visitors see
                cards. These counts don’t include them.
              </p>
            {{/if}}
            {{#if this.preview.truncated}}
              <p class='muted' data-test-visitor-access-truncated>
                The home card leads to too many cards to follow every link, so
                some linked cards may stay private.
              </p>
            {{/if}}
          </div>
        {{else if (eq this.selected 'custom')}}
          <div class='preview' data-test-visitor-access-custom>
            <p>
              A
              <code>RealmPolicy</code>
              card holds rules that say who can do what, on which cards and
              files. Rules can name folders or files, card types, signed-in
              users, and rate limits. The dialog keeps any rule it didn’t write.
            </p>
            {{#if this.policyCardFile}}
              <p>
                <Button
                  @tone='primary'
                  @size='sm'
                  {{on 'click' this.openPolicyCard}}
                  data-test-visitor-access-open-policy
                >Open {{this.policyCardPath}}</Button>
              </p>
            {{else}}
              <p>
                This workspace has no policy card yet. Save the first choice to
                create
                <code>policy.json</code>, then change its rules. Or create a
                <code>RealmPolicy</code>
                card yourself and set
                <code>policy</code>
                in
                <code>realm.json</code>
                to it.
              </p>
            {{/if}}
          </div>
        {{else if (eq this.selected 'everyone')}}
          <Alert
            @tone='warning'
            @title='Everything in this workspace will be public'
            data-test-visitor-access-everyone-warning
          >
            Anyone can read every card, file and module in this workspace,
            including drafts and cards no page links to. Cards added later are
            public as soon as they are saved.
          </Alert>
        {{/if}}

        <div class='actions'>
          {{#unless (eq this.selected 'custom')}}
            <Button
              @tone='primary'
              @appearance='accent'
              @size='sm'
              @busy={{this.saveTask.isRunning}}
              @disabled={{this.isSaveDisabled}}
              {{on 'click' this.save}}
              data-test-visitor-access-save
            >Save</Button>
          {{/unless}}
          {{#if this.canMakePrivate}}
            <Button
              @tone='neutral'
              @appearance='plain'
              @size='sm'
              @disabled={{this.isBusy}}
              {{on 'click' this.makePrivate}}
              data-test-visitor-access-make-private
            >Make private again</Button>
          {{/if}}
        </div>
        {{#if this.confirmingPrivate}}
          <Alert
            @tone='warning'
            @title='Make this workspace private?'
            role='group'
            data-test-visitor-access-confirm-private
          >
            <:default>
              Visitors who aren’t signed in can’t open any page of this
              workspace’s sites until you choose what they can see again.
            </:default>
            <:action>
              <Button
                @tone='neutral'
                @appearance='plain'
                @size='sm'
                {{on 'click' this.cancelMakePrivate}}
                data-test-visitor-access-cancel-private
              >Cancel</Button>
              <Button
                @tone='danger'
                @appearance='accent'
                @size='sm'
                {{on 'click' this.confirmMakePrivate}}
                data-test-visitor-access-confirm-private-button
              >Make private</Button>
            </:action>
          </Alert>
        {{/if}}
        {{#if this.saveError}}
          <p class='error' role='alert' data-test-visitor-access-save-error>
            {{this.saveError}}
          </p>
        {{/if}}
      {{else}}
        <p class='muted' data-test-visitor-access-loading>
          Reading what visitors can see…
        </p>
      {{/if}}
    </div>

    <style scoped>
      .visitor-access {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
      }
      .subtitle {
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        line-height: var(--boxel-line-height-sm);
      }
      .preview {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xxs);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .found {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-2xs);
        margin: 0;
        padding: 0 0 var(--boxel-sp-xs);
        min-inline-size: 0;
        overflow-wrap: anywhere;
        /* A row's text runs to several lines, so its box sits by the first. */
        --pretui-checkbox-align: flex-start;
        border: none;
        border-bottom: 1px solid var(--border);
      }
      .found legend {
        padding: 0;
      }
      .cards {
        margin: 0;
        padding-inline-start: var(--boxel-sp);
        overflow-wrap: anywhere;
      }
      .actions {
        display: flex;
        gap: var(--boxel-sp-xs);
      }
      .muted {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .error {
        color: var(--destructive-ink);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      code {
        overflow-wrap: anywhere;
      }
    </style>
  </template>
}

function typeKey({ targetType }: VisitorAccessFoundType): string {
  return `${targetType.module}/${targetType.name}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

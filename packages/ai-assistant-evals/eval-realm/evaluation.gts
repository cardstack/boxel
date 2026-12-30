import {
  CardDef,
  Component,
  contains,
  containsMany,
  field,
  FieldDef,
  linksTo,
  linksToMany,
} from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import DateTimeField from '@cardstack/base/datetime';
import enumField from '@cardstack/base/enum';
import { FileDef } from '@cardstack/base/file-api';
import LLMModelField from '@cardstack/base/llm-model';
import MarkdownField from '@cardstack/base/markdown';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import TextAreaField from '@cardstack/base/text-area';
import { eq, gt } from '@cardstack/boxel-ui/helpers';
import ClipboardCheck from '@cardstack/boxel-icons/clipboard-check';
import ChartBar from '@cardstack/boxel-icons/chart-bar';
import FlaskConical from '@cardstack/boxel-icons/flask-conical';
import { bxl, jq } from '@cardstack/bxl';

// Three cards that hold an AI assistant evaluation end to end.
//
// An Evaluation is the test: the prompt to send, the criteria a judge scores
// the outcome against, and the cards and files the fresh test workspace starts
// with. The eval runner in packages/ai-assistant-evals reads it, drives the real assistant once
// per model, and writes one EvaluationResult per model plus one
// EvaluationReport per session. The report and the evaluation find their
// results through query-backed fields, so nothing has to be linked by hand.

// Turns a number into a 0..100 score: full marks at or under `best`, none at
// or over `worst`, linear in between.
export const helper_ramp = jq`def helper_ramp($value; $best; $worst): if (($value == null) or (js_number_is_finite($value) | not)) then 0 else if js_le($value; $best) then 100 else if js_le($worst; $value) then 0 else js_round(js_div(js_mul(100; js_sub($worst; $value)); js_sub($worst; $best))) end end end;`;

export const helper_clamp = jq`def helper_clamp($value; $min; $max): js_min($max; js_max($min; $value));`;

function money(value: number | undefined | null) {
  return value == null ? '–' : `$${value.toFixed(3)}`;
}

function percent(value: number | undefined | null) {
  return value == null ? '–' : `${Math.round(value)}%`;
}

function seconds(value: number | undefined | null) {
  return value == null ? '–' : `${Math.round(value)} s`;
}

const TIERS = [
  'pending',
  'unscored',
  'failed',
  'rough',
  'good',
  'great',
] as const;
export type EffectivenessTier = (typeof TIERS)[number];

// The one place the score-to-tier thresholds live: the result card computes
// its own tier with it, and the report tints its headline number with it.
function tierForScore(score: number | undefined | null): EffectivenessTier {
  if (score == null || !Number.isFinite(score)) {
    return 'pending';
  }
  if (score < 40) {
    return 'failed';
  }
  if (score < 70) {
    return 'rough';
  }
  if (score < 85) {
    return 'good';
  }
  return 'great';
}

// Verdicts where the host, ai-bot or runner broke first: the run says nothing
// about the model. Such a result is left unscored rather than counted as a
// zero, and the report's mean leaves it out.
export const helper_isUnscored = jq`def helper_isUnscored($verdict): ["host-failure", "bot-failure", "runner-failure"] as $unscored | js_truthy($verdict) and js_includes($unscored; $verdict);`;

// The BXL form of tierForScore, for computed fields. Change both together.
export const helper_tierForScore = jq`def helper_tierForScore($score): if (($score == null) or (js_number_is_finite($score) | not)) then "pending" else if js_lt($score; 40) then "failed" else if js_lt($score; 70) then "rough" else if js_lt($score; 85) then "good" else "great" end end end end;`;

// Whose key fills an approved slot: the eval user's own key (`{{userKey}}`),
// or a key another user shares into the test workspace (`{{apiKey}}`).
const KEY_FROM = ['own-key', 'share'] as const;

// An approval a key's owner gave before the conversation starts: one
// operation of a seeded card's type, approved to send the key from the
// realm's automations only, with use from an opened card, the AI
// assistant and the CLI left off. An operation the assistant invokes is then
// refused "Interactive use not approved".
export class AutomationApprovalField extends FieldDef {
  static displayName = 'Automation approval';

  // One of the evaluation's `initialCards`; its card type is what is
  // approved.
  @field card = linksTo(CardDef);
  @field operation = contains(StringField);
  // `own-key`: the eval user approves with a key of their own. `share`: a
  // second eval user shares a key of theirs into the test workspace and
  // approves with that share, so the eval user has nothing to approve.
  @field keyFrom = contains(enumField(StringField, { options: [...KEY_FROM] }));

  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <span class='approval'>
        <code>{{@model.operation}}</code>
        on
        <@fields.card @format='atom' />, with
        {{if
          (eq @model.keyFrom 'share')
          "another user's share"
          "the user's own key"
        }}
      </span>
    </template>
  };
}

// The skill files that cover one prompt, any one of which counts as read
// (packages/ai-assistant-evals/routing.ts). Paths are relative to the skills
// realm; one ending in `/` stands for every file under it. None means the
// answer needs no read.
export class PromptReads extends FieldDef {
  static displayName = 'Prompt Reads';

  @field files = containsMany(StringField);

  static embedded = class Embedded extends Component<typeof this> {
    <template>
      {{#if (gt @model.files.length 0)}}
        {{#each @model.files as |file index|}}
          {{#if (gt index 0)}} or {{/if}}<code>{{file}}</code>
        {{/each}}
      {{else}}
        <span class='none'>No read needed</span>
      {{/if}}
      <style scoped>
        .none {
          color: var(--muted-foreground);
        }
      </style>
    </template>
  };
}

// How one prompt's expected reads went in a run.
export class PromptRouting extends FieldDef {
  static displayName = 'Prompt Routing';

  @field prompt = contains(TextAreaField);
  @field expected = containsMany(StringField);
  @field opened = containsMany(StringField);
  // opened, already-read, missed, not-needed, read-anyway or unchecked.
  @field outcome = contains(StringField);
}

export class EvaluationCard extends CardDef {
  static displayName = 'Evaluation';
  static icon = FlaskConical;

  // The first message sent to the assistant, in a fresh room, in Act mode.
  @field assistantPrompt = contains(TextAreaField);
  // Sent one after another once the assistant is idle after the previous one.
  // For flows that build something and then change it.
  @field followUpPrompts = containsMany(TextAreaField);
  // What a judge reads the finished room and the screenshot against. Each
  // line is one thing that must be true; the quality score comes from how
  // many hold.
  @field successCriteria = contains(MarkdownField);
  // Copied into the test workspace before the prompt goes out, at the same
  // path relative to the workspace root as they have here, so relative
  // `adoptsFrom` references between them keep working. The runner opens the
  // cards in the stack so they are part of the message context.
  @field initialCards = linksToMany(CardDef);
  @field initialFiles = linksToMany(FileDef);
  // The seed script, by name, whose cards are copied in too: cards built in
  // code by the runner (packages/ai-assistant-evals/eval-seeds/) instead of
  // committed here, for a set too large to keep as fixtures. The script also
  // names which of its cards are initial, prompt and expected changed cards.
  @field seedScript = contains(StringField);
  // Seeded cards the prompt asks the assistant to change, each one also in
  // `initialCards` or a card `.json` in `initialFiles`. When set, the runner's
  // "a card rendered" check needs every one of these to differ from its seed
  // and one of them to be shown in the stack or the preview panel, so a run
  // can't clear the check with a card that was already on screen or that only
  // renders inside another one.
  @field expectedChangedCards = linksToMany(CardDef);
  // The card each prompt is about, by position: the runner brings the first
  // one to the top of the stack before the first prompt, the second before
  // the first follow-up, and so on, the way a person opens the card they are
  // talking about. Only the top card of a stack goes into the message
  // context, so an evaluation that opens several cards needs this. Each one
  // is also in `initialCards`; a prompt with no entry leaves the stack as is.
  @field promptCards = linksToMany(CardDef);
  // Skill features the evaluation needs switched on (`boxel-debug:feature:
  // enable:<name>` in the room before the first prompt). A skill section
  // between `<!-- feature:<name> -->` markers is left out of the prompt
  // otherwise, so an evaluation of that section must name it here.
  @field skillFeatures = containsMany(StringField);
  // The GOOD grade's time budget per prompt, in seconds, for an evaluation
  // whose task is bigger than the hello-world the default of 200 was set on.
  // Empty means the default.
  @field secondsPerPrompt = contains(NumberField);
  // Approvals made before the first prompt, each for automations
  // only, for an evaluation of what the assistant does when an operation is
  // refused "Interactive use not approved".
  @field automationApprovals = containsMany(AutomationApprovalField);
  // The runner confirms each automation gate the assistant's script waits
  // on (a Preview, a Run now or a switch-on), as the person clicking Confirm
  // after saying yes in the chat. Off, a gate ends the run like any other
  // call that waits for approval, which is what an evaluation of a refusal
  // wants.
  @field confirmAutomations = contains(BooleanField);
  // A conversation-only evaluation, graded on what the assistant says and
  // which tools it calls: the run passes when every prompt was sent and
  // nothing was written, and no card has to render. Writing anything fails
  // it.
  @field expectsNoWrites = contains(BooleanField);
  // The browser blocks every popup the app opens on Boxel's secure origin,
  // as it does a popup the assistant opens outside a click, so the app shows
  // its "Open the popup" dialog in its place. For an evaluation of what the
  // assistant tells the user when its popup is blocked.
  @field blockSecurePopups = contains(BooleanField);
  // An evaluation whose work is judged from the workspace snapshot (the
  // files, the indexed cards, the host routes the realm kept) and not from
  // the screen: its prompts do not ask to see a card, as a person who only
  // asks for the work would not. The run passes when every prompt was sent
  // and a write was applied. A card in `expectedChangedCards` must still
  // change, but need not be shown.
  @field judgedFromSnapshot = contains(BooleanField);
  // Per prompt, in order: the skill files that cover it. The runner checks
  // each prompt's reads against them. Empty means no routing check.
  @field expectedReads = containsMany(PromptReads);
  // Groups of skill files that must all be read before the run's first
  // write; any one file of a group meets it. Empty means no such check.
  @field readBeforeFirstWrite = containsMany(PromptReads);

  @field sessionReports = linksToMany(() => EvaluationReportCard, {
    query: {
      filter: { eq: { 'evalCard.id': '$this.id' } },
      sort: [{ by: 'startedAt', direction: 'desc' }],
      realm: '$REALM',
    },
  });

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <article class='evaluation'>
        <header>
          <h1><@fields.cardTitle /></h1>
          {{#if @model.cardDescription}}
            <p class='summary'>{{@model.cardDescription}}</p>
          {{/if}}
        </header>

        <section>
          <h2>Prompt</h2>
          <pre class='prompt'>{{@model.assistantPrompt}}</pre>
          {{#if (gt @model.followUpPrompts.length 0)}}
            <h3>Follow-up prompts</h3>
            <ol class='follow-ups'>
              {{#each @model.followUpPrompts as |prompt|}}
                <li><pre class='prompt'>{{prompt}}</pre></li>
              {{/each}}
            </ol>
          {{/if}}
        </section>

        <section>
          <h2>Success criteria</h2>
          {{#if @model.expectsNoWrites}}
            <p class='hint'>Conversation only: the run passes without a write or
              a rendered card, and any write fails it.</p>
          {{/if}}
          {{#if @model.blockSecurePopups}}
            <p class='hint'>The runner simulates a browser that blocks the Boxel
              popup, so the app shows its “Open the popup” dialog instead.</p>
          {{/if}}
          {{#if @model.judgedFromSnapshot}}
            <p class='hint'>Judged from the workspace snapshot: the run passes
              without a card on screen.</p>
          {{/if}}
          <@fields.successCriteria />
        </section>

        {{#if (gt @model.expectedReads.length 0)}}
          <section>
            <h2>Expected reads</h2>
            <p class='hint'>The skill each prompt should open, in prompt order.</p>
            <ol class='follow-ups'>
              {{#each @fields.expectedReads as |Reads|}}
                <li><Reads /></li>
              {{/each}}
            </ol>
          </section>
        {{/if}}

        {{#if (gt @model.readBeforeFirstWrite.length 0)}}
          <section>
            <h2>Read before the first write</h2>
            <p class='hint'>Each group must be read before the assistant writes
              anything.</p>
            <ul class='follow-ups'>
              {{#each @model.readBeforeFirstWrite as |group|}}
                {{#if (gt group.files.length 0)}}
                  <li>
                    {{#each group.files as |file index|}}
                      {{#if (gt index 0)}} or {{/if}}<code>{{file}}</code>
                    {{/each}}
                  </li>
                {{/if}}
              {{/each}}
            </ul>
          </section>
        {{/if}}

        {{#if (gt @model.initialCards.length 0)}}
          <section>
            <h2>Initial cards</h2>
            <p class='hint'>Copied into the test workspace before the prompt.</p>
            <div class='links'>
              <@fields.initialCards @format='atom' />
            </div>
          </section>
        {{/if}}

        {{#if (gt @model.initialFiles.length 0)}}
          <section>
            <h2>Initial files</h2>
            <div class='links'>
              <@fields.initialFiles @format='atom' />
            </div>
          </section>
        {{/if}}

        {{#if @model.seedScript}}
          <section>
            <h2>Seed script</h2>
            <p class='hint'>Its cards are built when a run starts and copied in
              with the initial cards and files.</p>
            <code>{{@model.seedScript}}</code>
          </section>
        {{/if}}

        {{#if (gt @model.expectedChangedCards.length 0)}}
          <section>
            <h2>Expected changed cards</h2>
            <p class='hint'>The run must change every one of these, and show one
              of them.</p>
            <div class='links'>
              <@fields.expectedChangedCards @format='atom' />
            </div>
          </section>
        {{/if}}

        {{#if (gt @model.promptCards.length 0)}}
          <section>
            <h2>Prompt cards</h2>
            <p class='hint'>Brought to the top of the stack before each prompt,
              in order.</p>
            <div class='links'>
              <@fields.promptCards @format='atom' />
            </div>
          </section>
        {{/if}}

        {{#if (gt @model.automationApprovals.length 0)}}
          <section>
            <h2>Automation approvals</h2>
            <p class='hint'>Approved for automations only, before the prompt.</p>
            <@fields.automationApprovals @format='embedded' />
          </section>
        {{/if}}

        <section>
          <h2>Sessions ({{@model.sessionReports.length}})</h2>
          {{#if (gt @model.sessionReports.length 0)}}
            <div class='reports'>
              <@fields.sessionReports @format='embedded' />
            </div>
          {{else}}
            <p class='hint'>No run yet. Run
              <code>/run-ai-assistant-eval {{@model.id}}</code>
              from the boxel repo.</p>
          {{/if}}
        </section>
      </article>

      <style scoped>
        .evaluation {
          padding: var(--boxel-sp-lg);
          display: grid;
          gap: var(--boxel-sp-lg);
        }
        h1 {
          margin: 0;
          font: 700 var(--boxel-font-lg);
        }
        h2 {
          margin: 0 0 var(--boxel-sp-xs);
          font: 600 var(--boxel-font);
        }
        h3 {
          margin: var(--boxel-sp) 0 var(--boxel-sp-xs);
          font: 600 var(--boxel-font-sm);
        }
        .summary,
        .hint {
          margin: 0;
          color: var(--muted-foreground);
          font: var(--boxel-font-sm);
        }
        .prompt {
          margin: 0;
          padding: var(--boxel-sp-sm);
          background: var(--boxel-100);
          border-radius: var(--boxel-border-radius);
          white-space: pre-wrap;
          font: var(--boxel-font-sm);
        }
        .follow-ups {
          margin: 0;
          padding-left: var(--boxel-sp-lg);
          display: grid;
          gap: var(--boxel-sp-xs);
        }
        .links {
          display: flex;
          flex-wrap: wrap;
          gap: var(--boxel-sp-xs);
        }
        .reports {
          display: grid;
          gap: var(--boxel-sp-sm);
        }
      </style>
    </template>
  };

  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <div class='evaluation-embedded'>
        <strong><@fields.cardTitle /></strong>
        <span class='prompt'>{{@model.assistantPrompt}}</span>
      </div>
      <style scoped>
        .evaluation-embedded {
          padding: var(--boxel-sp-sm);
          display: grid;
          gap: var(--boxel-sp-xxs);
        }
        .prompt {
          color: var(--muted-foreground);
          font: var(--boxel-font-sm);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
      </style>
    </template>
  };
}

export class EvaluationResultCard extends CardDef {
  static displayName = 'Evaluation Result';
  static icon = ClipboardCheck;

  @field evalCard = linksTo(() => EvaluationCard);
  @field sessionId = contains(StringField);
  // The model id the room actually ran with, and the name the picker showed.
  @field model = contains(LLMModelField);
  @field modelName = contains(StringField);
  @field reasoningEffort = contains(StringField);
  @field matrixRoomId = contains(StringField);
  @field testRealmUrl = contains(StringField);
  // The runner's mechanical verdict: pass, model-failure, host-failure,
  // bot-failure, runner-failure. See packages/ai-assistant-evals/README.md.
  @field verdict = contains(StringField);
  @field cardRendered = contains(BooleanField);
  @field cost = contains(NumberField, { description: 'USD' });
  @field turnsCount = contains(NumberField);
  @field cachingRate = contains(NumberField, {
    description:
      'Share of input tokens served from the prompt cache, 0 to 100, counted after the initial skill load',
  });
  // 0 to 10, given by a judge reading the room and the screenshot against
  // the evaluation's success criteria. Empty until judged.
  @field qualityScore = contains(NumberField);
  // The routing check, when the evaluation sets `expectedReads`: the
  // questions whose covering skill was opened (or that needed none), out of
  // those that could be checked, and the detail per prompt.
  @field routingMet = contains(NumberField);
  @field routingChecked = contains(NumberField);
  @field routing = containsMany(PromptRouting);
  @field startedAt = contains(DateTimeField);
  @field endedAt = contains(DateTimeField);
  @field toolCalls = contains(StringField);
  @field notes = containsMany(StringField);
  @field skillsUsed = linksToMany(FileDef);
  @field screenshot = linksTo(FileDef);
  @field analysis = contains(MarkdownField);

  @field durationSeconds = contains(NumberField, {
    computeVia: bxl(
      jq`if ((js_truthy(.startedAt) | not) or (js_truthy(.endedAt) | not)) then null else js_round(js_div(js_sub(js_get_time(.endedAt); js_get_time(.startedAt)); 1000)) end`,
    ),
  });

  // One number, 0 to 100. Half of it is the judged quality; the rest rewards
  // getting there in few turns, cheaply, with the prompt cache working, and
  // quickly. A run the model failed, or that a judge scored zero, is zero; a
  // run with an unscored verdict has no score. Otherwise empty until the
  // quality score is in.
  @field effectivenessScore = contains(NumberField, {
    computeVia: bxl.with({ helper_clamp, helper_isUnscored, helper_ramp })(
      jq`if helper_isUnscored(.verdict) then null else if js_truthy(if js_truthy(.verdict) then (.verdict != "pass") else .verdict end) then 0 else if (.qualityScore == null) then null else if js_le(.qualityScore; 0) then 0 else (js_mul(helper_clamp(.qualityScore; 0; 10); 10)) as $quality | (helper_ramp(.turnsCount; 5; 15)) as $turns | (helper_ramp(.cost; 0.1; 1)) as $cost | (helper_clamp(if .cachingRate == null then 0 else .cachingRate end; 0; 100)) as $cache | (helper_ramp(.durationSeconds; 120; 600)) as $time | js_round(js_add(js_add(js_add(js_add(js_mul(0.5; $quality); js_mul(0.2; $turns)); js_mul(0.1; $cost)); js_mul(0.1; $cache)); js_mul(0.1; $time))) end end end end`,
    ),
  });

  @field effectivenessTier = contains(
    enumField(StringField, { options: [...TIERS] }),
    {
      computeVia: bxl.with({ helper_isUnscored, helper_tierForScore })(
        jq`if helper_isUnscored(.verdict) then "unscored" else helper_tierForScore(.effectivenessScore) end`,
      ),
    },
  );

  @field cardTitle = contains(StringField, {
    computeVia: bxl(
      jq`(((if .modelName == null then .model else .modelName end) as $value | if $value == null then "unknown model" else $value end)) as $model | .evalCard.cardTitle as $evalName | if js_truthy($evalName) then "\(js_string($model)) · \(js_string($evalName))" else $model end`,
    ),
  });

  static isolated = class Isolated extends Component<typeof this> {
    get tierClass() {
      return `tier tier-${this.args.model.effectivenessTier ?? 'pending'}`;
    }
    get costText() {
      return money(this.args.model.cost);
    }
    get cacheText() {
      return percent(this.args.model.cachingRate);
    }
    get durationText() {
      return seconds(this.args.model.durationSeconds);
    }
    <template>
      <article class='result'>
        <header>
          <div>
            <h1><@fields.cardTitle /></h1>
            <p class='meta'>
              Session
              <code>{{@model.sessionId}}</code>
              {{#if @model.reasoningEffort}}
                · effort
                {{@model.reasoningEffort}}
              {{/if}}
              · verdict
              <strong>{{@model.verdict}}</strong>
            </p>
          </div>
          <div class={{this.tierClass}}>
            <span class='tier-name'>{{@model.effectivenessTier}}</span>
            {{#if @model.effectivenessScore}}
              <span class='tier-score'>{{@model.effectivenessScore}}</span>
            {{/if}}
          </div>
        </header>

        <dl class='numbers'>
          <div><dt>Quality</dt><dd>{{if
                @model.qualityScore
                @model.qualityScore
                '–'
              }}
              / 10</dd></div>
          <div><dt>Turns</dt><dd>{{@model.turnsCount}}</dd></div>
          <div><dt>Cost</dt><dd>{{this.costText}}</dd></div>
          <div><dt>Cache</dt><dd>{{this.cacheText}}</dd></div>
          <div><dt>Time</dt><dd>{{this.durationText}}</dd></div>
          <div><dt>Card rendered</dt><dd>{{if
                @model.cardRendered
                'yes'
                'no'
              }}</dd></div>
        </dl>

        {{#if @model.toolCalls}}
          <p class='meta'>Tool calls: {{@model.toolCalls}}</p>
        {{/if}}

        {{#if (gt @model.routing.length 0)}}
          <section>
            <h2>Routing:
              {{@model.routingMet}}
              of
              {{@model.routingChecked}}</h2>
            <table class='routing'>
              <thead>
                <tr>
                  <th scope='col'>Question</th>
                  <th scope='col'>Should read</th>
                  <th scope='col'>Read</th>
                  <th scope='col'>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {{#each @model.routing as |row|}}
                  <tr>
                    <td>{{row.prompt}}</td>
                    <td>
                      {{#each row.expected as |file|}}
                        <code>{{file}}</code>
                      {{else}}
                        nothing
                      {{/each}}
                    </td>
                    <td>
                      {{#each row.opened as |file|}}
                        <code>{{file}}</code>
                      {{else}}
                        nothing
                      {{/each}}
                    </td>
                    <td>{{row.outcome}}</td>
                  </tr>
                {{/each}}
              </tbody>
            </table>
          </section>
        {{/if}}

        {{#if (gt @model.notes.length 0)}}
          <section>
            <h2>Notes</h2>
            <ul>
              {{#each @model.notes as |note|}}
                <li>{{note}}</li>
              {{/each}}
            </ul>
          </section>
        {{/if}}

        <section>
          <h2>Analysis</h2>
          {{#if @model.analysis}}
            <@fields.analysis />
          {{else}}
            <p class='meta'>Not judged yet.</p>
          {{/if}}
        </section>

        {{#if @model.screenshot}}
          <section>
            <h2>Screenshot</h2>
            <@fields.screenshot @format='embedded' />
          </section>
        {{/if}}

        <section class='links'>
          <p class='meta'>Room
            <code>{{@model.matrixRoomId}}</code></p>
          <p class='meta'>Test workspace
            <code>{{@model.testRealmUrl}}</code></p>
          {{#if @model.evalCard}}
            <p class='meta'>Evaluation:
              <@fields.evalCard @format='atom' /></p>
          {{/if}}
          {{#if (gt @model.skillsUsed.length 0)}}
            <p class='meta'>Skills in the room:</p>
            <div class='skills'><@fields.skillsUsed @format='atom' /></div>
          {{/if}}
        </section>
      </article>

      <style scoped>
        .result {
          padding: var(--boxel-sp-lg);
          display: grid;
          gap: var(--boxel-sp);
        }
        header {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: var(--boxel-sp);
        }
        h1 {
          margin: 0;
          font: 700 var(--boxel-font-lg);
        }
        h2 {
          margin: 0 0 var(--boxel-sp-xs);
          font: 600 var(--boxel-font);
        }
        .meta {
          margin: 0;
          color: var(--muted-foreground);
          font: var(--boxel-font-sm);
        }
        .tier {
          display: grid;
          justify-items: center;
          min-width: 5rem;
          padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
          border-radius: var(--boxel-border-radius);
          background: var(--boxel-200);
          color: var(--boxel-dark);
        }
        .tier-name {
          font: 600 var(--boxel-font-sm);
          text-transform: uppercase;
          letter-spacing: 0.05em;
        }
        .tier-score {
          font: 700 var(--boxel-font-lg);
        }
        .tier-great {
          background: #d3f5e2;
        }
        .tier-good {
          background: #e6f5d3;
        }
        .tier-rough {
          background: #fff0c2;
        }
        .tier-failed {
          background: #ffd6d6;
        }
        .tier-unscored {
          background: transparent;
          border: 1px dashed var(--boxel-300);
          color: var(--muted-foreground);
          font-style: italic;
        }
        .numbers {
          margin: 0;
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(7rem, 1fr));
          gap: var(--boxel-sp-sm);
        }
        .numbers div {
          padding: var(--boxel-sp-sm);
          background: var(--boxel-100);
          border-radius: var(--boxel-border-radius);
        }
        dt {
          color: var(--muted-foreground);
          font: var(--boxel-font-xs);
          text-transform: uppercase;
          letter-spacing: 0.05em;
        }
        dd {
          margin: 0;
          font: 600 var(--boxel-font);
        }
        ul {
          margin: 0;
          padding-left: var(--boxel-sp-lg);
        }
        .skills {
          display: flex;
          flex-wrap: wrap;
          gap: var(--boxel-sp-xs);
        }
        .routing {
          width: 100%;
          table-layout: fixed;
          border-collapse: collapse;
          font-size: var(--boxel-font-size-sm);
        }
        .routing th,
        .routing td {
          padding: var(--boxel-sp-3xs) var(--boxel-sp-sm) var(--boxel-sp-3xs) 0;
          text-align: start;
          vertical-align: top;
        }
        .routing th {
          color: var(--muted-foreground);
          font-size: var(--boxel-ui-label-font-size);
          font-weight: var(--boxel-ui-label-font-weight);
          text-transform: uppercase;
          letter-spacing: var(--boxel-ui-label-letter-spacing);
        }
        .routing code {
          display: block;
          overflow-wrap: break-word;
        }
      </style>
    </template>
  };

  static embedded = class Embedded extends Component<typeof this> {
    get tierClass() {
      return `tier tier-${this.args.model.effectivenessTier ?? 'pending'}`;
    }
    get verdictClass() {
      return this.args.model.verdict === 'pass'
        ? 'verdict verdict-pass'
        : 'verdict verdict-off';
    }
    get hasScore() {
      return this.args.model.effectivenessScore != null;
    }
    get qualityText() {
      return this.args.model.qualityScore == null
        ? '–'
        : `${this.args.model.qualityScore}/10`;
    }
    get turnsText() {
      return this.args.model.turnsCount == null
        ? '–'
        : String(this.args.model.turnsCount);
    }
    get costText() {
      return money(this.args.model.cost);
    }
    get cacheText() {
      return percent(this.args.model.cachingRate);
    }
    get durationText() {
      return seconds(this.args.model.durationSeconds);
    }
    <template>
      <div class='row'>
        <div class={{this.tierClass}}>
          {{#if this.hasScore}}
            <span class='tier-score'>{{@model.effectivenessScore}}</span>
          {{/if}}
          <span class='tier-name'>{{@model.effectivenessTier}}</span>
        </div>

        <div class='who'>
          <span class='model'>{{@model.modelName}}</span>
          <span class={{this.verdictClass}}>
            {{@model.verdict}}
            {{#if @model.reasoningEffort}}
              <span class='effort'>· {{@model.reasoningEffort}} effort</span>
            {{/if}}
          </span>
        </div>

        <dl class='metrics'>
          <div><dd>{{this.qualityText}}</dd><dt>Quality</dt></div>
          <div><dd>{{this.turnsText}}</dd><dt>Turns</dt></div>
          <div><dd>{{this.costText}}</dd><dt>Cost</dt></div>
          <div><dd>{{this.cacheText}}</dd><dt>Cache</dt></div>
          <div><dd>{{this.durationText}}</dd><dt>Time</dt></div>
        </dl>
      </div>

      <style scoped>
        .row {
          --ink: #16151a;
          --ink-soft: #6b6976;
          --line: #e7e5ee;

          box-sizing: border-box;
          width: 100%;
          height: 100%;
          padding: 0.75rem 1rem;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 0.75rem 1rem;
          background: #fff;
          color: var(--ink);
          font-size: 0.875rem;
          line-height: 1.4;
        }

        .tier {
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          min-width: 3.75rem;
          padding: 0.25rem 0.5rem;
          border-radius: 0.5rem;
          background: #eeedf3;
          color: var(--ink-soft);
        }
        .tier-score {
          font-size: 1.125rem;
          font-weight: 700;
          font-variant-numeric: tabular-nums;
          line-height: 1.1;
        }
        .tier-name {
          font-size: 0.5625rem;
          font-weight: 700;
          letter-spacing: 0.1em;
          text-transform: uppercase;
        }
        .tier-great {
          background: #e2f7ea;
          color: #14663a;
        }
        .tier-good {
          background: #ecf6dd;
          color: #47661a;
        }
        .tier-rough {
          background: #fdf1d1;
          color: #7a5400;
        }
        .tier-failed {
          background: #fde4e2;
          color: #8d231f;
        }
        .tier-unscored {
          background: transparent;
          border: 1px dashed var(--line);
          color: var(--ink-soft);
          font-style: italic;
        }

        .who {
          flex: 1 1 11rem;
          min-width: 0;
          display: flex;
          flex-direction: column;
          gap: 0.0625rem;
        }
        .model {
          font-weight: 600;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .verdict {
          display: flex;
          align-items: center;
          gap: 0.375rem;
          font-size: 0.75rem;
        }
        .verdict::before {
          content: '';
          width: 0.4375rem;
          height: 0.4375rem;
          border-radius: 50%;
          background: currentcolor;
        }
        .verdict-pass {
          color: #1f7a4a;
        }
        .verdict-off {
          color: #b3312b;
        }
        .effort {
          color: var(--ink-soft);
        }

        .metrics {
          margin: 0;
          display: flex;
          flex-wrap: wrap;
          gap: 0.25rem 1.25rem;
        }
        .metrics > div {
          display: flex;
          flex-direction: column;
          min-width: 3.25rem;
          text-align: right;
        }
        .metrics dd {
          margin: 0;
          font-weight: 600;
          font-variant-numeric: tabular-nums;
        }
        .metrics dt {
          color: var(--ink-soft);
          font-size: 0.625rem;
          font-weight: 600;
          letter-spacing: 0.06em;
          text-transform: uppercase;
        }
      </style>
    </template>
  };
}

export class EvaluationReportCard extends CardDef {
  static displayName = 'Evaluation Report';
  static icon = ChartBar;

  @field evalCard = linksTo(() => EvaluationCard);
  @field sessionId = contains(StringField);
  @field startedAt = contains(DateTimeField);
  @field requestedModels = containsMany(StringField);

  @field results = linksToMany(() => EvaluationResultCard, {
    query: {
      filter: { eq: { sessionId: '$this.sessionId' } },
      sort: [
        { by: 'effectivenessScore', direction: 'desc' },
        { by: 'qualityScore', direction: 'desc' },
        { by: 'modelName', direction: 'asc' },
      ],
      realm: '$REALM',
    },
  });

  @field totalCost = contains(NumberField, {
    computeVia: bxl(
      jq`reduce (if .results == null then [] else .results end)[] as $result (0; . as $sum | js_add($sum; if $result.cost == null then 0 else $result.cost end))`,
    ),
  });

  @field cardTitle = contains(StringField, {
    computeVia: bxl(
      jq`(if .evalCard.cardTitle == null then "Evaluation" else .evalCard.cardTitle end) as $evalName | "\(js_string($evalName)) · \(js_string(if .sessionId == null then "session" else .sessionId end))"`,
    ),
  });

  static isolated = class Isolated extends Component<typeof this> {
    get results() {
      return this.args.model.results ?? [];
    }
    get evalName() {
      return this.args.model.evalCard?.cardTitle ?? 'Evaluation report';
    }
    get passText() {
      let passed = this.results.filter(
        (result) => result.verdict === 'pass',
      ).length;
      return `${passed}/${this.results.length}`;
    }
    get meanScore() {
      let scored = this.results.filter(
        (result) => result.effectivenessScore != null,
      );
      if (!scored.length) {
        return undefined;
      }
      return Math.round(
        scored.reduce(
          (sum, result) => sum + (result.effectivenessScore ?? 0),
          0,
        ) / scored.length,
      );
    }
    get meanScoreText() {
      return this.meanScore == null ? '–' : String(this.meanScore);
    }
    get leadClass() {
      return `stat stat-lead tier-${tierForScore(this.meanScore)}`;
    }
    get totalCostText() {
      return money(this.args.model.totalCost);
    }
    get totalTimeText() {
      let total = this.results.reduce(
        (sum, result) => sum + (result.durationSeconds ?? 0),
        0,
      );
      return total ? seconds(total) : '–';
    }
    <template>
      <article class='report'>
        <header class='head'>
          <div class='head-text'>
            <h1>{{this.evalName}}</h1>
            <p class='session'>
              {{#if @model.startedAt}}<@fields.startedAt @format='atom' />
                <span class='dot'>·</span>
              {{/if}}
              <code>{{@model.sessionId}}</code>
            </p>
          </div>
          {{#if @model.evalCard}}
            <div class='head-link'>
              <span class='label'>Evaluation</span>
              <@fields.evalCard @format='atom' />
            </div>
          {{/if}}
        </header>

        <dl class='stats'>
          <div class={{this.leadClass}}>
            <dd>{{this.meanScoreText}}</dd>
            <dt>Mean score</dt>
          </div>
          <div class='stat'>
            <dd>{{this.results.length}}</dd>
            <dt>Models</dt>
          </div>
          <div class='stat'>
            <dd>{{this.passText}}</dd>
            <dt>Passed</dt>
          </div>
          <div class='stat'>
            <dd>{{this.totalCostText}}</dd>
            <dt>Total cost</dt>
          </div>
          <div class='stat'>
            <dd>{{this.totalTimeText}}</dd>
            <dt>Total time</dt>
          </div>
        </dl>

        {{#if (gt @model.results.length 0)}}
          <section class='results'>
            <h2>Results</h2>
            <div class='result-list'><@fields.results
                @format='embedded'
              /></div>
          </section>
        {{else}}
          <p class='empty'>
            No results for this session yet. The runner writes one result card
            per model as each run ends.
          </p>
        {{/if}}

        {{#if (gt @model.requestedModels.length 0)}}
          <footer class='requested'>
            <span class='label'>Requested</span>
            <ul class='chips'>
              {{#each @model.requestedModels as |name|}}
                <li>{{name}}</li>
              {{/each}}
            </ul>
          </footer>
        {{/if}}
      </article>

      <style scoped>
        .report {
          --ink: #16151a;
          --ink-soft: #6b6976;
          --ink-faint: #9b98a4;
          --line: #e7e5ee;
          --sunken: #f7f6fa;
          --radius: 0.75rem;
          --radius-sm: 0.375rem;

          box-sizing: border-box;
          min-height: 100%;
          padding: 2rem;
          display: flex;
          flex-direction: column;
          gap: 1.5rem;
          background: #fff;
          color: var(--ink);
          font-size: 0.875rem;
          line-height: 1.5;
        }

        .head {
          display: flex;
          flex-wrap: wrap;
          align-items: flex-start;
          justify-content: space-between;
          gap: 1rem;
        }
        h1 {
          margin: 0;
          font-size: 1.625rem;
          font-weight: 700;
          letter-spacing: -0.02em;
          line-height: 1.2;
        }
        .session {
          margin: 0.375rem 0 0;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 0.375rem;
          color: var(--ink-soft);
        }
        .session code {
          padding: 0.0625rem 0.375rem;
          border-radius: var(--radius-sm);
          background: var(--sunken);
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: 0.8125rem;
        }
        .dot {
          color: var(--ink-faint);
        }
        .head-link {
          display: flex;
          align-items: center;
          gap: 0.5rem;
        }
        .label {
          color: var(--ink-faint);
          font-size: 0.6875rem;
          font-weight: 600;
          letter-spacing: 0.08em;
          text-transform: uppercase;
        }

        .stats {
          margin: 0;
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr));
          gap: 0.75rem;
        }
        .stat {
          display: flex;
          flex-direction: column;
          gap: 0.125rem;
          padding: 0.875rem 1rem;
          border: 1px solid var(--line);
          border-radius: var(--radius);
          background: var(--sunken);
        }
        .stat dd {
          margin: 0;
          font-size: 1.375rem;
          font-weight: 700;
          font-variant-numeric: tabular-nums;
          letter-spacing: -0.01em;
        }
        .stat dt {
          color: var(--ink-soft);
          font-size: 0.6875rem;
          font-weight: 600;
          letter-spacing: 0.08em;
          text-transform: uppercase;
        }
        .stat-lead {
          border-color: transparent;
        }
        .stat-lead dd {
          font-size: 1.75rem;
        }
        .stat-lead dt {
          color: inherit;
          opacity: 0.75;
        }
        .tier-great {
          background: #e2f7ea;
          color: #14663a;
        }
        .tier-good {
          background: #ecf6dd;
          color: #47661a;
        }
        .tier-rough {
          background: #fdf1d1;
          color: #7a5400;
        }
        .tier-failed {
          background: #fde4e2;
          color: #8d231f;
        }
        .tier-pending {
          background: var(--sunken);
          color: var(--ink-soft);
        }

        .results {
          display: flex;
          flex-direction: column;
          gap: 0.625rem;
        }
        h2 {
          margin: 0;
          color: var(--ink-soft);
          font-size: 0.6875rem;
          font-weight: 600;
          letter-spacing: 0.08em;
          text-transform: uppercase;
        }
        .result-list {
          display: flex;
          flex-direction: column;
          gap: 0.5rem;
        }

        .empty {
          margin: 0;
          padding: 1.5rem;
          border: 1px dashed var(--line);
          border-radius: var(--radius);
          color: var(--ink-soft);
          text-align: center;
        }

        .requested {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 0.5rem;
          padding-top: 1rem;
          border-top: 1px solid var(--line);
        }
        .chips {
          margin: 0;
          padding: 0;
          display: flex;
          flex-wrap: wrap;
          gap: 0.375rem;
          list-style: none;
        }
        .chips li {
          padding: 0.125rem 0.5rem;
          border: 1px solid var(--line);
          border-radius: 1rem;
          color: var(--ink-soft);
          font-size: 0.75rem;
        }
      </style>
    </template>
  };

  // Shown inside the evaluation's session list, where this card's own
  // query-backed `results` do not resolve; it names what the report holds
  // and leaves the numbers to the isolated view.
  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <div class='report-embedded'>
        <strong>{{@model.sessionId}}</strong>
        <span class='meta'>
          {{#if @model.startedAt}}<@fields.startedAt @format='atom' />
            ·
          {{/if}}
          {{@model.requestedModels.length}}
          model(s) requested
        </span>
      </div>
      <style scoped>
        .report-embedded {
          display: flex;
          align-items: center;
          gap: var(--boxel-sp-sm);
          padding: var(--boxel-sp-sm);
        }
        .meta {
          color: var(--muted-foreground);
          font: var(--boxel-font-sm);
        }
      </style>
    </template>
  };
}

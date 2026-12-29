import type { CardContext } from './card-api';
import { RealmConfigSection } from './components/realm-config-section';
import { now } from './helpers/clock';
import { isLiveRender } from './render-context';
import { rri } from '@cardstack/runtime-common';
import type {
  CodemodCause,
  CodemodConversion,
  CodemodReport,
} from '@cardstack/runtime-common/codemod-notices';
import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { CodeBlock } from '@cardstack/pretui/components/code-block';
import { Collapsible } from '@cardstack/pretui/components/collapsible';
import { FormatDate } from '@cardstack/pretui/components/format-date';
import { Item } from '@cardstack/pretui/components/item';
import { List } from '@cardstack/pretui/components/list';
import { Code, Link, Paragraph } from '@cardstack/pretui/components/typography';
import { not } from '@cardstack/pretui/helpers';
import FunctionSquareIcon from '@cardstack/boxel-icons/function-square';
import ReadCodemodReportTool from '@cardstack/boxel-host/tools/read-codemod-report';
import SwitchSubmodeTool from '@cardstack/boxel-host/tools/switch-submode';
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { guidFor } from '@ember/object/internals';
import GlimmerComponent from '@glimmer/component';
import { cached, tracked } from '@glimmer/tracking';
import { restartableTask, task } from 'ember-concurrency';
import { modifier } from 'ember-modifier';

// The realm config's Computed fields section: what Boxel's codemod will do, or
// did, to the realm's JavaScript computed fields, for the realm's
// administrators. The realm server answers nobody else, and answers them only
// once an operator has released the report.

// How many rows a list shows before its reader asks for the rest.
const FIRST_ROWS = 10;

// How often an open section reads the report again. Nothing announces a new
// one: the conversion's commit sends no realm event.
const REREAD_MS = 60_000;

const HIDDEN_MODULE = 'a file in a workspace you can’t read';

// The id of the note about files Boxel can’t read, which has no reason code.
const UNREAD = 'unread';

// One row of a list: a place in the code, with the file to open for it.
interface Place {
  // The same for two rows about one place.
  id: string;
  title: string;
  detail: string;
  // Null when the file can't be opened.
  file: { url: string; name: string } | null;
}

// The places one message is about.
interface Note {
  id: string;
  message: string;
  link: string | null;
  places: Place[];
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

class Notes {
  #byId = new Map<string, Note>();

  add(id: string, message: string, link: string | null, place: Place) {
    let note = this.#byId.get(id);
    if (!note) {
      this.#byId.set(id, (note = { id, message, link, places: [] }));
    }
    note.places.push(place);
  }

  get all(): Note[] {
    return [...this.#byId.values()];
  }
}

// A report arranged for its reader.
class ReportView {
  readonly report: CodemodReport;
  readonly realm: string;

  constructor(report: CodemodReport, realm: string) {
    this.report = report;
    this.realm = realm;
  }

  private name(module: string): string {
    return module.startsWith(this.realm)
      ? module.slice(this.realm.length)
      : module;
  }

  private file(module: string) {
    return { url: module, name: this.name(module) };
  }

  private causeName(cause: CodemodCause): string {
    return cause.module ? this.name(cause.module) : HIDDEN_MODULE;
  }

  // A cause in another file is where the change goes, so that is the file to
  // open.
  private place(
    title: string,
    module: string,
    cause: CodemodCause | null,
  ): Place {
    return {
      id: `${module}#${title}`,
      title,
      detail: cause
        ? `${this.name(module)}, because of ${this.causeName(cause)}`
        : this.name(module),
      file: this.file(cause?.module ?? module),
    };
  }

  @cached
  private get leftovers() {
    let toChange = new Notes();
    let waiting = new Notes();
    // Each place the conversion leaves a comment on, once: a file that holds
    // the cause of several rows is one place.
    let commented = new Set<string>();
    let places = [
      ...this.report.definitions.flatMap(({ module, definition, left }) =>
        left.map((leftover) => ({
          module,
          leftover,
          title: leftover.field
            ? `${definition}.${leftover.field}`
            : definition,
          isWholeFile: false,
        })),
      ),
      ...this.report.outsideDefinitions.map(({ module, ...leftover }) => ({
        module,
        leftover,
        title: this.name(module),
        isWholeFile: true,
      })),
    ];
    for (let { module, leftover, title, isWholeFile } of places) {
      if (leftover.needsPerson) {
        commented.add(
          leftover.because?.module ??
            (isWholeFile ? module : `${module}#${title}`),
        );
      }
      (leftover.needsPerson ? toChange : waiting).add(
        leftover.code,
        leftover.message,
        leftover.link,
        this.place(title, module, leftover.because),
      );
    }
    for (let unread of this.report.unread) {
      let name = this.name(unread.module);
      toChange.add(
        UNREAD,
        'Boxel can’t read the files below, so Boxel rewrites nothing in the files.',
        null,
        {
          id: unread.module,
          title: name,
          detail:
            unread.why === 'parse-error'
              ? `Syntax error on line ${unread.line}`
              : unread.why === 'too-deep'
                ? 'The code is nested too deeply to read'
                : 'File not found',
          file:
            unread.why === 'missing' || unread.why === 'unmapped'
              ? null
              : this.file(unread.module),
        },
      );
    }
    return {
      toChange: toChange.all,
      waiting: waiting.all,
      commentCount: commented.size,
    };
  }

  get toChange(): Note[] {
    return this.leftovers.toChange;
  }

  get waiting(): Note[] {
    return this.leftovers.waiting;
  }

  get toChangeCount(): number {
    return this.commentCount + this.report.unread.length;
  }

  get waitingCount(): number {
    return distinctPlacesIn(this.waiting);
  }

  @cached
  get stops(): Place[] {
    return this.report.stopsWorking.map(({ module, definition, because }) => ({
      id: `${module}#${definition}`,
      title: definition,
      detail: `Change ${because.map((cause) => this.causeName(cause)).join(', ')}`,
      file: this.file(because.find((cause) => cause.module)?.module ?? module),
    }));
  }

  // Of the fields Boxel will rewrite.
  @cached
  get differences(): Note[] {
    return this.differencesOf(this.toRewrite);
  }

  // Of the fields Boxel rewrote. The report doesn't see a later edit to a
  // formula, so nothing the owner does clears these, and the verdict names
  // them without counting them as work.
  @cached
  get rewrittenDifferences(): Note[] {
    return this.differencesOf(this.rewritten);
  }

  private differencesOf(fields: CodemodConversion['fields']): Note[] {
    let notes = new Notes();
    for (let { module, definition, field, differsWhenEmpty } of fields) {
      for (let { kind, message, because } of differsWhenEmpty) {
        notes.add(
          kind,
          message,
          null,
          this.place(`${definition}.${field}`, module, because),
        );
      }
    }
    return notes.all;
  }

  get differencesCount(): number {
    return distinctPlacesIn(this.differences);
  }

  @cached
  private get toRewrite() {
    return this.report.definitions.flatMap(({ module, definition, converts }) =>
      converts.map((field) => ({ module, definition, ...field })),
    );
  }

  get toRewriteCount(): number {
    return this.toRewrite.length;
  }

  @cached
  get toRewritePlaces(): Place[] {
    return this.toRewrite.map(({ module, definition, field, inlined }) => {
      let copies = inlined.map(
        (constant) => `${constant.name} from ${this.name(constant.module)}`,
      );
      return {
        id: `${module}#${definition}.${field}`,
        title: `${definition}.${field}`,
        detail: copies.length
          ? `${this.name(module)}. The formula holds a copy of ${copies.join(', ')}. After you change the original, change the formula too.`
          : this.name(module),
        file: this.file(module),
      };
    });
  }

  private get rewritten() {
    return this.report.conversion?.fields ?? [];
  }

  @cached
  get rewrittenPlaces(): Place[] {
    return this.rewritten.map(({ module, definition, field }) =>
      this.place(`${definition}.${field}`, module, null),
    );
  }

  get isConverted(): boolean {
    return this.report.conversion !== null;
  }

  // Whether somebody put back every file the conversion changed.
  get isUndone(): boolean {
    return (
      this.report.conversion?.files.length === 0 &&
      this.report.reverted.length > 0
    );
  }

  get isInPlace(): boolean {
    return this.isConverted && !this.isUndone;
  }

  // How many places the conversion leaves a comment on.
  private get commentCount(): number {
    return this.leftovers.commentCount;
  }

  // Whether the conversion has anything to do before code elsewhere changes.
  get hasSomethingToWrite(): boolean {
    return this.toRewriteCount + this.commentCount > 0;
  }

  // Whether the soonest day of the conversion is still to come.
  get isDatePending(): boolean {
    let { convertsAfter } = this.report;
    return convertsAfter !== null && Date.parse(convertsAfter) > now();
  }

  // What the conversion does, after "Boxel will".
  get rewriteLabel(): string {
    return this.toRewriteCount
      ? `rewrite ${count(this.toRewriteCount, 'field')} in this workspace`
      : 'add a comment to each place in this workspace that needs a change';
  }

  // What the conversion did, after "Boxel has".
  get rewrittenLabel(): string {
    let { files, fields } = this.report.conversion!;
    return fields.length
      ? `rewritten ${count(fields.length, 'field')} in this workspace`
      : `added comments to ${count(files.length, 'file')} in this workspace`;
  }

  get toRewriteHeading(): string {
    let fields = count(this.toRewriteCount, 'field');
    return this.isConverted
      ? `${fields} Boxel can still rewrite`
      : `${fields} Boxel will rewrite`;
  }

  get rewrittenHeading(): string {
    return `${count(this.rewrittenPlaces.length, 'field')} Boxel rewrote`;
  }

  get waitingHeading(): string {
    return `${count(this.waitingCount, 'place')} waiting on code elsewhere`;
  }

  // What the reader has to do, the most pressing thing first.
  get verdict(): { tone: 'warning' | 'info' | 'success'; title: string } {
    if (this.toChangeCount) {
      return {
        tone: 'warning',
        title: `${count(this.toChangeCount, 'place')} in the code ${this.toChangeCount === 1 ? 'needs' : 'need'} a change from you`,
      };
    }
    if (this.stops.length) {
      return {
        tone: 'warning',
        title: `Boxel will stop indexing cards of ${count(this.stops.length, 'type')}`,
      };
    }
    if (this.differencesCount) {
      return {
        tone: 'warning',
        title: `${count(this.differencesCount, 'field')} ${this.differencesCount === 1 ? 'changes' : 'change'} for empty values`,
      };
    }
    let changed = distinctPlacesIn(this.rewrittenDifferences);
    if (changed) {
      return {
        tone: 'info',
        title: `Nothing left for you to do. ${count(changed, 'rewritten field')} can give a different value when a card leaves a value empty.`,
      };
    }
    return {
      tone: 'success',
      title: this.isConverted
        ? 'Nothing left for you to do'
        : 'Nothing for you to do',
    };
  }

  get reverted(): Place[] {
    return this.report.reverted.map((path) => ({
      id: path,
      title: path,
      detail: '',
      file: this.file(`${this.realm}${path}`),
    }));
  }

  get revertedHeading(): string {
    return `${count(this.report.reverted.length, 'file')} Boxel leaves alone`;
  }

  get undoCommand(): string | undefined {
    let revision = this.report.conversion?.revertTo;
    return revision
      ? `boxel realm revert ${revision} --realm ${this.realm}`
      : undefined;
  }
}

function distinctPlacesIn(notes: Note[]): number {
  return new Set(notes.flatMap(({ places }) => places.map(({ id }) => id)))
    .size;
}

// A code span in the codemod's messages, which are Markdown: a run of
// backticks, up to the next run of the same length. One that follows a letter
// is a tagged template that the message names.
const CODE_SPAN = new RegExp('(^|[\\s("])(`+)([^]*?[^`])\\2(?!`)', 'g');

function messageParts(message: string): { text: string; isCode: boolean }[] {
  let parts: { text: string; isCode: boolean }[] = [];
  let end = 0;
  for (let match of message.matchAll(CODE_SPAN)) {
    let [whole, before, , code] = match;
    parts.push(
      { text: message.slice(end, match.index) + before, isCode: false },
      { text: code.trim(), isCode: true },
    );
    end = match.index + whole.length;
  }
  return [...parts, { text: message.slice(end), isCode: false }];
}

const Message: TemplateOnlyComponent<{ Args: { text: string } }> = <template>
  {{~#each (messageParts @text) as |part|~}}
    {{~#if part.isCode~}}
      <Code>{{part.text}}</Code>
    {{~else~}}
      {{part.text}}
    {{~/if~}}
  {{~/each~}}
</template>;

interface PlacesSignature {
  Args: {
    places: Place[];
    label: string;
    onOpen: (url: string) => void;
  };
}

class Places extends GlimmerComponent<PlacesSignature> {
  @tracked private isWhole = false;

  private listId = `${guidFor(this)}-places`;

  private get shown(): Place[] {
    return this.isWhole
      ? this.args.places
      : this.args.places.slice(0, FIRST_ROWS);
  }

  private get isLong(): boolean {
    return this.args.places.length > FIRST_ROWS;
  }

  private toggle = () => {
    this.isWhole = !this.isWhole;
  };

  private rowLabel = (place: Place) => place.title;

  <template>
    <div class='places'>
      <List
        id={{this.listId}}
        @items={{this.shown}}
        @label={{@label}}
        @rowLabel={{this.rowLabel}}
      >
        <:item as |place|>
          <Item
            @title={{place.title}}
            @description={{place.detail}}
            @wrap={{true}}
            data-test-codemod-place={{place.title}}
          >
            <:actions>
              {{#if place.file}}
                <Button
                  @size='s'
                  @tone='neutral'
                  @appearance='outlined'
                  aria-label='Open {{place.file.name}} for {{place.title}}'
                  {{on 'click' (fn @onOpen place.file.url)}}
                  data-test-codemod-open={{place.file.name}}
                >
                  Open file
                </Button>
              {{/if}}
            </:actions>
          </Item>
        </:item>
      </List>
      {{! One button for both, so focus stays on it as the list grows and
          shrinks. }}
      {{#if this.isLong}}
        <Button
          class='more'
          @size='s'
          @tone='neutral'
          @appearance='plain'
          aria-controls={{this.listId}}
          aria-expanded={{if this.isWhole 'true' 'false'}}
          {{on 'click' this.toggle}}
          data-test-codemod-show-all
        >
          {{#if this.isWhole}}
            Show fewer
          {{else}}
            Show all
            {{@places.length}}
          {{/if}}
        </Button>
      {{/if}}
    </div>
    <style scoped>
      .places {
        display: grid;
        gap: var(--boxel-sp-4xs);
      }
      .more {
        justify-self: start;
      }
    </style>
  </template>
}

interface NoteListSignature {
  Args: {
    notes: Note[];
    // What the places of every note are, to name each note's list by.
    label: string;
    onOpen: (url: string) => void;
  };
  Element: HTMLDivElement;
}

const NoteList: TemplateOnlyComponent<NoteListSignature> = <template>
  <div class='notes' ...attributes>
    {{#each @notes key='id' as |note|}}
      <div class='note' data-test-codemod-note={{note.id}}>
        <Paragraph @size='md'>
          <Message @text={{note.message}} />
          {{#if note.link}}
            <Link
              @href={{note.link}}
              @external={{true}}
              data-test-codemod-reference
            >Read about {{note.id}}</Link>
          {{/if}}
        </Paragraph>
        <Places
          @places={{note.places}}
          @label='{{@label}}: {{note.id}}'
          @onOpen={{@onOpen}}
        />
      </div>
    {{/each}}
  </div>
  <style scoped>
    .notes {
      display: grid;
      gap: var(--boxel-sp);
    }
    .note {
      display: grid;
      gap: var(--boxel-sp-4xs);
      --pretui-link-ink: var(--primary-ink);
    }
  </style>
</template>;

interface DisclosureSignature {
  Args: { label: string };
  Blocks: { default: [] };
  Element: HTMLDivElement;
}

// A collapsed list under a label that wraps in a narrow stack.
const Disclosure: TemplateOnlyComponent<DisclosureSignature> = <template>
  <Collapsible class='disclosure' ...attributes>
    <:trigger><span class='label'>{{@label}}</span></:trigger>
    <:default>{{yield}}</:default>
  </Collapsible>
  <style scoped>
    .disclosure {
      --pretui-collapsible-caret-align: baseline;
    }
    .label {
      white-space: normal;
    }
  </style>
</template>;

interface RealmComputedFieldsSignature {
  Args: {
    // The realm's URL.
    realm: string | undefined;
    context: CardContext | undefined;
    // The section as one of the config card's field rows, or as one of its
    // sections.
    format: 'edit' | 'isolated';
  };
}

export default class RealmComputedFields extends GlimmerComponent<RealmComputedFieldsSignature> {
  @tracked private view: ReportView | undefined;
  @tracked private loadFailed = false;
  @tracked private openFailed = false;

  private stopFollowing: (() => void) | undefined;

  private follow = modifier((element, [realm]: [string | undefined]) => {
    if (!realm || !isLiveRender(element)) {
      return;
    }
    let reload = () => {
      if (document.visibilityState === 'visible') {
        this.load.perform(realm);
      }
    };
    let interval = window.setInterval(reload, REREAD_MS);
    document.addEventListener('visibilitychange', reload);
    this.stopFollowing = () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', reload);
    };
    this.load.perform(realm);
    return this.stopFollowing;
  });

  private load = restartableTask(async (realm: string) => {
    let toolContext = this.args.context?.toolContext;
    if (!toolContext) {
      return;
    }
    try {
      let { json } = await new ReadCodemodReportTool(toolContext).execute({
        json: { realm },
      });
      let { status, report } = json as {
        status: number;
        report: CodemodReport | null;
      };
      if (report) {
        // The same report again keeps its rows, and the focus in them.
        if (
          JSON.stringify(report) !== JSON.stringify(this.view?.report) ||
          realm !== this.view?.realm
        ) {
          this.view = new ReportView(report, realm);
        }
        this.loadFailed = false;
      } else if (status === 401 || status === 403 || status === 404) {
        this.view = undefined;
        this.loadFailed = false;
        // The viewer doesn't administer the realm. After a 404 the reading goes
        // on, since an administrator gets one until the report is released.
        if (status === 403) {
          this.stopFollowing?.();
        }
      } else {
        this.loadFailed = true;
      }
    } catch {
      this.loadFailed = true;
    }
  });

  private retryLoad = () => {
    if (this.args.realm) {
      this.load.perform(this.args.realm);
    }
  };

  private openFile = (url: string) => {
    this.open.perform(url);
  };

  private open = task(async (url: string) => {
    let toolContext = this.args.context?.toolContext;
    if (!toolContext) {
      return;
    }
    this.openFailed = false;
    try {
      await new SwitchSubmodeTool(toolContext).execute({
        submode: 'code',
        codePath: rri(url),
      });
    } catch {
      this.openFailed = true;
    }
  });

  <template>
    <section
      class='realm-computed-fields'
      {{this.follow @realm}}
      data-test-realm-computed-fields
    >
      {{! Until the realm server answers with a report, the viewer may be
          someone who has none to see, so a failed first read shows nothing. }}
      {{#if this.view}}
        <RealmConfigSection
          @format={{@format}}
          @title='Computed fields'
          @icon={{FunctionSquareIcon}}
          data-test-field='computed-fields'
        >
          {{#let this.view as |summary|}}
            {{#if this.loadFailed}}
              <Alert
                @tone='danger'
                @title='Boxel couldn’t read the latest report'
                data-test-codemod-error
              >
                <:default>Check your connection, then try again.</:default>
                <:action>
                  <Button
                    @size='s'
                    @busy={{this.load.isRunning}}
                    {{on 'click' this.retryLoad}}
                    data-test-codemod-retry
                  >
                    Try again
                  </Button>
                </:action>
              </Alert>
            {{/if}}
            {{#if this.openFailed}}
              <Alert
                @tone='danger'
                @title='Boxel couldn’t open the file'
                data-test-codemod-open-error
              >
                Open the file from code mode instead.
              </Alert>
            {{/if}}

            {{! A date renders with a space after it, so none comes before a
                comma or a full stop. }}
            <Paragraph @size='md' data-test-codemod-summary>
              Boxel is rewriting computed fields written in JavaScript as
              formulas to index cards faster.
              {{#if summary.isUndone}}
                A realm administrator undid the rewrite of this workspace.
              {{else if summary.report.conversion}}
                {{#if summary.report.conversion.at}}
                  As of
                  <FormatDate
                    @date={{summary.report.conversion.at}}
                    @dateStyle='long'
                  />
                {{/if}}
                Boxel has
                {{summary.rewrittenLabel}}.
              {{else if (not summary.hasSomethingToWrite)}}
                {{#if summary.waitingCount}}
                  Boxel can’t rewrite any fields in this workspace until code
                  elsewhere changes.
                {{/if}}
              {{else if summary.isDatePending}}
                On or after
                <FormatDate
                  @date={{summary.report.convertsAfter}}
                  @dateStyle='long'
                />
                Boxel will
                {{summary.rewriteLabel}}.
              {{else if summary.report.convertsAfter}}
                Boxel will soon
                {{summary.rewriteLabel}}.
              {{else}}
                Boxel hasn’t set a date for this workspace. Once Boxel sets a
                date, the date shows here.
              {{/if}}
            </Paragraph>

            <Alert
              @tone={{summary.verdict.tone}}
              @title={{summary.verdict.title}}
              data-test-codemod-verdict={{summary.verdict.tone}}
            />

            {{#if summary.toChange.length}}
              <div class='part' data-test-codemod-to-change>
                <h3 class='part-title'>What you need to change</h3>
                <Paragraph @size='md' @tone='muted'>
                  Boxel can’t rewrite the code below. Change the code as each
                  note says, or paste the note into a chat with the AI
                  assistant.
                  {{#if summary.isInPlace}}
                    A comment starting with
                    <Code>@boxel-codemod</Code>
                    marks the code to change, in the file each row opens.
                  {{/if}}
                </Paragraph>
                <NoteList
                  @notes={{summary.toChange}}
                  @label='Places to change'
                  @onOpen={{this.openFile}}
                />
              </div>
            {{/if}}

            {{#if summary.stops.length}}
              <div class='part' data-test-codemod-stops>
                <h3 class='part-title'>Cards Boxel will stop indexing</h3>
                <Paragraph @size='md' @tone='muted'>
                  Once Boxel finishes the rewrite in every workspace, search
                  shows no new changes to cards of the types below until you
                  change the files named here.
                </Paragraph>
                <Places
                  @places={{summary.stops}}
                  @label='Cards Boxel will stop indexing'
                  @onOpen={{this.openFile}}
                />
              </div>
            {{/if}}

            {{#if summary.differences.length}}
              <div class='part' data-test-codemod-differences>
                <h3 class='part-title'>Fields that change for empty values</h3>
                <Paragraph @size='md' @tone='muted'>
                  Boxel rewrites the fields below as written now. For a card
                  that leaves a value empty, the formula gives a different value
                  than the JavaScript, and a template, a search or another field
                  that uses the value can stop working. To keep today’s value,
                  change the JavaScript as each note says before the rewrite.
                </Paragraph>
                <NoteList
                  @notes={{summary.differences}}
                  @label='Fields that change for empty values'
                  @onOpen={{this.openFile}}
                />
              </div>
            {{/if}}

            {{#if summary.rewrittenPlaces.length}}
              <Disclosure
                @label={{summary.rewrittenHeading}}
                data-test-codemod-rewritten
              >
                <Places
                  @places={{summary.rewrittenPlaces}}
                  @label={{summary.rewrittenHeading}}
                  @onOpen={{this.openFile}}
                />
              </Disclosure>
            {{/if}}
            {{#if summary.rewrittenDifferences.length}}
              <div class='part' data-test-codemod-rewritten-differences>
                <h3 class='part-title'>Formulas that differ from the JavaScript</h3>
                <Paragraph @size='md' @tone='muted'>
                  Each formula below differed from the JavaScript when Boxel
                  wrote the formula, and only for a card that leaves a value
                  empty. If the difference matters, edit the formula.
                </Paragraph>
                <NoteList
                  @notes={{summary.rewrittenDifferences}}
                  @label='Formulas that differ from the JavaScript'
                  @onOpen={{this.openFile}}
                />
              </div>
            {{/if}}
            {{#if summary.toRewriteCount}}
              <Disclosure
                @label={{summary.toRewriteHeading}}
                data-test-codemod-to-rewrite
              >
                <Places
                  @places={{summary.toRewritePlaces}}
                  @label={{summary.toRewriteHeading}}
                  @onOpen={{this.openFile}}
                />
              </Disclosure>
            {{/if}}
            {{#if summary.waitingCount}}
              <Disclosure
                @label={{summary.waitingHeading}}
                data-test-codemod-waiting
              >
                <div class='part'>
                  <Paragraph @size='md' @tone='muted'>
                    The cause is code in another workspace, or Boxel itself. You
                    can write each field as a formula yourself.
                  </Paragraph>
                  <NoteList
                    @notes={{summary.waiting}}
                    @label='Places waiting on code elsewhere'
                    @onOpen={{this.openFile}}
                  />
                </div>
              </Disclosure>
            {{/if}}
            {{#if summary.reverted.length}}
              <Disclosure
                @label={{summary.revertedHeading}}
                data-test-codemod-reverted
              >
                <div class='part'>
                  <Paragraph @size='md' @tone='muted'>
                    A realm administrator put the files below back after the
                    rewrite, so Boxel rewrites nothing more in the files.
                  </Paragraph>
                  <Places
                    @places={{summary.reverted}}
                    @label={{summary.revertedHeading}}
                    @onOpen={{this.openFile}}
                  />
                </div>
              </Disclosure>
            {{/if}}

            {{#if summary.isInPlace}}
              <div class='part' data-test-codemod-undo>
                <h3 class='part-title'>Undo the rewrite</h3>
                {{#if summary.undoCommand}}
                  <Paragraph @size='md' @tone='muted'>
                    Run the command below with the Boxel CLI to put the whole
                    workspace back to the last revision before the first rewrite
                    still in place. The command also undoes every later edit.
                  </Paragraph>
                  <CodeBlock
                    @code={{summary.undoCommand}}
                    @language='bash'
                    @label='Command that undoes the rewrite'
                    @wrap={{true}}
                    @density='compact'
                    data-test-codemod-undo-command
                  />
                {{else}}
                  <Paragraph @size='md' @tone='muted'>
                    The history of this workspace has no revision to go back to
                    yet.
                  </Paragraph>
                {{/if}}
              </div>
            {{/if}}

            <Paragraph @size='sm' @tone='muted' data-test-codemod-read-at>
              Boxel checked the code on
              <FormatDate
                @date={{summary.report.reportedAt}}
                @dateStyle='medium'
                @timeStyle='short'
              />
              and will list later edits after the next check.
            </Paragraph>
          {{/let}}
        </RealmConfigSection>
      {{/if}}
    </section>
    <style scoped>
      .realm-computed-fields {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--boxel-sp-xs);
      }
      .realm-computed-fields:not(:has(*)) {
        display: none;
      }
      .part {
        display: grid;
        gap: var(--boxel-sp-xs);
        margin-block-start: var(--boxel-sp-xs);
      }
      .part-title {
        font-weight: 600;
        font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

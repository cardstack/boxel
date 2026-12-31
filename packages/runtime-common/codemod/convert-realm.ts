import { sortBy } from 'lodash-es';

import { computeContentHash } from '../content-hash.ts';
import {
  definitionMarkers,
  definitionProblems,
  type FormulaProblem,
} from '../definition-resolver/definition-markers.ts';
import { MemberReads } from '../definition-resolver/member-read.ts';
import {
  cardDefRef,
  ClassGraph,
  inBaseRealm,
  realmModule,
  type ClassNode,
} from '../definition-resolver/class-graph.ts';
import {
  importedTargets,
  type ImportedTargets,
} from '../definition-resolver/imported-targets.ts';
import { classesWith, contains } from '../definition-resolver/reasons.ts';
import { DefinitionInspector } from '../definition-resolver/resolve.ts';
import { parseModuleIR } from '../module-ir/parse.ts';
import type { ClassIR, ModuleIR, Span } from '../module-ir/types.ts';
import { isPastLimit } from '../syntax-nesting.ts';
import { HelperTranslator, type ModuleSource } from '../translator/helpers.ts';
import {
  CODEMOD_MARKER,
  commentModule,
  type ModuleReason,
} from './comment-module.ts';
import {
  convertModules,
  type ConvertedField,
  type ModuleConversion,
} from './convert-module.ts';
import { emptiedField } from './emptied-field.ts';
import type { ReasonCode } from './reason-messages.ts';
import {
  byKey,
  isCommented,
  type DefinitionReport,
  type FieldReport,
  type RealmReport,
  type ReportedCode,
  type ReportedReason,
  type Unread,
} from './realm-report.ts';

export interface RealmModule {
  // The module's canonical URL, with its extension, which is the same however
  // the module is asked for.
  moduleURL: string;
  // The realm that serves it.
  realm: string;
  // Its authored text.
  source: string;
}

export interface RealmToConvert {
  realm: string;
  // The canonical URL of each of the realm's modules to convert, with its
  // extension. A module of the realm that isn't here is read when one of these
  // imports it, and never changed.
  modules: string[];
  // The module an absolute identifier names, in this realm or another. The
  // identifier may lack its extension. `missing` is for one its realm doesn't
  // have, or that this reader can't get, `unmapped` for one whose realm this
  // reader wasn't told where to find, and `non-realm` for a URL no realm
  // serves. It is asked for many modules at once.
  lookupModule(
    identifier: string,
  ): Promise<RealmModule | 'missing' | 'unmapped' | 'non-realm'>;
  // Whether helpers may be added to another realm's modules. By default they
  // may not, and a field that needs one is left.
  canWriteRealm?: (realm: string) => boolean;
}

export interface ConvertedFile {
  moduleURL: string;
  // Files of another realm hold helpers this realm's files import, so they
  // have to be written first.
  realm: string;
  source: string;
  // The other files, of any realm, that its fields were converted from, as far
  // as its imports lead: one can hold a constant whose value a formula now has.
  // `contentHash` is the hash of the text each was read with.
  reliesOn: { moduleURL: string; realm: string; contentHash: string }[];
}

export interface RealmConversion {
  // The files that change, with their new text. The report's `files` says which
  // others each one needs.
  files: ConvertedFile[];
  report: RealmReport;
}

// Runs the codemod over every module of one realm: rewrites the JavaScript
// `computeVia` bodies it can as BXL, comments what it can't, and reports on
// both. It writes nothing, and reads only through `lookupModule`.
//
// Converting the result again changes nothing.
export async function convertRealm({
  realm,
  modules: urls,
  lookupModule,
  canWriteRealm = () => false,
}: RealmToConvert): Promise<RealmConversion> {
  let modules = new ModuleReader(lookupModule);
  let skipped: RealmReport['skipped'] = [];
  let own = new Map<string, ReadModule>();
  let listed = new Set(urls);
  let sorted = [...listed].sort();
  let read = await Promise.all(sorted.map((url) => modules.lookup(url)));
  for (let [i, module] of read.entries()) {
    if (module instanceof ReadModule) {
      own.set(module.url, module);
      if (module.current.source.includes(CODEMOD_MARKER)) {
        // What an earlier run said has no part in this one. A comment on a
        // function would keep the function from being replaced.
        await module.rewrite((await commentModule(module.current, [])).source);
      }
    } else {
      let unread: Unread = module === 'non-realm' ? { why: 'missing' } : module;
      skipped.push({ module: sorted[i], ...unread });
    }
  }

  // A conversion can remove the import that kept another field from being
  // converted, so it goes on until nothing more is. That also leaves the
  // reasons of the last round at their places in the final source.
  let definitions = new DefinitionReports();
  let conversions: ModuleConversion[];
  let needs = new Map<string, Set<string>>();
  let rewritten = new Set<string>();
  let mayBeUndefined: (Pick<ConvertedField, 'definition' | 'field'> &
    Required<Pick<ConvertedField, 'undefinedWhen'>> & { module: string })[] =
    [];
  do {
    let sources = [...own.values()].map(({ current }) => current);
    conversions = await convertModules(
      sources,
      new HelperTranslator(
        (specifier, from) => modules.imported(specifier, from),
        sources,
      ),
      (url) => modules.at(url).realm,
      (url) => {
        let other = modules.at(url).realm;
        return other !== realm && canWriteRealm(other);
      },
      new MemberReads(
        new ClassGraph(
          {
            lookupModule: (identifier) => modules.typeSource(identifier),
            lookupIconModuleIR: async () => 'missing',
          },
          ...sources,
        ),
      ),
    );
    let earlier = [...rewritten];
    for (let { moduleURL, source, converted, needs: added } of conversions) {
      let module = modules.at(moduleURL);
      if (source !== module.current.source) {
        rewritten.add(moduleURL);
        await module.rewrite(source);
      }
      if (converted.length > 0) {
        // What a later round converts can rely on any change of the earlier
        // ones: a helper added, or an import removed that made a cycle.
        needs.set(
          moduleURL,
          new Set([...(needs.get(moduleURL) ?? []), ...added, ...earlier]),
        );
      }
      for (let {
        definition,
        field,
        constants,
        differences,
        undefinedWhen,
      } of converted) {
        let report = definitions.field(moduleURL, definition, field);
        report.outcome = 'converted';
        report.inlined = sortBy(constants, ['module', 'name']);
        report.differsWhenEmpty = differences;
        if (undefinedWhen) {
          mayBeUndefined.push({
            module: moduleURL,
            definition,
            field,
            undefinedWhen,
          });
        }
      }
    }
  } while (conversions.some(({ converted }) => converted.length > 0));

  let comments = new Map<string, ModuleReason[]>();
  let comment = (url: string, code: ReasonCode, span: Span) =>
    comments.set(url, [...(comments.get(url) ?? []), { code, span }]);
  // The functions that need a helper, by realm, then module.
  let convertFirst = new Map<string, Map<string, Set<string>>>();
  let needsHelper = ({ module, name }: { module: string; name: string }) => {
    let { realm } = modules.at(module);
    let inRealm = convertFirst.get(realm) ?? new Map<string, Set<string>>();
    convertFirst.set(realm, inRealm);
    inRealm.set(module, (inRealm.get(module) ?? new Set()).add(name));
  };
  for (let { moduleURL, left } of conversions) {
    for (let field of left) {
      let { reasons } = definitions.field(
        moduleURL,
        field.definition,
        field.field,
      );
      if (field.why === 'rejected') {
        for (let { code, span, at, changedAt } of field.reasons) {
          // What a table's reader can't copy is fixed where the table changes.
          let causes = changedAt?.map((place) => ({
            code: 'table-changed' as const,
            ...place,
          })) ?? [{ code, module: at?.module ?? moduleURL, span }];
          for (let { code, module, span } of causes) {
            addReason(reasons, code, module, moduleURL);
            if (own.has(module)) {
              comment(module, code, span);
            }
          }
        }
        continue;
      }
      let places = [moduleURL];
      if (
        field.why === 'import-cycle' ||
        field.why === 'class-name-hidden' ||
        field.why === 'reads-getter'
      ) {
        comment(moduleURL, field.why, field.span);
      } else if (field.why === 'module-not-writable') {
        field.functions.forEach(needsHelper);
        places = field.functions.map(({ module }) => module);
      } else if (field.why === 'helpers-unwritten') {
        places = field.modules;
      }
      for (let place of places) {
        addReason(reasons, field.why, place, moduleURL);
      }
    }
  }
  let outsideDefinitions: RealmReport['outsideDefinitions'] = [];
  for (let [url, { current }] of own) {
    let targets = await importedTargets(current, (identifier) =>
      modules.source(identifier),
    );
    for (let { code, span, from } of syntaxReasons(current.ir, targets)) {
      // A fault inside a helper is fixed where the helper is.
      let cause = from ?? { module: url, span };
      if (own.has(cause.module)) {
        comment(cause.module, code, cause.span);
      }
      let places = placesOf(current.ir, span);
      if (places.length === 0) {
        if (
          !outsideDefinitions.some((o) => o.module === url && o.code === code)
        ) {
          outsideDefinitions.push({ module: url, code });
        }
        continue;
      }
      for (let { definition, field } of places) {
        let { reasons } =
          field === undefined
            ? definitions.at(url, definition)
            : definitions.field(url, definition, field);
        addReason(reasons, code, cause.module, url);
      }
    }
  }
  // A module with no reasons has no comments either: an earlier run's went when
  // it was read.
  let commentCount = 0;
  for (let [url, reasons] of comments) {
    let module = modules.at(url);
    let commented = await commentModule(module.current, reasons);
    commentCount += commented.comments;
    await module.rewrite(commented.source);
  }

  let files = modules.files();
  // From here on, the modules read aren't in `files`: they only say what type a
  // field has.
  let graph = new ClassGraph({
    lookupModule: (identifier) => modules.source(identifier),
    lookupIconModuleIR: async () => 'missing',
  });
  for (let { module, definition, field, undefinedWhen } of mayBeUndefined) {
    let { ir } = modules.at(module).current;
    let cls = ir.classes.find(({ local }) => local === definition)!;
    let fieldIR = cls.fields.find(({ name }) => name === field)!;
    let kind = await emptiedField(
      graph,
      { ir, cls },
      fieldIR,
      undefinedWhen,
      async (specifier, from) => {
        await modules.imported(specifier, from.moduleURL);
      },
    );
    if (kind) {
      let report = definitions.field(module, definition, field);
      report.differsWhenEmpty = sortBy(
        [...report.differsWhenEmpty, { kind }],
        ['kind', 'module'],
      );
    }
  }
  let reports = [...own].flatMap(([url, { current }]) =>
    definitions.inOrderOf(current.ir, url, (module) => own.has(module)),
  );
  let stopsWorking = await definitionsThatStop(
    realm,
    [...own.values()],
    modules,
  );
  return {
    files: files.flatMap(({ module }) =>
      module?.isChanged
        ? [
            {
              moduleURL: module.url,
              realm: module.realm,
              source: module.current.source,
              reliesOn: modules.reliedOnBy(module.url),
            },
          ]
        : [],
    ),
    report: {
      realm,
      summary: { ...summaryOf(reports), comments: commentCount },
      definitions: reports,
      ...(stopsWorking ? { stopsWorking } : {}),
      outsideDefinitions,
      skipped,
      convertFirst: [...convertFirst].sort(byKey).map(([realm, inRealm]) => ({
        realm,
        modules: [...inRealm].sort(byKey).map(([module, functions]) => ({
          module,
          functions: [...functions].sort(),
        })),
      })),
      unreadImports: modules.unreadImports(),
      files: files.map(({ url, realm, contentHash, module }) => ({
        module: url,
        realm,
        contentHash,
        listed: listed.has(url),
        changed: module?.isChanged ?? false,
        needs: [...(needs.get(url) ?? [])]
          .filter((other) => other !== url)
          .sort(),
      })),
    },
  };
}

// See `RealmReport.stopsWorking`. A base realm's type that a field holds is
// never followed: if Node can't read one, that is the platform's to change.
async function definitionsThatStop(
  realm: string,
  own: ReadModule[],
  modules: ModuleReader,
): Promise<RealmReport['stopsWorking']> {
  if (typeof (await modules.source(cardDefRef.module)) === 'string') {
    return undefined;
  }
  let inspector = new DefinitionInspector(
    own.map(({ current }) => current),
    (identifier) => modules.source(identifier),
  );
  let inspected = new Map<ClassIR, ReturnType<typeof inspector.needsOf>>();
  let needsOf = (node: ClassNode) => {
    let needs = inspected.get(node.cls);
    if (!needs) {
      needs = inspector.needsOf(node);
      inspected.set(node.cls, needs);
    }
    return needs;
  };
  let stopping: NonNullable<RealmReport['stopsWorking']> = [];
  for (let { url, current } of own) {
    let { ir } = current;
    for (let cls of ir.classes) {
      if (
        ir.classes.some((c) => c !== cls && contains(c.span, cls.span)) ||
        !(await needsOf({ ir, cls }))
      ) {
        continue;
      }
      let whole = new Map([[cls, { ir, cls }]]);
      let read = new Map(whole);
      let because = new Map<string, string | null>();
      // A map's iterator goes on to what is added while it runs.
      for (let node of whole.values()) {
        for (let type of (await needsOf(node))?.types ?? []) {
          if (!inBaseRealm(type.node.ir)) {
            read.set(type.node.cls, type.node);
            if (type.whole) {
              whole.set(type.node.cls, type.node);
            }
          }
        }
      }
      for (let node of read.values()) {
        for (let { module } of (await needsOf(node))?.rejectedFor ?? []) {
          let found = await modules.lookup(module);
          if (found instanceof ReadModule) {
            because.set(found.url, found.realm);
          } else {
            because.set(module, module.startsWith(realm) ? realm : null);
          }
        }
      }
      if (because.size > 0) {
        stopping.push({
          module: url,
          definition: cls.local,
          because: [...because]
            .sort(byKey)
            .map(([module, realm]) => ({ module, realm })),
        });
      }
    }
  }
  return stopping;
}

// The module's markers and rejected names, but for the JavaScript bodies,
// which have the translator's reasons. `from` is where the fault is when it is
// in another module's helper.
function syntaxReasons(
  ir: ModuleIR,
  targets: ImportedTargets,
): (ModuleReason & Pick<FormulaProblem, 'from'>)[] {
  return [
    ...definitionMarkers(ir, targets).map(({ reason, span }) => ({
      code: reason,
      span,
    })),
    ...definitionProblems(ir, targets).map((problem) => ({
      code: problem.code,
      span: problem.span,
      ...('from' in problem ? { from: problem.from } : {}),
    })),
  ].filter(({ code }) => code !== 'js-compute');
}

function addReason(
  reasons: ReportedReason[],
  code: ReportedCode,
  module: string,
  // The module of the definition the reasons are for.
  home: string,
) {
  let reason = module === home ? { code } : { code, module };
  if (
    !reasons.some((r) => r.code === reason.code && r.module === reason.module)
  ) {
    reasons.push(reason);
  }
}

// The definitions a span is about, each with the field the span is in. An
// `enumField(…)` written as a field's type has a class of its own in the IR,
// inside that field, which isn't counted. Only code that changes a constant or
// several operations is about more than one.
function placesOf(
  ir: ModuleIR,
  span: Span,
): { definition: string; field?: string }[] {
  let classes = classesWith(ir, { span });
  return classes
    .filter(
      (cls) => !classes.some((c) => c !== cls && contains(c.span, cls.span)),
    )
    .map((cls) => ({
      definition: cls.local,
      field: cls.fields.find((field) => contains(field.span, span))?.name,
    }));
}

interface FoundDefinition {
  fields: Map<string, FieldReport>;
  reasons: ReportedReason[];
}

// What is found about each definition, as it is found.
class DefinitionReports {
  // By module, then by name.
  #found = new Map<string, Map<string, FoundDefinition>>();

  at(module: string, definition: string): FoundDefinition {
    let inModule = this.#found.get(module) ?? new Map();
    this.#found.set(module, inModule);
    let found = inModule.get(definition) ?? { fields: new Map(), reasons: [] };
    inModule.set(definition, found);
    return found;
  }

  field(module: string, definition: string, field: string): FieldReport {
    let { fields } = this.at(module, definition);
    let found = fields.get(field) ?? {
      field,
      outcome: 'left',
      reasons: [],
      inlined: [],
      differsWhenEmpty: [],
    };
    fields.set(field, found);
    return found;
  }

  // The module's definitions that something was found about, in source order.
  inOrderOf(
    { classes }: ModuleIR,
    module: string,
    isOwn: (module: string) => boolean,
  ): DefinitionReport[] {
    let inModule = this.#found.get(module);
    return classes.flatMap((cls) => {
      let found = inModule?.get(cls.local);
      if (!found) {
        return [];
      }
      let fields = cls.fields.flatMap(
        ({ name }) => found.fields.get(name) ?? [],
      );
      let isConverted = fields.some(({ outcome }) => outcome === 'converted');
      let reasons = [
        ...found.reasons,
        ...fields.flatMap(({ reasons }) => reasons),
      ];
      let outcome: DefinitionReport['outcome'];
      if (isConverted) {
        outcome = reasons.length === 0 ? 'converted' : 'partly-converted';
      } else {
        outcome = reasons.some((reason) => isCommented(reason, isOwn))
          ? 'commented'
          : 'not-converted';
      }
      return [
        {
          module,
          definition: cls.local,
          outcome,
          fields,
          reasons: found.reasons,
        },
      ];
    });
  }
}

function summaryOf(definitions: DefinitionReport[]): RealmReport['summary'] {
  let summary: RealmReport['summary'] = {
    definitions: {
      converted: 0,
      'partly-converted': 0,
      commented: 0,
      'not-converted': 0,
    },
    fields: { converted: 0, left: 0 },
    reasons: {},
  };
  let counts = new Map<ReportedCode, number>();
  for (let { outcome, fields, reasons } of definitions) {
    summary.definitions[outcome]++;
    for (let field of fields) {
      summary.fields[field.outcome]++;
    }
    let codes = [...reasons, ...fields.flatMap(({ reasons }) => reasons)].map(
      ({ code }) => code,
    );
    for (let code of new Set(codes)) {
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
  }
  summary.reasons = Object.fromEntries([...counts].sort(byKey));
  return summary;
}

// A module as it was read, and as the codemod has it so far.
class ReadModule {
  url: string;
  realm: string;
  current: ModuleSource;
  #authored: string;

  constructor(realm: string, module: ModuleSource) {
    this.url = module.ir.moduleURL;
    this.realm = realm;
    this.current = module;
    this.#authored = module.source;
  }

  get isChanged(): boolean {
    return this.current.source !== this.#authored;
  }

  async rewrite(source: string) {
    if (source !== this.current.source) {
      this.current = { ir: await parseModuleIR(this.url, source), source };
    }
  }
}

// A file as it was read. It has no `module` when it couldn't be parsed.
interface ReadFile {
  url: string;
  realm: string;
  contentHash: string;
  module?: ReadModule;
}

type Lookup = ReadModule | Unread | 'non-realm';

function sourceOf(found: Lookup): ModuleSource | 'missing' | 'non-realm' {
  if (found instanceof ReadModule) {
    return found.current;
  }
  return found === 'non-realm' ? found : 'missing';
}

// The modules the codemod reads, each of them once.
class ModuleReader {
  #lookupModule: RealmToConvert['lookupModule'];
  #lookups = new Map<string, Promise<{ url?: string; found: Lookup }>>();
  // The files that anything but `typeSource` looked up.
  #used = new Set<string>();
  #reading = new Map<string, Promise<ReadModule | Unread>>();
  #files = new Map<string, ReadFile>();
  // The modules the translator got for each module's imports.
  #imports = new Map<string, Set<string>>();
  // By module and specifier.
  #unreadImports = new Map<string, RealmReport['unreadImports'][number]>();

  constructor(lookupModule: RealmToConvert['lookupModule']) {
    this.#lookupModule = lookupModule;
  }

  async lookup(identifier: string): Promise<Lookup> {
    let { url, found } = await this.#lookup(identifier);
    if (url !== undefined) {
      this.#used.add(url);
    }
    return found;
  }

  #lookup(identifier: string): Promise<{ url?: string; found: Lookup }> {
    let lookup = this.#lookups.get(identifier);
    if (!lookup) {
      lookup = this.#read(identifier);
      this.#lookups.set(identifier, lookup);
    }
    return lookup;
  }

  async #read(identifier: string): Promise<{ url?: string; found: Lookup }> {
    let found = await this.#lookupModule(identifier);
    if (found === 'missing' || found === 'unmapped') {
      return { found: { why: found } };
    }
    if (found === 'non-realm') {
      return { found };
    }
    // An import names a module without its extension.
    let reading = this.#reading.get(found.moduleURL);
    if (!reading) {
      reading = this.#readModule(found);
      this.#reading.set(found.moduleURL, reading);
    }
    return { url: found.moduleURL, found: await reading };
  }

  async #readModule({
    moduleURL: url,
    realm,
    source,
  }: RealmModule): Promise<ReadModule | Unread> {
    let file: ReadFile = {
      url,
      realm,
      contentHash: computeContentHash(source),
    };
    this.#files.set(url, file);
    let ir = await parseModuleIR(url, source);
    if (isPastLimit(ir)) {
      // Past a limit of the parser's, though it may be valid.
      return { why: 'too-deep' };
    }
    if (ir.parseError) {
      let { start } = ir.parseError.span;
      let line = source.slice(0, start).split('\n').length;
      return { why: 'parse-error', line };
    }
    file.module = new ReadModule(realm, { ir, source });
    return file.module;
  }

  // The module an import names. One that can't be read goes in the report.
  async imported(
    specifier: string,
    from: string,
  ): Promise<ModuleSource | undefined> {
    let identifier = realmModule(specifier, { moduleURL: from });
    let found = identifier ? await this.lookup(identifier) : 'non-realm';
    if (found instanceof ReadModule) {
      let imports = this.#imports.get(from) ?? new Set();
      this.#imports.set(from, imports.add(found.url));
      return found.current;
    }
    if (found !== 'non-realm') {
      this.#unreadImports.set(JSON.stringify([from, specifier]), {
        module: from,
        specifier,
        ...found,
      });
    }
    return undefined;
  }

  // What the definition resolver gets for an identifier.
  async source(
    identifier: string,
  ): Promise<ModuleSource | 'missing' | 'non-realm'> {
    return sourceOf(await this.lookup(identifier));
  }

  // As `source`, for a module read only to learn what its classes declare,
  // which isn't one of the conversion's `files`.
  async typeSource(
    identifier: string,
  ): Promise<ModuleSource | 'missing' | 'non-realm'> {
    return sourceOf((await this.#lookup(identifier)).found);
  }

  // A module read so far.
  at(url: string): ReadModule {
    return this.#files.get(url)!.module!;
  }

  // The other files the translator could reach from a module.
  reliedOnBy(url: string): ConvertedFile['reliesOn'] {
    let reached = new Set([url]);
    for (let module of reached) {
      this.#imports.get(module)?.forEach((other) => reached.add(other));
    }
    reached.delete(url);
    return [...reached].sort().map((moduleURL) => {
      let { realm, contentHash } = this.#files.get(moduleURL)!;
      return { moduleURL, realm, contentHash };
    });
  }

  files(): ReadFile[] {
    return [...this.#files]
      .filter(([url]) => this.#used.has(url))
      .sort(byKey)
      .map(([, file]) => file);
  }

  unreadImports() {
    return [...this.#unreadImports].sort(byKey).map(([, unread]) => unread);
  }
}

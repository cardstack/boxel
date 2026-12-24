import {
  definitionMarkers,
  definitionProblems,
} from '../definition-resolver/definition-markers.ts';
import { realmModule } from '../definition-resolver/class-graph.ts';
import { contains } from '../definition-resolver/reasons.ts';
import { parseModuleIR } from '../module-ir/parse.ts';
import type { ModuleIR, Span } from '../module-ir/types.ts';
import { HelperTranslator, type ModuleSource } from '../translator/helpers.ts';
import {
  CODEMOD_MARKER,
  commentModule,
  type ModuleReason,
} from './comment-module.ts';
import { convertModules, type ModuleConversion } from './convert-module.ts';
import type { ReasonCode } from './reason-messages.ts';
import {
  byKey,
  isCommented,
  type DefinitionReport,
  type FieldReport,
  type RealmReport,
  type ReportedCode,
  type ReportedReason,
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
  // The URL of each of the realm's modules, with its extension.
  modules: string[];
  // The module an absolute identifier names, in this realm or another. The
  // identifier may lack its extension. `missing` is for one its realm doesn't
  // have, or that this reader can't get, and `non-realm` for a URL no realm
  // serves. It is asked for many modules at once.
  lookupModule(
    identifier: string,
  ): Promise<RealmModule | 'missing' | 'non-realm'>;
  // Whether helpers may be added to modules of another realm. By default they
  // may not, and a field that needs one is left.
  canWriteRealm?: (realm: string) => boolean;
}

export interface ConvertedFile {
  moduleURL: string;
  // Files of another realm hold helpers this realm's files import, so they
  // have to be written first.
  realm: string;
  source: string;
}

export interface RealmConversion {
  // The files that change, with their new text.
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
  let modules = new ModuleReader(realm, lookupModule);
  let skipped: RealmReport['skipped'] = [];
  let own = new Map<string, ReadModule>();
  let sorted = [...new Set(urls)].sort();
  let read = await Promise.all(sorted.map((url) => modules.lookup(url)));
  for (let [i, module] of read.entries()) {
    if (typeof module === 'string') {
      skipped.push({ module: sorted[i], why: 'missing' });
    } else if (module.current.ir.parseError) {
      let { start } = module.current.ir.parseError.span;
      let line = module.current.source.slice(0, start).split('\n').length;
      skipped.push({ module: module.url, why: 'parse-error', line });
    } else {
      own.set(module.url, module);
    }
  }

  // A conversion can remove the import that kept another field from being
  // converted, so it goes on until nothing more is. That also leaves the
  // reasons of the last round at their places in the final source.
  let definitions = new DefinitionReports();
  let conversions: ModuleConversion[];
  do {
    conversions = await convertModules(
      [...own.values()].map(({ current }) => current),
      new HelperTranslator((specifier, from) =>
        modules.imported(specifier, from),
      ),
      (url) => modules.at(url).realm,
      (other) => other === realm || canWriteRealm(other),
    );
    for (let { moduleURL, source, converted } of conversions) {
      await modules.at(moduleURL).rewrite(source);
      for (let { definition, field } of converted) {
        definitions.field(moduleURL, definition, field).outcome = 'converted';
      }
    }
  } while (conversions.some(({ converted }) => converted.length > 0));

  let comments = new Map<string, ModuleReason[]>();
  let comment = (url: string, code: ReasonCode, span: Span) =>
    comments.set(url, [...(comments.get(url) ?? []), { code, span }]);
  let convertFirst = new Map<string, Set<string>>();
  let needsHelpersIn = (url: string) => {
    let other = modules.at(url).realm;
    if (other !== realm) {
      convertFirst.set(other, (convertFirst.get(other) ?? new Set()).add(url));
    }
  };
  for (let { moduleURL, left } of conversions) {
    for (let field of left) {
      let { reasons } = definitions.field(
        moduleURL,
        field.definition,
        field.field,
      );
      if (field.why === 'rejected') {
        for (let { code, span, at } of field.reasons) {
          let module = at?.module ?? moduleURL;
          addReason(reasons, code, module, moduleURL);
          if (own.has(module)) {
            comment(module, code, span);
          }
        }
        continue;
      }
      if (field.why === 'import-cycle') {
        comment(moduleURL, field.why, field.span);
      }
      if (field.why === 'realm-not-writable') {
        field.modules.forEach(needsHelpersIn);
      }
      // The comment on an import cycle is in the field's own module.
      if ('modules' in field && field.why !== 'import-cycle') {
        for (let module of field.modules) {
          addReason(reasons, field.why, module, moduleURL);
        }
      } else {
        addReason(reasons, field.why, moduleURL, moduleURL);
      }
    }
  }
  let outsideDefinitions: RealmReport['outsideDefinitions'] = [];
  for (let [url, { current }] of own) {
    for (let { code, span } of syntaxReasons(current.ir)) {
      comment(url, code, span);
      let place = placeOf(current.ir, span);
      if (!place) {
        if (
          !outsideDefinitions.some((o) => o.module === url && o.code === code)
        ) {
          outsideDefinitions.push({ module: url, code });
        }
        continue;
      }
      let { definition, field } = place;
      let { reasons } =
        field === undefined
          ? definitions.at(url, definition)
          : definitions.field(url, definition, field);
      addReason(reasons, code, url, url);
    }
  }
  // A module with no reasons has no comments either: an earlier run's went when
  // it was read.
  for (let [url, reasons] of comments) {
    let module = modules.at(url);
    await module.rewrite(await commentModule(module.current, reasons));
  }

  let changed = modules.all().filter((module) => module.isChanged);
  changed.forEach(({ url }) => needsHelpersIn(url));
  let reports = [...own].flatMap(([url, { current }]) =>
    definitions.inOrderOf(current.ir, url, (module) => own.has(module)),
  );
  return {
    files: changed.map(({ url, realm, current: { source } }) => ({
      moduleURL: url,
      realm,
      source,
    })),
    report: {
      realm,
      summary: summaryOf(reports),
      definitions: reports,
      outsideDefinitions,
      skipped,
      convertFirst: [...convertFirst]
        .sort(byKey)
        .map(([realm, urls]) => ({ realm, modules: [...urls].sort() })),
      missingImports: modules.missingImports(),
      files: modules.all().map(({ url, realm, contentHash, isChanged }) => ({
        module: url,
        realm,
        contentHash,
        changed: isChanged,
      })),
    },
  };
}

// The module's markers and rejected names, but for the JavaScript bodies,
// which have the translator's reasons.
function syntaxReasons(ir: ModuleIR): ModuleReason[] {
  return [
    ...definitionMarkers(ir).map(({ reason, span }) => ({
      code: reason,
      span,
    })),
    ...definitionProblems(ir),
  ]
    .filter(({ code }) => code !== 'js-compute')
    .map(({ code, span }) => ({ code, span }));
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

// The definition a span is in, and its field. An `enumField(…)` written as a
// field's type has a class of its own in the IR, inside that field.
function placeOf(
  { classes }: ModuleIR,
  span: Span,
): { definition: string; field?: string } | undefined {
  let [outermost] = classes
    .filter((cls) => contains(cls.span, span))
    .sort((a, b) => a.span.start - b.span.start || b.span.end - a.span.end);
  return (
    outermost && {
      definition: outermost.local,
      field: outermost.fields.find((field) => contains(field.span, span))?.name,
    }
  );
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
    let found = fields.get(field) ?? { field, outcome: 'left', reasons: [] };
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
  // The hash of the text it was read with.
  contentHash: string;
  current: ModuleSource;
  #authored: string;

  constructor(realm: string, module: ModuleSource) {
    this.url = module.ir.moduleURL;
    this.realm = realm;
    this.contentHash = module.ir.contentHash;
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

// The modules the codemod reads, each of them once.
class ModuleReader {
  #realm: string;
  #lookupModule: RealmToConvert['lookupModule'];
  #lookups = new Map<string, Promise<ReadModule | 'missing' | 'non-realm'>>();
  #reading = new Map<string, Promise<ReadModule>>();
  #read = new Map<string, ReadModule>();
  // By module and specifier.
  #missing = new Map<string, { module: string; specifier: string }>();

  constructor(realm: string, lookupModule: RealmToConvert['lookupModule']) {
    this.#realm = realm;
    this.#lookupModule = lookupModule;
  }

  lookup(identifier: string): Promise<ReadModule | 'missing' | 'non-realm'> {
    let lookup = this.#lookups.get(identifier);
    if (!lookup) {
      lookup = this.#lookup(identifier);
      this.#lookups.set(identifier, lookup);
    }
    return lookup;
  }

  async #lookup(identifier: string) {
    let found = await this.#lookupModule(identifier);
    if (typeof found === 'string') {
      return found;
    }
    // An import names a module without its extension.
    let reading = this.#reading.get(found.moduleURL);
    if (!reading) {
      reading = this.#readModule(found);
      this.#reading.set(found.moduleURL, reading);
    }
    return await reading;
  }

  async #readModule({ moduleURL, realm, source }: RealmModule) {
    let ir = await parseModuleIR(moduleURL, source);
    let module = new ReadModule(realm, { ir, source });
    this.#read.set(moduleURL, module);
    if (realm === this.#realm && source.includes(CODEMOD_MARKER)) {
      // What an earlier run said has no part in this one. A comment on a
      // function would keep the function from being replaced.
      await module.rewrite(await commentModule(module.current, []));
    }
    return module;
  }

  // What the translator gets for an import.
  async imported(
    specifier: string,
    from: string,
  ): Promise<ModuleSource | undefined> {
    let identifier = realmModule(specifier, { moduleURL: from });
    let found = identifier && (await this.lookup(identifier));
    if (found === 'missing') {
      this.#missing.set(JSON.stringify([from, specifier]), {
        module: from,
        specifier,
      });
    }
    return typeof found === 'object' ? found.current : undefined;
  }

  // A module read so far.
  at(url: string): ReadModule {
    return this.#read.get(url)!;
  }

  all(): ReadModule[] {
    return [...this.#read].sort(byKey).map(([, module]) => module);
  }

  missingImports() {
    return [...this.#missing].sort(byKey).map(([, missing]) => missing);
  }
}

import type { CodeRef } from '../code-ref.ts';
import {
  canonical,
  ClassGraph,
  moduleOf,
  realmModule,
  ResolutionFailure,
  type Target,
} from '../definition-resolver/class-graph.ts';
import type { ResolverContext } from '../definition-resolver/types.ts';
import { trimExecutableExtension } from '../executable-extensions.ts';
import { resolveFileDefCodeRef } from '../file-def-code-ref.ts';
import { PACKAGES_FAKE_ORIGIN } from '../host-package-names.ts';
import { internalKeyOf } from '../internal-key.ts';
import { TEMPLATE_EXPRESSION_MODULES } from '../module-ir/loads.ts';
import type { ClassIR, ModuleIR, Ref, Span } from '../module-ir/types.ts';
import { rri, type RealmResourceIdentifier } from '../realm-identifiers.ts';
import type { CardFields, LooseCardResource, Meta } from '../resource-types.ts';
import {
  HelperTranslator,
  ParsedModules,
  type LookupModule,
  type ModuleSource,
} from '../translator/helpers.ts';
import { isBundledModule } from './bundled-modules.ts';
import {
  absoluteRef,
  readStoredFields,
  type CardContext,
} from './stored-fields.ts';

export interface ModuleGraphContext extends Pick<
  ResolverContext,
  'lookupModule' | 'lookupIconModuleIR'
> {
  // Where the host's icon modules are served, without a trailing slash.
  iconsURL: string;
  // Shared by graphs made one after another, which spares each working out what
  // a type depends on when none of the modules that decide it has changed.
  knownSchemas?: KnownSchemas;
}

// By type, the modules that decide what it is, and what stands for the IR of
// each module that was read to find them (`markOf`).
export type KnownSchemas = Map<
  string,
  { modules: Set<string>; read: Map<string, IRMark> }
>;

// Undefined for a module there was no IR of.
export type IRMark = object | undefined;

const irMarks = new WeakMap<ModuleIR, object>();

// Stands for an IR without keeping it in memory.
export function markOf(ir: ModuleIR | undefined): IRMark {
  if (!ir) {
    return undefined;
  }
  let mark = irMarks.get(ir) ?? {};
  irMarks.set(ir, mark);
  return mark;
}

const MAX_KNOWN_SCHEMAS = 1_000;

export interface CardSource extends CardContext {
  // The card's own resource, as its file holds it.
  resource: LooseCardResource;
}

// A link target that a formula or a searchable route read, or a broken one that
// nothing read.
export type LinkedRead =
  | {
      kind: 'card';
      // The target's canonical identifier, as `CardContext.id` is.
      id: string;
      // What the target's file holds. Absent when it couldn't be read: the
      // link is broken.
      resource?: LooseCardResource;
    }
  // `broken` when there is no such file.
  | { kind: 'file'; id: string; broken?: true };

export interface CardDeps {
  // The index edge: a change to any of these re-indexes the card. Modules have
  // no extension, and cards end in `.json`.
  deps: string[];
  // The render edge's modules: a change to any of these re-renders the card's
  // HTML.
  renderEdgeModules: string[];
}

// The rules a tab writes a search doc by. The browser records it as a
// dependency of every card it writes one for.
export const SEARCHABLE_MODULE = '@cardstack/base/searchable';

// Computes what a card's row depends on, given every link target the row's
// values were read from and those of its other broken links, which the row
// lists. A target of a query field is never among them.
//
// A card whose definition can't be built, or whose stored values don't fit it,
// has dependencies too: its error row is indexed again when one changes. The
// same goes for a linked card. This throws only when a module can't be looked
// up.
export async function computeCardDeps(
  card: CardSource,
  reads: readonly LinkedRead[],
  graph: ModuleGraph,
): Promise<CardDeps> {
  let sources = [card];
  let files: string[] = [];
  let targets = new Set<string>();
  for (let read of reads) {
    if (read.kind === 'file') {
      targets.add(read.id);
      if (!read.broken) {
        files.push(read.id);
      }
      continue;
    }
    let target = read.id.replace(/\.json$/, '');
    if (target !== card.id) {
      targets.add(`${target}.json`);
      if (read.resource) {
        sources.push({ ...card, id: rri(target), resource: read.resource });
      }
    }
  }
  let schema = await schemaModulesOf(sources, graph);
  return {
    deps: [...new Set([...schema, SEARCHABLE_MODULE, ...targets])].sort(),
    renderEdgeModules: [
      ...(await graph.importedModules([...schema, ...fileTypeModules(files)])),
    ].sort(),
  };
}

// Every module that the types of the given cards and files import, directly or
// not. For a card and everything it links to, read or not, this is the
// `staticImportGraph` that `compareIndexResults` takes.
export async function staticImportGraph(
  cards: readonly CardSource[],
  // Identifiers of files that exist.
  files: readonly string[],
  graph: ModuleGraph,
): Promise<ReadonlySet<string>> {
  return await graph.importedModules([
    ...(await schemaModulesOf(cards, graph)),
    ...fileTypeModules(files),
  ]);
}

// The modules of the types that files get from their extensions. A template
// renders a linked file by its own type, but the card's row is read by the
// field's, so these are in the render edge only.
function fileTypeModules(files: readonly string[]): string[] {
  return files.map((id) => canonical(resolveFileDefCodeRef(rri(id)).module));
}

// The modules of the definitions the given cards reach: their types, those of
// their fields and what those build on. A change to one can change the cards'
// rows.
export async function schemaModulesOf(
  cards: readonly CardSource[],
  graph: ModuleGraph,
): Promise<Set<string>> {
  let refs = await Promise.all(cards.map(typesUsedBy));
  return await graph.schemaModules(refs.flat());
}

// Every type a card's file names for a field the card has, and its own, with
// each module as the file names it: one that only re-exports the type is part
// of what the card depends on. The types its fields declare are reached from
// these, or are behind a module the host bundles, where the browser's
// dependencies stop.
async function typesUsedBy(card: CardSource): Promise<CodeRef[]> {
  let named = typesNamedIn(card.resource.meta, card.id);
  let used = new Set<string>();
  try {
    await readStoredFields(card.resource, {
      ...card,
      async lookupDefinition(ref) {
        used.add(internalKeyOf(ref));
        return await card.lookupDefinition(ref);
      },
    });
  } catch {
    // The read stopped part way, so what it didn't get to counts as used.
    return named;
  }
  return named.filter((ref) => used.has(internalKeyOf(ref)));
}

// Every type that a card's `meta` names, whether or not the card has a field
// for it.
function typesNamedIn(
  { adoptsFrom, fields }: Partial<Meta>,
  cardId: RealmResourceIdentifier,
): CodeRef[] {
  let refs: CodeRef[] = [];
  if (adoptsFrom) {
    try {
      refs.push(absoluteRef(adoptsFrom, cardId));
    } catch {
      // It names a package, which no realm serves.
    }
  }
  let nested: CardFields[string][] = Object.values(fields ?? {});
  return [
    ...refs,
    ...nested.flat().flatMap((meta) => typesNamedIn(meta, cardId)),
  ];
}

interface FoundModule {
  // The module's own spelling of its identifier.
  id: string;
  // Absent when it isn't one to follow.
  module?: ModuleSource;
}

// Follows modules to the ones they depend on, through their IRs, and so
// without running any. It stops where the browser's dependencies do: at a
// module the host bundles, and at one no realm serves.
//
// It keeps what it finds, so the cards of one type share the work of their
// modules, but not a lookup that failed. It must not outlive the versions of
// the modules it read. The `knownSchemas` can: one is used again only while
// every module it was found from has the IR it had, and `RealmModules` gives
// the same IR for the same source.
export class ModuleGraph {
  #context: ModuleGraphContext;
  #modules = new Map<string, Promise<FoundModule>>();
  #schemas = new Map<string, Promise<Set<string>>>();
  #imports = new Map<string, Promise<string[]>>();
  #importGraphs = new Map<string, Promise<ReadonlySet<string>>>();
  #parsed = new ParsedModules();
  #lastBody: Promise<unknown> = Promise.resolve();
  #schemasInProgress = 0;

  constructor(context: ModuleGraphContext) {
    this.#context = context;
  }

  // The modules that decide what the given types are: those that declare or
  // re-export each class it extends, its icon, the type of each field, and each
  // helper a formula names or function or constant a JavaScript `computeVia`
  // uses, and the same for each of those types. A linked type counts as a
  // field's type does. A module that doesn't exist is one too, since creating it
  // changes the type.
  async schemaModules(refs: Iterable<CodeRef>): Promise<Set<string>> {
    let schemas = [...refs].map((ref) => {
      // A `fieldOf` or `ancestorOf` type is one the named type's schema holds.
      while ('type' in ref) {
        ref = ref.card;
      }
      let { module, name } = ref;
      return remember(this.#schemas, `${canonical(module)} ${name}`, () =>
        this.#knownOrNewSchemaOf({ module, name }),
      );
    });
    return new Set((await Promise.all(schemas)).flatMap((s) => [...s]));
  }

  async #knownOrNewSchemaOf(ref: {
    module: RealmResourceIdentifier;
    name: string;
  }): Promise<Set<string>> {
    let { knownSchemas } = this.#context;
    let key = `${canonical(ref.module)} ${ref.name}`;
    let known = knownSchemas?.get(key);
    if (known && (await this.#isCurrent(known.read))) {
      return known.modules;
    }
    let read = new Map<string, IRMark>();
    let modules: Set<string>;
    this.#schemasInProgress++;
    try {
      modules = await this.#schemaOf(ref, read);
    } finally {
      if (--this.#schemasInProgress === 0) {
        this.#parsed = new ParsedModules();
      }
    }
    if (knownSchemas) {
      // Moved to the end, so that the first key is the oldest.
      knownSchemas.delete(key);
      knownSchemas.set(key, { modules, read });
      if (knownSchemas.size > MAX_KNOWN_SCHEMAS) {
        knownSchemas.delete(knownSchemas.keys().next().value!);
      }
    }
    return modules;
  }

  async #isCurrent(read: ReadonlyMap<string, IRMark>): Promise<boolean> {
    let same = await Promise.all(
      [...read].map(
        async ([identifier, mark]) =>
          markOf((await this.#module(identifier)).module?.ir) === mark,
      ),
      // The type may no longer need a module that can't be read. If it does,
      // finding its schema again fails.
    ).catch(() => [false]);
    return same.every(Boolean);
  }

  // Adds each module it looks up to `read`.
  async #schemaOf(
    ref: { module: RealmResourceIdentifier; name: string },
    read: Map<string, IRMark>,
  ): Promise<Set<string>> {
    let modules = new Set<string>();
    let classes = new ClassGraph({
      lookupModule: async (identifier) => {
        let { id, module } = await this.#module(identifier);
        read.set(identifier, markOf(module?.ir));
        modules.add(id);
        return module ?? 'non-realm';
      },
      lookupIconModuleIR: this.#context.lookupIconModuleIR,
    });
    // It looks up the module of every function a body calls and constant it
    // reads, and of those the functions use, whether or not the body translates.
    // For a constant table, it also looks up what each module on the way to it
    // imports, to find every name that code there has for the table. The
    // translator rejects a table that code there or in the declaring module may
    // change. It doesn't see a change made in any other module.
    let lookup: LookupModule = async (specifier, from) => {
      try {
        return await classes.importedModule(specifier, from);
      } catch (error) {
        // One module that can't be read doesn't hide the body's others.
        if (error instanceof ResolutionFailure) {
          return undefined;
        }
        throw error;
      }
    };
    let seen = new Set<ClassIR>();
    let pending: { ir: ModuleIR; cls: ClassIR }[] = [];
    let follow = async (find: () => Promise<Target>) => {
      let target: Target;
      try {
        target = await find();
      } catch (error) {
        // The modules it got to are recorded, the one at fault included, so
        // fixing that one re-indexes the card.
        if (error instanceof ResolutionFailure) {
          return;
        }
        throw error;
      }
      if (target.kind === 'class' && !seen.has(target.cls)) {
        seen.add(target.cls);
        pending.push(target);
      }
    };
    await follow(() => classes.resolveCodeRef(ref));
    for (let node = pending.pop(); node; node = pending.pop()) {
      let { ir, cls } = node;
      for (let reference of referencesOf(cls)) {
        await follow(() => classes.resolve(reference, ir));
      }
      let module = classes.withSource(ir);
      for (let { start, end } of javaScriptBodiesOf(cls)) {
        await this.#translate(module.source.slice(start, end), module, lookup);
      }
    }
    return modules;
  }

  // Translates one body at a time, whatever type it is of: a translator holds the
  // syntax of every module the body's code reaches, and a card can link to dozens
  // of types that reach most of a realm. The modules are shared from one body to
  // the next, and let go of once no schema is being worked out.
  async #translate(body: string, module: ModuleSource, lookup: LookupModule) {
    let translated = this.#lastBody.then(() =>
      new HelperTranslator(
        lookup,
        [],
        undefined,
        this.#parsed,
      ).translateComputeVia(body, module),
    );
    this.#lastBody = translated.catch(() => {});
    await translated;
  }

  // The given modules and every one they import, directly or not, whatever the
  // import is for. Cards of one type mostly start from the same modules, so they
  // share the walk.
  importedModules(modules: Iterable<string>): Promise<ReadonlySet<string>> {
    let start = [...new Set(modules)].sort();
    return remember(this.#importGraphs, start.join(' '), () =>
      this.#importGraphOf(start),
    );
  }

  async #importGraphOf(modules: string[]): Promise<Set<string>> {
    let found = new Set(modules);
    // A set's iterator goes on to what is added while it runs.
    for (let module of found) {
      for (let imported of await this.#importsOf(module)) {
        found.add(imported);
      }
    }
    return found;
  }

  #importsOf(identifier: string): Promise<string[]> {
    return remember(this.#imports, identifier, () =>
      this.#readImports(identifier),
    );
  }

  async #readImports(identifier: string): Promise<string[]> {
    let found = (await this.#module(identifier)).module;
    if (!found) {
      return [];
    }
    let imports = await Promise.all(
      loadsOf(found.ir, this.#context.iconsURL).map(async (load) =>
        typeof load === 'string' ? [(await this.#module(load)).id] : load,
      ),
    );
    return imports.flat();
  }

  #module(identifier: string): Promise<FoundModule> {
    let id = canonical(identifier);
    return remember(this.#modules, id, () => this.#readModule(id));
  }

  async #readModule(id: RealmResourceIdentifier): Promise<FoundModule> {
    if (isBundledModule(id) || id.startsWith(PACKAGES_FAKE_ORIGIN)) {
      return { id };
    }
    let module = await this.#context.lookupModule(id);
    if (typeof module === 'string') {
      return { id };
    }
    let own = moduleOf(module.ir);
    return isBundledModule(own) ? { id: own } : { id: own, module };
  }
}

// What each import of a module names: a module of a realm, or what the browser
// records for a package's. It depends on nothing but the module's IR, which a
// process keeps for longer than any graph.
function loadsOf(
  ir: ModuleIR,
  iconsURL: string,
): (RealmResourceIdentifier | string[])[] {
  let known = knownLoads.get(ir);
  if (known?.iconsURL !== iconsURL) {
    known = {
      iconsURL,
      loads: ir.loads.map(
        (specifier) =>
          realmModule(specifier, ir) ?? packageModules(specifier, iconsURL),
      ),
    };
    knownLoads.set(ir, known);
  }
  return known.loads;
}

const knownLoads = new WeakMap<
  ModuleIR,
  { iconsURL: string; loads: (RealmResourceIdentifier | string[])[] }
>();

// What `make` gives for a key, made once unless it rejects.
function remember<T>(
  made: Map<string, Promise<T>>,
  key: string,
  make: () => Promise<T>,
): Promise<T> {
  let value = made.get(key);
  if (!value) {
    value = make();
    made.set(key, value);
    value.catch(() => made.delete(key));
  }
  return value;
}

// Every reference that decides what a class is.
function referencesOf({ extends: parent, icon, fields }: ClassIR): Ref[] {
  return [
    parent,
    ...(icon && 'kind' in icon ? [icon] : []),
    ...fields.flatMap(({ type, options: { computeVia } }) => [
      type,
      ...(computeVia && 'with' in computeVia
        ? [
            ...Object.values(computeVia.with),
            ...(computeVia.as ? [computeVia.as] : []),
          ]
        : []),
    ]),
  ].filter((reference) => reference.kind !== 'unread');
}

// Where each `computeVia` written in JavaScript is in the module's source.
function javaScriptBodiesOf({ fields }: ClassIR): Span[] {
  return fields.flatMap(({ options: { computeVia } }) =>
    computeVia && 'reason' in computeVia && computeVia.reason === 'js-compute'
      ? [computeVia.span]
      : [],
  );
}

const ICONS = '@cardstack/boxel-icons/';

// What the browser records for a specifier that names a package or a module the
// host provides: what the host's virtual network resolves it to
// (`packages/host/app/services/network.ts` and `lib/externals.ts`). An icon is
// served compiled, as a module that is one template, so what that imports is
// recorded with it.
function packageModules(specifier: string, iconsURL: string): string[] {
  if (specifier.startsWith('@cardstack/boxel-ui/')) {
    return [trimExecutableExtension(rri(specifier))];
  }
  if (specifier.startsWith(ICONS)) {
    let icon = `${iconsURL}/${ICONS}v1/icons/${specifier.slice(ICONS.length)}`;
    return [
      trimExecutableExtension(rri(icon)),
      ...TEMPLATE_EXPRESSION_MODULES.map(packageURL),
    ];
  }
  return [packageURL(specifier)];
}

function packageURL(specifier: string): string {
  return trimExecutableExtension(
    rri(new URL(specifier, PACKAGES_FAKE_ORIGIN).href),
  );
}

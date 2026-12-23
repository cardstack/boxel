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
import { PACKAGES_FAKE_ORIGIN } from '../host-package-names.ts';
import { TEMPLATE_EXPRESSION_MODULES } from '../module-ir/loads.ts';
import type { ClassIR, ModuleIR, Ref } from '../module-ir/types.ts';
import { rri, type RealmResourceIdentifier } from '../realm-identifiers.ts';
import type { LooseCardResource } from '../resource-types.ts';
import { isBundledModule } from './bundled-modules.ts';
import { readStoredFields, type CardContext } from './stored-fields.ts';

export interface ModuleGraphContext extends Pick<
  ResolverContext,
  'lookupModuleIR' | 'lookupIconModuleIR'
> {
  // Where the host's icon modules are served, without a trailing slash.
  iconsURL: string;
}

export interface CardSource extends CardContext {
  // The card's own resource, as its file holds it.
  resource: LooseCardResource;
}

// A link target that a formula or a searchable route read.
export interface LinkedRead {
  // The target's canonical identifier, as `CardContext.id` is, or a linked
  // file's own.
  id: string;
  kind: 'card' | 'file';
  // What the target's file holds. Absent for a linked file, and for a card
  // that couldn't be read: the link is broken.
  resource?: LooseCardResource;
}

export interface CardDeps {
  // The index edge: a change to any of these re-indexes the card. Modules have
  // no extension, and cards end in `.json`.
  deps: string[];
  // The render edge's modules: a change to any of these re-renders the card's
  // HTML.
  renderEdgeModules: string[];
}

// The rules a tab writes a search doc by. The browser records it as a
// dependency of every card.
const SEARCHABLE_MODULE = '@cardstack/base/searchable';

// Computes what a card's row depends on, given every link target the row's
// values were read from. A target of a query field is never among them.
export async function computeCardDeps(
  card: CardSource,
  reads: readonly LinkedRead[],
  graph: ModuleGraph,
): Promise<CardDeps> {
  let sources = [card];
  let targets = new Set<string>();
  for (let { id, kind, resource } of reads) {
    let target = id.replace(/\.json$/, '');
    if (kind === 'file') {
      targets.add(id);
    } else if (target !== card.id) {
      targets.add(`${target}.json`);
      if (resource) {
        sources.push({ ...card, id: rri(target), resource });
      }
    }
  }
  let schema = await schemaModulesOf(sources, graph);
  return {
    deps: [...new Set([...schema, SEARCHABLE_MODULE, ...targets])].sort(),
    renderEdgeModules: [...(await graph.importedModules(schema))].sort(),
  };
}

// Every module that the types of the given cards import, directly or not. For
// a card and all the cards it links to, read or not, this is the
// `staticImportGraph` that `compareIndexResults` takes.
export async function staticImportGraph(
  cards: readonly CardSource[],
  graph: ModuleGraph,
): Promise<Set<string>> {
  return await graph.importedModules(await schemaModulesOf(cards, graph));
}

async function schemaModulesOf(
  cards: readonly CardSource[],
  graph: ModuleGraph,
): Promise<Set<string>> {
  let refs = await Promise.all(cards.map(typesUsedBy));
  return await graph.schemaModules(refs.flat());
}

// Every type a card's file names, and those of its compound fields, with each
// module as the file names it: one that only re-exports the type is part of
// what the card depends on.
async function typesUsedBy(card: CardSource): Promise<CodeRef[]> {
  let refs: CodeRef[] = [];
  await readStoredFields(card.resource, {
    ...card,
    async lookupDefinition(ref) {
      refs.push(ref);
      return await card.lookupDefinition(ref);
    },
  });
  return refs;
}

// Follows modules to the ones they depend on, through their IRs, and so
// without running any. It stops where the browser's dependencies do: at a
// module the host bundles, and at one no realm serves.
//
// It keeps what it finds, so the cards of one type share the work of their
// modules. It must not outlive the versions of the modules it read.
export class ModuleGraph {
  #context: ModuleGraphContext;
  #modules = new Map<string, Promise<{ id: string; ir?: ModuleIR }>>();
  #schemas = new Map<string, Promise<Set<string>>>();
  #imports = new Map<string, Promise<string[]>>();

  constructor(context: ModuleGraphContext) {
    this.#context = context;
  }

  // The modules that decide what the given types are: those that declare or
  // re-export each class it extends, the type of each field, and each helper a
  // formula names, and the same for each of those types. A linked type counts
  // as a field's type does. A module that doesn't exist is one too, since
  // creating it changes the type.
  async schemaModules(refs: Iterable<CodeRef>): Promise<Set<string>> {
    let schemas = [...refs].map((ref) => {
      // A `fieldOf` or `ancestorOf` type is one the named type's schema holds.
      while ('type' in ref) {
        ref = ref.card;
      }
      let key = `${canonical(ref.module)} ${ref.name}`;
      let schema = this.#schemas.get(key);
      if (!schema) {
        schema = this.#schemaOf(ref);
        this.#schemas.set(key, schema);
      }
      return schema;
    });
    return new Set((await Promise.all(schemas)).flatMap((s) => [...s]));
  }

  async #schemaOf(ref: {
    module: RealmResourceIdentifier;
    name: string;
  }): Promise<Set<string>> {
    let modules = new Set<string>();
    let classes = new ClassGraph({
      lookupModuleIR: async (identifier) => {
        let { id, ir } = await this.#module(identifier);
        modules.add(id);
        return ir ?? 'non-realm';
      },
      lookupIconModuleIR: this.#context.lookupIconModuleIR,
    });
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
    }
    return modules;
  }

  // The given modules and every one they import, directly or not, whatever the
  // import is for.
  async importedModules(modules: Iterable<string>): Promise<Set<string>> {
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
    let imports = this.#imports.get(identifier);
    if (!imports) {
      imports = this.#readImports(identifier);
      this.#imports.set(identifier, imports);
    }
    return imports;
  }

  async #readImports(identifier: string): Promise<string[]> {
    let { ir } = await this.#module(identifier);
    if (!ir) {
      return [];
    }
    let imports = await Promise.all(
      ir.loads.map(async (specifier) => {
        let module = realmModule(specifier, ir);
        return module
          ? [(await this.#module(module)).id]
          : packageModules(specifier, this.#context.iconsURL);
      }),
    );
    return imports.flat();
  }

  // A module's own spelling of its identifier, and its IR when it is one to
  // follow.
  #module(identifier: string): Promise<{ id: string; ir?: ModuleIR }> {
    let id = canonical(identifier);
    let module = this.#modules.get(id);
    if (!module) {
      module = this.#readModule(id);
      this.#modules.set(id, module);
    }
    return module;
  }

  async #readModule(id: RealmResourceIdentifier) {
    if (isBundledModule(id) || id.startsWith(PACKAGES_FAKE_ORIGIN)) {
      return { id };
    }
    let ir = await this.#context.lookupModuleIR(id);
    if (typeof ir === 'string') {
      return { id };
    }
    let own = moduleOf(ir);
    return isBundledModule(own) ? { id: own } : { id: own, ir };
  }
}

// Every reference that decides what a class is.
function referencesOf({ extends: parent, fields }: ClassIR): Ref[] {
  return [
    parent,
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

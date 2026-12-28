import type {
  ResolvedDefinition,
  ResolvedFieldDefinition,
} from '../definition-resolver/types.ts';
import { resolveRRIReference } from '../realm-identifiers.ts';
import { matchSearchableRoutes, routesForField } from '../searchable-routes.ts';
import { getSerializer } from '../serializers/index.ts';
import type {
  CardContext,
  StoredFields,
  StoredValue,
} from './stored-fields.ts';

// Builds a card's search doc by the rules of `packages/base/searchable.ts`,
// without loading the card's code. A change to those rules needs the same
// change here; the row-parity tests compare the two.

// A card, or a file, that the walk is in.
export interface WalkedCard {
  // Its canonical id, without `.json` for a card.
  id: string;
  stored: StoredFields;
}

// Where the walk gets what isn't in the definitions.
export interface SearchDocSource<Card extends WalkedCard> {
  lookupDefinition: CardContext['lookupDefinition'];
  // The value of a field of `stored`, which is the card itself or a compound
  // value in it. Undefined for a field that has none, and `omitted` for a
  // computed one that depends on a query's results. `path` is the field's path
  // in the doc, such as `items[0].total`.
  valueOf(
    card: Card,
    stored: StoredFields,
    name: string,
    path: string,
  ): Promise<StoredValue | 'omitted' | undefined>;
  // The target of a link that a route names, given its absolute reference, the
  // field that declares it and its path. Undefined when the link is broken.
  follow(
    reference: string,
    field: ResolvedFieldDefinition,
    path: string,
  ): Promise<Card | undefined>;
  // Called with the path of each link the doc holds only the reference of.
  leaveUnexpanded(path: string): void;
}

// How many computed values can nest, one computed inside another. Only a type
// that computes a value of its own type inside itself gets near it, and one
// that does so without end fails the browser's render too.
export const MAX_COMPUTED_DEPTH = 16;

// Where in the doc a value is.
interface Position<Card> {
  card: Card;
  // The searchable routes that lead on from here, rooted at the value's fields.
  routes: string[];
  // The values this one is inside of, nearest first.
  stack: { id: unknown; stored: StoredFields }[];
  // The value's path, with a dot after it, or empty for the indexed card.
  path: string;
  computedDepth: number;
}

// Routes come only from the indexed card's own `searchable` annotations. A
// card pulled in along one is written by the fields of the type its link
// declares, so a subtype's extra fields are left out, and so are those of a
// compound value. A link that no route names, or a broken one, is `{ id }`, and
// so is a card met again on the path to itself.
export async function buildSearchDoc<Card extends WalkedCard>(
  card: Card,
  source: SearchDocSource<Card>,
): Promise<Record<string, unknown>> {
  let { definition } = card.stored;
  return await writeValue(
    definition,
    card.stored,
    {
      card,
      routes: Object.entries(definition.fields).flatMap(([name, id]) =>
        routesForField(name, definition.fieldDefs[id].searchable),
      ),
      stack: [],
      path: '',
      computedDepth: 0,
    },
    source,
  );
}

// `declared` is the type whose fields are written. The value may be of a
// subtype, whose version of a field is the one read.
async function writeValue<Card extends WalkedCard>(
  declared: ResolvedDefinition,
  stored: StoredFields,
  at: Position<Card>,
  source: SearchDocSource<Card>,
): Promise<Record<string, unknown>> {
  let id = stored.isCard ? at.card.id : ownId(stored);
  if (
    at.stack.some(
      (outer) => outer.stored === stored || (id != null && outer.id === id),
    )
  ) {
    return { id };
  }
  let stack = [{ id, stored }, ...at.stack];
  // Fields are written side by side, so that the targets of independent links
  // load together.
  let entries = await settleBranches(
    Object.entries(declared.fields).map(
      async ([name, fieldId]): Promise<[string, unknown] | undefined> => {
        let field = declared.fieldDefs[fieldId];
        if (field.query) {
          return undefined;
        }
        if (name === 'id' && stored.isCard) {
          return [name, id];
        }
        let path = at.path + name;
        // The browser reads a stored link only from the card's data, which
        // never holds one that the subtype computes.
        let own = stored.definition.fieldDefs[stored.definition.fields[name]];
        if (
          (field.type === 'linksTo' || field.type === 'linksToMany') &&
          !field.isComputed &&
          own?.isComputed
        ) {
          return [name, null];
        }
        // A subtype can give a declared stored field a value that depends on a
        // query's results. It is left out like any other such value, where the
        // browser, which looks for one only by the declared field, writes it.
        let value = await source.valueOf(at.card, stored, name, path);
        if (value === 'omitted') {
          return undefined;
        }
        let { matched, tails } = matchSearchableRoutes(at.routes, name);
        let written = await writeField(
          field,
          value,
          stored,
          matched,
          {
            card: at.card,
            routes: tails,
            stack,
            path,
            computedDepth: at.computedDepth + (field.isComputed ? 1 : 0),
          },
          source,
        );
        return written === undefined ? undefined : [name, written];
      },
    ),
  );
  return Object.fromEntries(entries.filter((entry) => entry !== undefined));
}

// `at.path` is the field's own path, without a dot after it.
async function writeField<Card extends WalkedCard>(
  field: ResolvedFieldDefinition,
  value: StoredValue | undefined,
  owner: StoredFields,
  matched: boolean,
  at: Position<Card>,
  source: SearchDocSource<Card>,
): Promise<unknown> {
  let compound = async (item: StoredFields, path: string) => {
    if (at.computedDepth > MAX_COMPUTED_DEPTH) {
      throw new Error(`computed field '${path}' computes values without end`);
    }
    return await writeValue(
      await source.lookupDefinition(field.fieldOrCard),
      item,
      { ...at, path: `${path}.` },
      source,
    );
  };
  let link = async (reference: string, path: string) => {
    let absolute = resolveRRIReference(reference, owner.base);
    let target = matched
      ? await source.follow(absolute, field, path)
      : undefined;
    if (!target) {
      source.leaveUnexpanded(path);
      return { id: absolute };
    }
    return await writeValue(
      await source.lookupDefinition(field.fieldOrCard),
      target.stored,
      { ...at, card: target, path: `${path}.` },
      source,
    );
  };
  switch (field.type) {
    case 'contains':
      if (field.isPrimitive) {
        return queryableValue(
          field,
          value?.kind === 'primitive' ? value.value : undefined,
          at.stack,
        );
      }
      return value?.kind === 'compound'
        ? await compound(value.value, at.path)
        : null;
    case 'containsMany': {
      let items =
        value?.kind === 'primitives'
          ? (value.values ?? [])
              .filter((item) => item != null)
              .map((item) => queryableValue(field, item, at.stack))
              .filter((item) => item != null)
          : value?.kind === 'compounds'
            ? await settleBranches(
                (value.values ?? []).map((item, i) =>
                  compound(item, `${at.path}[${i}]`),
                ),
              )
            : [];
      return items.length > 0 ? items : null;
    }
    case 'linksTo':
      return value?.kind === 'link' && value.reference !== null
        ? await link(value.reference, at.path)
        : null;
    case 'linksToMany': {
      // The doc has no entry for an empty slot, so a path counts only the rest.
      let references =
        value?.kind === 'links'
          ? value.references.filter((reference) => reference !== null)
          : [];
      return references.length > 0
        ? await settleBranches(
            references.map((reference, i) =>
              link(reference, `${at.path}[${i}]`),
            ),
          )
        : null;
    }
  }
}

// What the branches give, once every one has ended. A branch that fails leaves
// none of the others running, since those could query the snapshot after its
// connection is released.
export async function settleBranches<T>(branches: Promise<T>[]): Promise<T[]> {
  await Promise.allSettled(branches);
  return await Promise.all(branches);
}

function queryableValue(
  { serializerName }: ResolvedFieldDefinition,
  value: unknown,
  // A relative code ref resolves against the nearest of these that has an id.
  stack: { id: unknown }[],
): unknown {
  return serializerName
    ? getSerializer(serializerName).queryableValue(value, stack as any[])
    : value;
}

// The value of an `id` field that a compound value's own type declares.
function ownId({ values }: StoredFields): unknown {
  let id = values.get('id');
  return id?.kind === 'primitive' ? id.value : undefined;
}

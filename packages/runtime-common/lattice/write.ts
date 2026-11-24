// What Lattice does when a card is written.
//
// A refresh queries the index. If the written card's row waited for its
// render-based index pass, the refresh would wait too. So the stored fields a
// write changed are put into the card's index row as soon as the write is
// durable, in one small index commit for the whole write.
//
// This runs after the write has answered for its bytes and never delays it. A
// failure here is logged and dropped: the write succeeded, and its own index
// pass builds the row either way.

import { isEqual } from 'lodash-es';
import type { Definition } from '../definitions.ts';
import type {
  PatchRowsOptions,
  PatchRowsResult,
  RowPatch,
} from '../index-writer.ts';
import { resolveRuleType, ruleTypeRef } from './rules.ts';
import {
  relationshipName,
  storedValues,
  type CardFields,
  type ChangedFields,
} from './stored-values.ts';
import {
  removeOwners,
  storeValues,
  type FilledValue,
  type Run,
} from './watches.ts';

// One card file a write changed.
export interface WrittenCard {
  // The card's file URL, which is the URL its index row is keyed by.
  url: string;
  // The file's path in the realm, as `realm_file_meta` spells it.
  path: string;
  kind: 'create' | 'update' | 'delete';
  // The card's type, as `<module>/<name>`. Undefined when the document does
  // not name one this can resolve.
  type: string | undefined;
  changed: ChangedFields;
  // The fields of the document the write left. Empty for a delete.
  fields: CardFields;
  // The content hash and modification time of the file the write left.
  contentHash?: string;
  lastModified?: number;
}

function cardData(text: string | undefined): any {
  if (text === undefined) {
    return undefined;
  }
  try {
    let data = JSON.parse(text)?.data;
    return data !== null && typeof data === 'object' && !Array.isArray(data)
      ? data
      : undefined;
  } catch {
    return undefined;
  }
}

function plainObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function fieldsOf(data: any): Required<CardFields> {
  return {
    attributes: plainObject(data?.attributes),
    relationships: plainObject(data?.relationships),
  };
}

// The top-level attribute and relationship names whose values differ between
// the stored and the new document. A create has no stored document, so every
// field it carries is changed. A delete has no new one, so every stored field
// is.
export function changedFields(
  stored: CardFields | undefined,
  next: CardFields | undefined,
): ChangedFields {
  let before = fieldsOf(stored);
  let after = fieldsOf(next);
  let attributes = [
    ...new Set([
      ...Object.keys(before.attributes),
      ...Object.keys(after.attributes),
    ]),
  ].filter((name) => !isEqual(before.attributes[name], after.attributes[name]));

  // A link to many cards is stored one key a card (`friends.0`, `friends.1`),
  // so a relationship is compared as everything under its name.
  let grouped = (relationships: Record<string, unknown>) => {
    let groups = new Map<string, Record<string, unknown>>();
    for (let [key, value] of Object.entries(relationships)) {
      let name = relationshipName(key);
      let group = groups.get(name) ?? {};
      group[key] = value;
      groups.set(name, group);
    }
    return groups;
  };
  let beforeLinks = grouped(before.relationships);
  let afterLinks = grouped(after.relationships);
  let relationships = [
    ...new Set([...beforeLinks.keys(), ...afterLinks.keys()]),
  ].filter((name) => !isEqual(beforeLinks.get(name), afterLinks.get(name)));
  return { attributes: attributes.sort(), relationships: relationships.sort() };
}

// Collects the cards a write changes while it is being committed. The stored
// document is handed over before the write replaces or removes it, because
// that is the last moment it can be read.
export class WriteCapture {
  #cards: WrittenCard[] = [];

  wrote(args: {
    url: string;
    path: string;
    stored: string | undefined;
    next: string;
    contentHash: string;
  }): void {
    let next = cardData(args.next);
    if (!next) {
      return;
    }
    let stored = cardData(args.stored);
    let changed = changedFields(stored, next);
    if (changed.attributes.length + changed.relationships.length === 0) {
      return;
    }
    this.#cards.push({
      url: args.url,
      path: args.path,
      kind: stored ? 'update' : 'create',
      type: resolveRuleType(next.meta?.adoptsFrom, args.url),
      changed,
      fields: fieldsOf(next),
      contentHash: args.contentHash,
    });
  }

  removed(args: {
    url: string;
    path: string;
    stored: string | undefined;
  }): void {
    let stored = cardData(args.stored);
    if (!stored) {
      return;
    }
    this.#cards.push({
      url: args.url,
      path: args.path,
      kind: 'delete',
      type: resolveRuleType(stored.meta?.adoptsFrom, args.url),
      changed: changedFields(stored, undefined),
      fields: {},
    });
  }

  // The cards captured, with the modification time each file was left with.
  cards(results: { path: string; lastModified: number }[]): WrittenCard[] {
    let modified = new Map(results.map((r) => [r.path, r.lastModified]));
    return this.#cards.map((card) => ({
      ...card,
      ...(modified.has(card.path)
        ? { lastModified: modified.get(card.path) }
        : {}),
    }));
  }
}

// What happened to one written card, for the steps that match it against the
// rules that read its type.
export interface CardWriteOutcome {
  url: string;
  kind: WrittenCard['kind'];
  type: string | undefined;
  changedPaths: string[];
  // The changed fields as the index row held them before this write's patch.
  // Empty when the card had no row.
  oldValues: Record<string, unknown>;
  // The changed fields this could give a search-doc form, in that form.
  newValues: Record<string, unknown>;
  // The changed fields that were not patched, which the pass fills.
  leftOut: { field: string; reason: string }[];
  // What the patch did to the card's row:
  //  - patched: the row now holds `newValues`;
  //  - unchanged: it held them already, or there was nothing to patch;
  //  - superseded: a later write to the card is durable, so this one's values
  //    were not written;
  //  - missing: the card has no row yet and its first index pass builds it;
  //  - errored: the row records a failed index pass and was left alone.
  row: PatchRowsResult['rows'][number]['outcome'];
}

export interface WriteOutcome {
  // The generation the patch committed under, or the realm's current one when
  // it changed no row.
  generation: number;
  committed: boolean;
  cards: CardWriteOutcome[];
}

// What Lattice needs of the realm it runs in.
export interface LatticeHost {
  realmURL: string;
  lookupDefinition(ref: {
    module: string;
    name: string;
  }): Promise<Definition | undefined>;
  patchRows(
    patches: RowPatch[],
    opts?: PatchRowsOptions,
  ): Promise<PatchRowsResult>;
  // Runs a statement on the realm's database, outside any transaction.
  // Undefined where the database has no table for filled values.
  run: Run | undefined;
  // Tells this replica and the others that index rows moved.
  broadcast(): Promise<void>;
  logError(message: string, error: unknown): void;
}

export class Lattice {
  #host: LatticeHost;
  #settling = new Set<Promise<WriteOutcome | undefined>>();
  // Called with each write's outcome. Nothing in the realm consumes an
  // outcome yet.
  observer: ((outcome: WriteOutcome) => void) | undefined;

  constructor(host: LatticeHost) {
    this.#host = host;
  }

  // Starts `onWrite` without waiting for it, and keeps hold of it so
  // `settled()` can. Never rejects.
  start(cards: WrittenCard[]): Promise<WriteOutcome | undefined> {
    let run = this.onWrite(cards).then(
      (outcome) => {
        this.observer?.(outcome);
        return outcome;
      },
      (error: unknown) => {
        this.#host.logError(
          `Lattice could not patch the index rows of ${cards.map((c) => c.url).join(', ')} in ${this.#host.realmURL}; their index pass will build them`,
          error,
        );
        return undefined;
      },
    );
    this.#settling.add(run);
    void run.finally(() => this.#settling.delete(run));
    return run;
  }

  // Resolves once every write started so far has been handled.
  async settled(): Promise<void> {
    while (this.#settling.size > 0) {
      await Promise.all([...this.#settling]);
    }
  }

  // Keeps values rules have filled, and puts them into their owners' index
  // rows, in one commit. A value older than the one already kept for its
  // field is dropped. The owners are left out of the commit's visited URLs:
  // a pass in flight has nothing to re-read, and carries the values forward
  // from where they are kept when it promotes the owner's row.
  async storeFilled(
    values: FilledValue[],
  ): Promise<{ stored: FilledValue[]; result: PatchRowsResult }> {
    let stored: FilledValue[] = [];
    let result = await this.#host.patchRows([], {
      prepare: async (run) => {
        stored = await storeValues(run, this.#host.realmURL, values);
        let byOwner = new Map<string, Record<string, unknown>>();
        for (let value of stored) {
          let fields = byOwner.get(value.ownerUrl) ?? {};
          fields[value.field] = value.value ?? null;
          byOwner.set(value.ownerUrl, fields);
        }
        return [...byOwner].map(([url, fields]) => ({
          url,
          searchDoc: fields,
          attributes: fields,
          readBack: Object.keys(fields),
          visited: false as const,
        }));
      },
    });
    if (result.committed) {
      await this.#host.broadcast();
    }
    return { stored, result };
  }

  // Puts the stored fields a write changed into its cards' index rows, as one
  // commit, then announces it.
  async onWrite(cards: WrittenCard[]): Promise<WriteOutcome> {
    let definitions = new Map<string, Promise<Definition | undefined>>();
    let definitionOf = (type: string | undefined) => {
      if (type === undefined) {
        return Promise.resolve(undefined);
      }
      let held = definitions.get(type);
      if (!held) {
        held = this.#host
          .lookupDefinition(ruleTypeRef(type))
          .catch(() => undefined);
        definitions.set(type, held);
      }
      return held;
    };

    let built = await Promise.all(
      cards.map(async (card) => {
        let changedPaths = [
          ...card.changed.attributes,
          ...card.changed.relationships,
        ];
        if (card.kind === 'delete') {
          // Nothing is written to a deleted card's row: its pass removes it.
          // The row is still read, for what it held.
          return {
            card,
            changedPaths,
            values: undefined,
            patch: { url: card.url, readBack: changedPaths } as RowPatch,
          };
        }
        let values = storedValues(
          await definitionOf(card.type),
          card.fields,
          card.changed,
          card.url.replace(/\.json$/, ''),
        );
        let patch: RowPatch = {
          url: card.url,
          readBack: changedPaths,
          searchDoc: values.searchDoc,
          attributes: values.attributes,
          relationships: values.relationships,
          ...(card.lastModified !== undefined
            ? { lastModified: card.lastModified }
            : {}),
          ...(card.contentHash !== undefined
            ? { source: { path: card.path, contentHash: card.contentHash } }
            : {}),
        };
        return { card, changedPaths, values, patch };
      }),
    );

    let result = await this.#host.patchRows(built.map((b) => b.patch));
    // A deleted card owns nothing, so what was kept for its fields goes.
    if (this.#host.run) {
      await removeOwners(
        this.#host.run,
        cards.filter((card) => card.kind === 'delete').map((card) => card.url),
      );
    }
    if (result.committed) {
      // The index writer sends nothing itself, so this is what makes the
      // other replicas drop what they cached of the patched rows.
      await this.#host.broadcast();
    }
    let rows = new Map(result.rows.map((row) => [row.url, row]));
    return {
      generation: result.generation,
      committed: result.committed,
      cards: built.map(({ card, changedPaths, values }) => {
        let row = rows.get(card.url);
        return {
          url: card.url,
          kind: card.kind,
          type: card.type,
          changedPaths,
          oldValues: row?.old ?? {},
          newValues: values?.searchDoc ?? {},
          leftOut: values?.leftOut ?? [],
          row: row?.outcome ?? 'missing',
        };
      }),
    };
  }
}

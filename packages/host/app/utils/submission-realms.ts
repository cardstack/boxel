import {
  SupportedMimeType,
  baseRealm,
  extractRelationshipIds,
  rri,
  trimExecutableExtension,
  type Loader,
  type Relationship,
} from '@cardstack/runtime-common';

import type NetworkService from '../services/network';
import type RealmService from '../services/realm';

// The most realms a submission names for the bot's command, which is the
// most `/_run-command` and `prepareRunCommand` accept.
export const MAX_SUBMISSION_REALMS = 32;

// Cards past this many are left unread, so a listing linked into a large
// graph can't stall the submission.
const MAX_CARDS_WALKED = 500;

const LINKED_FIELDS = ['specs', 'skills', 'examples', 'supportingCards'];

// The realms other than the listing's own that the bot's
// `collect-submission-files` command reads when it gathers a listing's
// files. That command holds a session only for the listing's realm and the
// realms its trigger names, so the submitter's tab, which can already read
// all of them, names them. The command also strips these realms' URLs from
// its files' paths in the PR, so a public realm is named too, though it
// needs no session.
//
// It reads the listing's specs, skills, examples and supporting cards, every
// card those link to in turn, the modules they adopt from or a spec points
// at, and every module those modules import, transitively, so a module that
// only another module imports, from a realm no card adopts from, is named
// too. A card's realm answers the card's dependencies from its index, which
// hold the whole import graph of every module the card's indexing loaded.
// A module no such answer reaches, such as one only a spec points at, has
// its imports walked by the tab's loader, the walk the index records a
// module's own dependencies with. Realms the submitter's tab doesn't know
// are left out, and so is the base realm, whose modules a submission never
// copies.
export async function realmsASubmissionReads(
  listingId: string,
  {
    network,
    realm,
    loader,
  }: { network: NetworkService; realm: RealmService; loader: Loader },
): Promise<string[]> {
  let listingRealm = await realm.findRealmURLOf(listingId);
  let realms = new Set<string>();
  let noteRealmOf = async (url: string) => {
    if (baseRealm.inRealm(rri(url))) {
      return;
    }
    let realmURL = await realm.findRealmURLOf(url);
    if (
      realmURL &&
      realmURL !== listingRealm &&
      !baseRealm.inRealm(rri(realmURL))
    ) {
      realms.add(realmURL);
    }
  };

  let listingDoc = await fetchCardDoc(network, listingId);
  if (!listingDoc) {
    return [];
  }
  let queue: string[] = [];
  for (let [name, relationship] of Object.entries(
    listingDoc.data.relationships ?? {},
  )) {
    let fieldName = name.split('.')[0];
    if (LINKED_FIELDS.includes(fieldName)) {
      queue.push(
        ...relatedIds(relationship, listingDoc.data.id ?? listingId, network),
      );
    }
  }

  let visited = new Set<string>();
  let modules = new Set<string>();
  // Every URL an index answer names, without its executable extension, as a
  // module is named with or without one. A module among them arrives with
  // its whole import graph, so the loader has nothing left to walk for it.
  let reached = new Set<string>();
  while (queue.length > 0 && visited.size < MAX_CARDS_WALKED) {
    let id = queue.shift()!;
    if (visited.has(id) || baseRealm.inRealm(rri(id))) {
      continue;
    }
    visited.add(id);
    let [deps, doc] = await Promise.all([
      indexedDependencies(network, realm, id),
      fetchCardDoc(network, id),
      noteRealmOf(id),
    ]);
    for (let dep of deps) {
      reached.add(trimExecutableExtension(dep));
      await noteRealmOf(dep);
    }
    if (!doc) {
      continue;
    }
    let baseUrl = doc.data.id ?? id;
    for (let module of modulesOf(doc)) {
      let moduleURL: string;
      try {
        moduleURL = network.virtualNetwork.resolveURL(module, baseUrl).href;
      } catch {
        // A module specifier no realm serves names no realm.
        continue;
      }
      await noteRealmOf(moduleURL);
      modules.add(moduleURL);
    }
    for (let relationship of Object.values(doc.data.relationships ?? {})) {
      for (let relatedId of relatedIds(relationship, baseUrl, network)) {
        if (!visited.has(relatedId)) {
          queue.push(relatedId);
        }
      }
    }
  }

  // A walk reaches a module's whole import graph, so a module an index
  // answer or an earlier walk reached is skipped.
  for (let module of modules) {
    let key = trimExecutableExtension(module);
    if (reached.has(key) || baseRealm.inRealm(rri(module))) {
      continue;
    }
    reached.add(key);
    // For a module the tab can't load, the loader answers with the imports it
    // knows of, and the walk names what those reach.
    let imported: string[];
    try {
      imported = await loader.getConsumedModules(module);
    } catch {
      // An identifier the virtual network can't resolve leaves the walk with
      // nothing to name.
      continue;
    }
    for (let id of imported) {
      let href: string;
      try {
        href = network.virtualNetwork.toURLHref(id);
      } catch {
        // A module specifier no realm serves names no realm.
        continue;
      }
      reached.add(trimExecutableExtension(href));
      await noteRealmOf(href);
    }
  }
  return [...realms].sort().slice(0, MAX_SUBMISSION_REALMS);
}

interface CardDoc {
  data: {
    id?: string;
    attributes?: Record<string, unknown>;
    relationships?: Record<string, Relationship | Relationship[]>;
    meta?: { adoptsFrom?: { module?: unknown } };
  };
}

// The URLs the card's realm indexed the card as depending on, as fetchable
// URLs: the modules its indexing loaded with everything they import, and the
// cards and files it linked to. A realm that doesn't answer leaves the
// card's modules to the loader.
async function indexedDependencies(
  network: NetworkService,
  realm: RealmService,
  id: string,
): Promise<string[]> {
  try {
    let realmURL = await realm.findRealmURLOf(id);
    if (!realmURL) {
      return [];
    }
    let endpoint = new URL('_dependencies', realmURL);
    endpoint.searchParams.set('url', id);
    let response = await network.authedFetch(endpoint.href, {
      headers: { Accept: SupportedMimeType.JSONAPI },
    });
    if (!response.ok) {
      return [];
    }
    let doc = (await response.json()) as {
      data?: { attributes?: { dependencies?: unknown } }[];
    };
    let deps: string[] = [];
    for (let entry of doc?.data ?? []) {
      let dependencies = entry.attributes?.dependencies;
      if (!Array.isArray(dependencies)) {
        continue;
      }
      for (let dep of dependencies) {
        if (typeof dep !== 'string') {
          continue;
        }
        try {
          deps.push(network.virtualNetwork.toURLHref(dep));
        } catch {
          // A dependency no realm serves names no realm.
        }
      }
    }
    return deps;
  } catch {
    return [];
  }
}

async function fetchCardDoc(
  network: NetworkService,
  id: string,
): Promise<CardDoc | undefined> {
  try {
    let response = await network.authedFetch(id, {
      headers: { Accept: SupportedMimeType.CardJson },
    });
    if (!response.ok) {
      return undefined;
    }
    let doc = (await response.json()) as CardDoc;
    return doc?.data ? doc : undefined;
  } catch {
    return undefined;
  }
}

function relatedIds(
  relationship: Relationship | Relationship[],
  baseUrl: string,
  network: NetworkService,
): string[] {
  let ids: string[] = [];
  for (let one of Array.isArray(relationship) ? relationship : [relationship]) {
    ids.push(...extractRelationshipIds(one, baseUrl, network.virtualNetwork));
    let self = one.links?.self;
    if (typeof self === 'string') {
      try {
        ids.push(network.virtualNetwork.resolveURL(self, baseUrl).href);
      } catch {
        // A link no realm serves leads nowhere to read.
      }
    }
  }
  return ids;
}

function modulesOf(doc: CardDoc): string[] {
  let modules: string[] = [];
  let adoptsFrom = doc.data.meta?.adoptsFrom?.module;
  if (typeof adoptsFrom === 'string') {
    modules.push(adoptsFrom);
  }
  let ref = doc.data.attributes?.ref as { module?: unknown } | undefined;
  if (typeof ref?.module === 'string') {
    modules.push(ref.module);
  }
  return modules;
}

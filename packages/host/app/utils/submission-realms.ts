import {
  SupportedMimeType,
  baseRealm,
  extractRelationshipIds,
  rri,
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
// all of them, names them.
//
// It reads the listing's specs, skills, examples and supporting cards, every
// card those link to in turn, and the modules they adopt from or a spec
// points at. Realms the submitter's tab doesn't know, and public realms such
// as the base realm and the catalog, are left out: neither needs a session
// the submitter holds.
export async function realmsASubmissionReads(
  listingId: string,
  { network, realm }: { network: NetworkService; realm: RealmService },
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
  while (queue.length > 0 && visited.size < MAX_CARDS_WALKED) {
    let id = queue.shift()!;
    if (visited.has(id) || baseRealm.inRealm(rri(id))) {
      continue;
    }
    visited.add(id);
    await noteRealmOf(id);
    let doc = await fetchCardDoc(network, id);
    if (!doc) {
      continue;
    }
    let baseUrl = doc.data.id ?? id;
    for (let module of modulesOf(doc)) {
      try {
        await noteRealmOf(
          network.virtualNetwork.resolveURL(module, baseUrl).href,
        );
      } catch {
        // A module specifier no realm serves names no realm.
      }
    }
    for (let relationship of Object.values(doc.data.relationships ?? {})) {
      for (let relatedId of relatedIds(relationship, baseUrl, network)) {
        if (!visited.has(relatedId)) {
          queue.push(relatedId);
        }
      }
    }
  }
  let privateRealms: string[] = [];
  for (let realmURL of [...realms].sort()) {
    try {
      await realm.ensureRealmMeta(realmURL);
    } catch {
      // A realm whose info doesn't load is kept: it may still be private.
    }
    if (!realm.isPublic(realmURL)) {
      privateRealms.push(realmURL);
    }
  }
  return privateRealms.slice(0, MAX_SUBMISSION_REALMS);
}

interface CardDoc {
  data: {
    id?: string;
    attributes?: Record<string, unknown>;
    relationships?: Record<string, Relationship | Relationship[]>;
    meta?: { adoptsFrom?: { module?: unknown } };
  };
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

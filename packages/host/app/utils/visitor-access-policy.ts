import { isEqual } from 'lodash-es';

import { realmPolicyRef } from '@cardstack/runtime-common';
import {
  isVisitorRule,
  type VisitorAccessRule,
} from '@cardstack/runtime-common/visitor-rules';

import type CardService from '@cardstack/host/services/card-service';

// Writes the policy rules the Host URLs wizard makes a realm's home page public
// with, in place of the ones it wrote before (`isVisitorRule`).

// Where the wizard puts a realm's policy card when the realm names none.
const NEW_POLICY_CARD_PATH = 'policy';

interface PolicyDocument {
  data: {
    attributes?: { rules?: unknown[] } & Record<string, unknown>;
  } & Record<string, unknown>;
}

interface PolicyCardSource {
  // The URL the card's source is stored at, with `.json`.
  url: string;
  doc: PolicyDocument;
  rules: unknown[];
}

function sourceURL(cardId: string): string {
  return cardId.endsWith('.json') ? cardId : `${cardId}.json`;
}

async function readPolicyCard(
  cardService: CardService,
  cardId: string,
): Promise<PolicyCardSource> {
  let url = sourceURL(cardId);
  let { status, content } = await cardService.getSource(new URL(url));
  if (status !== 200) {
    throw new Error(`Could not read the policy card ${cardId}: ${status}`);
  }
  let doc = JSON.parse(content) as PolicyDocument;
  let rules = doc.data?.attributes?.rules;
  return { url, doc, rules: Array.isArray(rules) ? rules : [] };
}

// Replaces the wizard's rules in the realm's policy with `rules`, and leaves
// every other rule as it is. With no policy card, creates one at
// `NEW_POLICY_CARD_PATH` and points the realm's `realm.json` at it. Returns
// the policy card's URL.
export async function writeVisitorRules(
  cardService: CardService,
  {
    realmURL,
    policyCard,
    rules,
  }: {
    realmURL: string;
    // The card the realm's policy pointer names, which must be in this realm.
    policyCard: string | undefined;
    rules: VisitorAccessRule[];
  },
): Promise<string> {
  if (policyCard) {
    let source = await readPolicyCard(cardService, policyCard);
    let kept = source.rules.filter((rule) => !isVisitorRule(rule));
    let next = [...kept, ...rules];
    if (isEqual(next, source.rules)) {
      return policyCard;
    }
    source.doc.data.attributes = { ...source.doc.data.attributes, rules: next };
    await cardService.saveSource(
      new URL(source.url),
      JSON.stringify(source.doc, null, 2),
      'editor',
    );
    return policyCard;
  }
  let settingsURL = new URL('realm.json', realmURL);
  let settings = await cardService.getSource(settingsURL);
  if (settings.status !== 200) {
    throw new Error(`Could not read the realm's settings: ${settings.status}`);
  }
  let doc = JSON.parse(settings.content) as PolicyDocument;
  // Pointing the realm at a new card would put the rules in this one out of
  // force.
  if (doc.data.attributes?.policy) {
    throw new Error(
      'Someone gave this workspace a policy card after you opened this dialog. Close it and open it again.',
    );
  }
  let cardURL = new URL(`${NEW_POLICY_CARD_PATH}.json`, realmURL);
  let existing = await cardService.getSource(cardURL);
  if (existing.status !== 404) {
    throw new Error(
      `The realm names no policy card, and ${NEW_POLICY_CARD_PATH}.json is already taken. Name a policy card in the realm's settings first.`,
    );
  }
  await cardService.saveSource(
    cardURL,
    JSON.stringify(
      {
        data: {
          type: 'card',
          attributes: { rules },
          meta: { adoptsFrom: realmPolicyRef },
        },
      },
      null,
      2,
    ),
    'create-file',
  );
  let created = new URL(NEW_POLICY_CARD_PATH, realmURL).href;
  doc.data.attributes = { ...doc.data.attributes, policy: created };
  await cardService.saveSource(
    settingsURL,
    JSON.stringify(doc, null, 2),
    'editor',
  );
  return created;
}

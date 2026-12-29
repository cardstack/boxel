import { isEqual } from 'lodash-es';

import { realmPolicyRef } from '@cardstack/runtime-common';
import type { VisitorAccessRule } from '@cardstack/runtime-common/realm-operations';

import type CardService from '@cardstack/host/services/card-service';

// Writes the policy rules the Host URLs wizard opens a realm to visitors who
// aren't signed in with, and finds the ones it wrote before.
//
// The wizard marks each rule it writes with `source: VISITOR_RULE_SOURCE`. A
// rule is the wizard's when it carries that mark and still has the one form
// the wizard writes: a type, some paths, and only `read`, `query` or
// `readSource` grants, each with either exactly the condition that admits a
// visitor who isn't signed in or no condition, and nothing else. The wizard
// writes each grant in both forms, so a signed-in user who isn't a member of
// the realm sees what a visitor who isn't signed in sees. A rule without the
// mark, or one someone has changed in any other way, is theirs, and the wizard
// leaves it alone.

const ANONYMOUS_VISITOR = 'actor() == "anonymous"';

const VISITOR_RULE_SOURCE = 'host-urls-dialog' as const;

// Where the wizard puts a realm's policy card when the realm names none.
const NEW_POLICY_CARD_PATH = 'policy';

interface PolicyDocument {
  data: {
    attributes?: { rules?: unknown[] } & Record<string, unknown>;
  } & Record<string, unknown>;
}

// A predicate is stored either as its source or as `{ bxl, snapshot }`.
function predicateSource(where: unknown): string | undefined {
  if (typeof where === 'string') {
    return where;
  }
  if (where && typeof where === 'object' && 'bxl' in where) {
    let bxl = (where as { bxl: unknown }).bxl;
    return typeof bxl === 'string' ? bxl : undefined;
  }
  return undefined;
}

function isUnset(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function isVisitorRule(rule: unknown): boolean {
  if (!rule || typeof rule !== 'object') {
    return false;
  }
  let { targetType, paths, grants, source, ...rest } = rule as Record<
    string,
    unknown
  >;
  if (
    source !== VISITOR_RULE_SOURCE ||
    Object.values(rest).some((value) => !isUnset(value))
  ) {
    return false;
  }
  if (
    !targetType ||
    typeof targetType !== 'object' ||
    !Array.isArray(paths) ||
    paths.length === 0 ||
    !Array.isArray(grants) ||
    grants.length === 0
  ) {
    return false;
  }
  return grants.every((grant) => {
    if (!grant || typeof grant !== 'object') {
      return false;
    }
    let { operation, where, ...others } = grant as Record<string, unknown>;
    return (
      (operation === 'read' ||
        operation === 'query' ||
        operation === 'readSource') &&
      (isUnset(where) ||
        isUnset(predicateSource(where)?.trim()) ||
        predicateSource(where) === ANONYMOUS_VISITOR) &&
      Object.values(others).every(isUnset)
    );
  });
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
  await pointRealmAtPolicy(cardService, realmURL, created);
  return created;
}

async function pointRealmAtPolicy(
  cardService: CardService,
  realmURL: string,
  policyCard: string,
): Promise<void> {
  let url = new URL('realm.json', realmURL);
  let { status, content } = await cardService.getSource(url);
  if (status !== 200) {
    throw new Error(`Could not read the realm's settings: ${status}`);
  }
  let doc = JSON.parse(content) as PolicyDocument;
  doc.data.attributes = { ...doc.data.attributes, policy: policyCard };
  await cardService.saveSource(url, JSON.stringify(doc, null, 2), 'editor');
}

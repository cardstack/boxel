import { isEqual } from 'lodash-es';

import { realmPolicyRef } from '@cardstack/runtime-common';
import type { VisitorAccessRule } from '@cardstack/runtime-common/realm-operations';

import type CardService from '@cardstack/host/services/card-service';

// Writes the policy rules the Host URLs dialog opens a realm to visitors who
// aren't signed in with, and finds the ones it wrote before.
//
// The dialog marks each rule it writes with `source: VISITOR_RULE_SOURCE`. A
// rule is the dialog's when it carries that mark and still has the one form
// the dialog writes: a type, some paths, and only `read`, `query` or
// `readSource` grants, each with either exactly the condition that admits a
// visitor who isn't signed in or no condition, and nothing else. The dialog
// writes each grant in both forms, so a signed-in user who isn't a member of
// the realm sees what a visitor who isn't signed in sees. A rule without the
// mark, or one someone has changed in any other way, is theirs, and the dialog
// leaves it alone.

export const ANONYMOUS_VISITOR = 'actor() == "anonymous"';

export const VISITOR_RULE_SOURCE = 'host-urls-dialog' as const;

// Where the dialog puts a realm's policy card when the realm names none.
export const NEW_POLICY_CARD_PATH = 'policy';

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

export function isVisitorRule(rule: unknown): boolean {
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

// The dialog's rules in a policy, as the dialog would have written them, for
// comparing with what it proposes now.
export function visitorRulesIn(rules: unknown[]): VisitorAccessRule[] {
  return rules.filter(isVisitorRule).map((rule) => {
    let { targetType, paths, grants } = rule as {
      targetType: { module: string; name: string };
      paths: string[];
      grants: { operation: 'read' | 'query' | 'readSource'; where?: unknown }[];
    };
    return {
      targetType: { module: targetType.module, name: targetType.name },
      paths: [...paths],
      grants: grants.map(({ operation, where }) =>
        predicateSource(where) === ANONYMOUS_VISITOR
          ? { operation, where: ANONYMOUS_VISITOR }
          : { operation },
      ),
      source: VISITOR_RULE_SOURCE,
    };
  });
}

// Whether two sets of the dialog's rules open the same things, whatever their
// order.
export function sameRules(a: VisitorAccessRule[], b: VisitorAccessRule[]) {
  let key = (rule: VisitorAccessRule) =>
    JSON.stringify({ ...rule, paths: [...rule.paths].sort() });
  let left = a.map(key).sort();
  let right = b.map(key).sort();
  return isEqual(left, right);
}

export interface PolicyCardSource {
  // The URL the card's source is stored at, with `.json`.
  url: string;
  doc: PolicyDocument;
  rules: unknown[];
}

function sourceURL(cardId: string): string {
  return cardId.endsWith('.json') ? cardId : `${cardId}.json`;
}

export async function readPolicyCard(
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

// Replaces the dialog's rules in the realm's policy with `rules`, and leaves
// every other rule as it is. With no policy card, creates one at
// `NEW_POLICY_CARD_PATH` and points the realm's `realm.json` at it; with no
// rules to write and no policy card, writes nothing.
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
): Promise<void> {
  if (policyCard) {
    let source = await readPolicyCard(cardService, policyCard);
    let kept = source.rules.filter((rule) => !isVisitorRule(rule));
    let next = [...kept, ...rules];
    if (isEqual(next, source.rules)) {
      return;
    }
    source.doc.data.attributes = { ...source.doc.data.attributes, rules: next };
    await cardService.saveSource(
      new URL(source.url),
      JSON.stringify(source.doc, null, 2),
      'editor',
    );
    return;
  }
  if (rules.length === 0) {
    return;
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
  await pointRealmAtPolicy(
    cardService,
    realmURL,
    new URL(NEW_POLICY_CARD_PATH, realmURL).href,
  );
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

// The policy rules the Host URLs wizard writes, and how a stored rule is known
// to be one of them. The realm server proposes the rules and reports what they
// open, and the app writes them and replaces the ones it wrote before, so both
// must agree on which rules are the wizard's.

// The wizard writes each grant that opens something to everyone twice: once
// with this condition, and once with no condition. A grant admits a visitor
// who isn't signed in only when its condition names one, and a grant with no
// condition admits every signed-in user. Without the second grant, a signed-in
// user who isn't a member of the realm would see less than a visitor who isn't
// signed in.
export const ANONYMOUS_VISITOR = 'actor() == "anonymous"';

// The `source` of every rule the wizard writes.
export const VISITOR_RULE_SOURCE = 'host-urls-dialog' as const;

export interface VisitorAccessRule {
  targetType: { module: string; name: string };
  paths: string[];
  grants: { operation: 'read' | 'readSource'; where?: string }[];
  source: typeof VISITOR_RULE_SOURCE;
}

// A predicate is stored either as its source or as `{ bxl, snapshot }`. An
// empty one is no condition.
function predicateSource(where: unknown): string | undefined {
  let source =
    where && typeof where === 'object' && 'bxl' in where
      ? (where as { bxl: unknown }).bxl
      : where;
  return typeof source === 'string' && source.trim() !== ''
    ? source.trim()
    : undefined;
}

function isUnset(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

// Whether a stored rule is the wizard's: it carries the wizard's mark and
// still has the one form a marked rule is written in, which is a type, some
// paths, and only `read`, `query` or `readSource` grants, each with either
// exactly the condition that admits a visitor who isn't signed in or no
// condition, and nothing else. The wizard grants no `query` itself. Stored
// policies hold marked rules that open whole folders and do, and those are
// replaced like its own. A rule without the mark, or one someone has changed
// in any other way, is theirs, and the wizard leaves it alone.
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
    !Object.values(rest).every(isUnset) ||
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
    let condition = predicateSource(where);
    return (
      (operation === 'read' ||
        operation === 'query' ||
        operation === 'readSource') &&
      (condition === ANONYMOUS_VISITOR ||
        (condition === undefined && !hasUnreadableCondition(where))) &&
      Object.values(others).every(isUnset)
    );
  });
}

// Whether `where` holds something other than a predicate or nothing.
function hasUnreadableCondition(where: unknown): boolean {
  if (typeof where === 'string' || isUnset(where)) {
    return false;
  }
  let bxl =
    typeof where === 'object' ? (where as { bxl?: unknown }).bxl : where;
  return !(typeof bxl === 'string' || isUnset(bxl));
}

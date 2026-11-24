// What the module route records for a class that declares
// `static latticeRules`: a plain copy of the declaration, or a sentence saying
// why it could not be copied. Nothing is judged here. The realm server lowers
// the copy (rules.ts), so a change to lowering needs no rebuild of the host and
// no re-render of the module.

// A declaration is small: a handful of queries and transform sources.
export const MAX_RULE_DECLARATION_BYTES = 64 * 1024;

export type CapturedRules = Record<string, unknown> | string;

export function captureRuleDeclarations(
  declared: unknown,
): CapturedRules | undefined {
  if (declared === undefined || declared === null) {
    return undefined;
  }
  if (typeof declared !== 'object' || Array.isArray(declared)) {
    return 'latticeRules is not an object of rules keyed by field name';
  }
  let json: string;
  try {
    json = JSON.stringify(declared);
  } catch (err: any) {
    return `latticeRules is not plain data: ${err?.message ?? err}`;
  }
  if (json.length > MAX_RULE_DECLARATION_BYTES) {
    return `latticeRules is larger than ${MAX_RULE_DECLARATION_BYTES} bytes`;
  }
  let copy = JSON.parse(json) as Record<string, unknown>;
  return Object.keys(copy).length === 0 ? undefined : copy;
}

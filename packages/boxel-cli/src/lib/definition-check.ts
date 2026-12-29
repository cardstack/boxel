import pLimit from 'p-limit';
import {
  requestLint,
  type LintMessage,
  type LintResult,
} from './lint-request.ts';
import type { RealmAuthenticator } from './realm-authenticator.ts';

const DEFINITION_SYNTAX_RULE = '@cardstack/boxel/definition-syntax';

// Each check is a job for the realm server's workers, which index with the
// same capacity.
const CHECKS_AT_ONCE = 4;

// How many checks may fail before the realm server has answered any. After
// that the rest aren't asked for.
const FAILURES_BEFORE_GIVING_UP = 3;

export interface ModuleSource {
  /** Realm-relative path. */
  path: string;
  source: string;
}

export interface DefinitionCheck {
  /**
   * The indexing rollout stage the realm server checks at: `shadow` when the
   * rule is off. Absent when the server doesn't have the check, or never
   * answered.
   */
  stage?: string;
  /**
   * What is wrong with the definitions of each module that was checked, at
   * the lines of the source given. A module with nothing wrong has an empty
   * list. Empty when the rule is off or the server doesn't have the check.
   */
  problems: Map<string, LintMessage[]>;
  /** Why each module that couldn't be checked wasn't. */
  notChecked: Map<string, string>;
  /** Why each module that was checked was without what it imports. */
  importsNotChecked: Map<string, string>;
}

/**
 * Checks card definitions as they are written, without fixing or formatting
 * them. Modules are checked one at a time until the realm server answers, so
 * that one where the rule is off, or that doesn't have the check, answers only
 * once, and one that fails every check is asked only a few times. A module whose
 * check `signal` aborts is one that couldn't be checked, for the abort's reason.
 * `onFirstAnswer` is called once the realm server has answered a check.
 */
export async function checkDefinitions(
  authenticator: RealmAuthenticator,
  realmUrl: string,
  modules: ModuleSource[],
  {
    signal,
    onFirstAnswer,
  }: { signal?: AbortSignal; onFirstAnswer?: () => void } = {},
): Promise<DefinitionCheck> {
  let check: DefinitionCheck = {
    problems: new Map(),
    notChecked: new Map(),
    importsNotChecked: new Map(),
  };
  let ask = ({ path, source }: ModuleSource) =>
    requestLint(authenticator, realmUrl, source, path, 'definitions', signal);

  let answers: LintResult[] = [];
  let answered: LintResult | undefined;
  while (
    !answered &&
    answers.length < Math.min(modules.length, FAILURES_BEFORE_GIVING_UP)
  ) {
    let answer = await ask(modules[answers.length]);
    answers.push(answer);
    if (answer.ok) {
      answered = answer;
      onFirstAnswer?.();
    }
  }
  check.stage = answered?.stage;
  if (answered) {
    if (!reports(answered)) {
      return check;
    }
    let limit = pLimit(CHECKS_AT_ONCE);
    let rest = modules.slice(answers.length);
    answers.push(
      ...(await Promise.all(rest.map((module) => limit(() => ask(module))))),
    );
  } else {
    let rest = modules.slice(answers.length);
    answers.push(...rest.map(() => answers[answers.length - 1]));
  }
  answers.forEach((answer, i) => {
    let { path } = modules[i];
    if (!answer.ok) {
      check.notChecked.set(path, answer.error ?? 'the check failed');
    } else if (reports(answer)) {
      let messages = answer.messages ?? [];
      // Anything but the rule's own messages says why it couldn't run: the
      // source doesn't parse, lacks a platform import or is too large, or the
      // lint failed.
      let obstacle = messages.find(
        ({ ruleId }) => ruleId !== DEFINITION_SYNTAX_RULE,
      );
      if (obstacle) {
        check.notChecked.set(path, obstacle.message);
      } else {
        check.problems.set(path, messages);
        if (answer.importsNotChecked) {
          check.importsNotChecked.set(path, answer.importsNotChecked);
        }
      }
    }
  });
  return check;
}

export type LintFindings = Pick<LintResult, 'messages' | 'importsNotChecked'>;

// Whether an answer comes from a check whose rule is on.
function reports({ stage }: LintResult): boolean {
  return stage !== undefined && stage !== 'shadow';
}

/**
 * What an ordinary lint of `path` found, with its definition problems
 * replaced by those `check` found. An ordinary lint gives the lines of the text
 * it fixed and formatted, and leaves out the problems it fixed.
 */
export function withCheckedDefinitions(
  { messages = [], importsNotChecked }: LintFindings,
  path: string,
  check: DefinitionCheck,
): LintFindings & { messages: LintMessage[]; notChecked?: string } {
  let problems = check.problems.get(path);
  if (problems) {
    return {
      messages: [
        ...messages.filter(({ ruleId }) => ruleId !== DEFINITION_SYNTAX_RULE),
        ...problems,
      ],
      importsNotChecked: check.importsNotChecked.get(path),
    };
  }
  return {
    messages,
    importsNotChecked,
    notChecked: check.notChecked.get(path),
  };
}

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
}

/**
 * Checks card definitions as they are written, without fixing or formatting
 * them. The first module is checked alone, so that a realm server where the
 * rule is off, or that doesn't have the check, is asked only once.
 */
export async function checkDefinitions(
  authenticator: RealmAuthenticator,
  realmUrl: string,
  modules: ModuleSource[],
): Promise<DefinitionCheck> {
  let check: DefinitionCheck = { problems: new Map(), notChecked: new Map() };
  let [first, ...rest] = modules;
  if (!first) {
    return check;
  }
  let ask = ({ path, source }: ModuleSource) =>
    requestLint(authenticator, realmUrl, source, path, 'definitions');

  let answers = [await ask(first)];
  if (!answers[0].ok || reports(answers[0])) {
    let limit = pLimit(CHECKS_AT_ONCE);
    answers.push(
      ...(await Promise.all(rest.map((module) => limit(() => ask(module))))),
    );
  }

  check.stage = answers.find(({ stage }) => stage)?.stage;
  if (!answers.some(reports) && answers.some(({ ok }) => ok)) {
    return check;
  }
  answers.forEach((answer, i) => {
    let { path } = modules[i];
    if (!answer.ok) {
      check.notChecked.set(path, answer.error ?? 'the check failed');
    } else if (reports(answer)) {
      let messages = answer.messages ?? [];
      // Anything but the rule's own messages says why it couldn't run: the
      // source doesn't parse or is too large, or the lint failed.
      let obstacle = messages.find(
        ({ ruleId }) => ruleId !== DEFINITION_SYNTAX_RULE,
      );
      if (obstacle) {
        check.notChecked.set(path, obstacle.message);
      } else {
        check.problems.set(path, messages);
      }
    }
  });
  return check;
}

// Whether an answer comes from a check whose rule is on.
function reports({ stage }: LintResult): boolean {
  return stage !== undefined && stage !== 'shadow';
}

/**
 * An ordinary lint's messages for `path`, with its definition problems
 * replaced by those `check` found. An ordinary lint gives the lines of the text
 * it fixed and formatted, and leaves out the problems it fixed.
 */
export function withCheckedDefinitions(
  messages: LintMessage[],
  path: string,
  check: DefinitionCheck,
): { messages: LintMessage[]; notChecked?: string } {
  let problems = check.problems.get(path);
  if (problems) {
    return {
      messages: [
        ...messages.filter(({ ruleId }) => ruleId !== DEFINITION_SYNTAX_RULE),
        ...problems,
      ],
    };
  }
  let notChecked = check.notChecked.get(path);
  // The lint already gives the reason when it is one that stops both, such as
  // a source that doesn't parse.
  return notChecked && !messages.some(({ message }) => message === notChecked)
    ? { messages, notChecked }
    : { messages };
}

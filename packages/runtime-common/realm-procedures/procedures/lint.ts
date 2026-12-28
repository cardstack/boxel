// `lint`: a module's source, linted and autofixed, or only checked, as a
// procedure (ADR 055 §1.1, §1.3). The work of the lint route (`QUERY _lint`).
// The route serves it through `Realm.serve`, and `/mcp`'s in-process access
// runs it through `Realm.execute`, each under the clearance the realm's Clear
// granted the call, so both give one answer for one requester (ADR 057 §1.1).
//
// Lint reads the source it is sent, under the file name it is sent with, which
// picks the parser and is the path its relative imports start from. Of other
// modules it reads only those that the source's card and field definitions take
// their parents, field types and BXL helpers from, as the caller may read them.
// A lint in an automation run reads none, since the run's own writes are staged.
// It writes nothing. A source that is empty, or only whitespace, is refused
// (`empty-lint-source`).

import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import { cleanLintFilename, type LintCheck } from '../../lint-headers.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal } from '../refusal-value.ts';
import { workRefusal } from '../work-refusal.ts';
import type { LintResult } from '../../tasks/lint.ts';

export interface LintInput {
  // The text to lint.
  source: string;
  // The path in the realm of the file the text is for. Its
  // control characters are dropped, whichever way the call came in, and a
  // call that names none is linted as a `.gts` module.
  filename: string | undefined;
  // What to check the source for as it is written, in place of linting it.
  check?: LintCheck;
}

// The file name a call that names none is linted under.
const DEFAULT_LINT_FILENAME = 'input.gts';

// Lint is what a caller runs on a module before saving it, so it admits who
// may read the realm and, of the callers the realm ACL refuses, those its
// policy lets update a module (`RouteOptions.admitsOnlyModuleWriters`). Clear
// decides both; the work reads the module it is sent, and others only as the
// realm ACL lets the caller read them, so there is nothing for a grant to judge
// after that. Anyone else is refused as the ACL refuses them.
export const LINT: RealmDescriptor = {
  name: 'lint.check',
  level: 'read',
  posture: { consumesCoarseOutcome: true, admitsOnlyModuleWriters: true },
};

type Reads = Pick<RealmProcedureHost, 'lint' | 'crossRealmReader'>;

export const lint: RealmProcedure<LintInput, LintResult, Reads> =
  defineProcedure(LINT, run);

async function run(
  { source, filename, check }: LintInput,
  clearance: Clearance,
  host: Reads,
): Promise<LintResult | Refusal> {
  if (source.trim() === '') {
    return workRefusal(
      clearance,
      { code: 'empty-lint-source' },
      'Empty source code provided',
    );
  }
  // An automation run's own writes are staged, so the modules the realm serves
  // may not be the ones the run would import.
  let reader = clearance.run
    ? undefined
    : await host.crossRealmReader(clearance);
  return await host.lint({
    source,
    filename: cleanLintFilename(filename) ?? DEFAULT_LINT_FILENAME,
    ...(check ? { check } : {}),
    ...(reader ? { readAs: 'user' in reader ? reader.user : '' } : {}),
  });
}

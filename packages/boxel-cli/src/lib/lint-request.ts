import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import {
  encodeLintFilename,
  LINT_CHECK_PARAM,
  LINT_FILENAME_HEADER,
  type LintCheck,
} from '@cardstack/runtime-common/lint-headers';
import type { RealmAuthenticator } from './realm-authenticator.ts';

export interface LintMessage {
  ruleId: string | null;
  severity: 1 | 2;
  message: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  // The next three come only with a definition problem found in the source as
  // written (`definition-check.ts`).
  /** The reason code, which `message` also ends with. */
  code?: string;
  /** The reason code's entry in the authoring reference. */
  url?: string;
  /** Whether `boxel file lint --fix` repairs this. */
  fixable?: boolean;
}

export interface LintResult {
  ok: boolean;
  error?: string;
  fixed?: boolean;
  output?: string;
  messages?: LintMessage[];
  /**
   * The indexing rollout stage the definitions were checked at: `shadow` when
   * the rule is off. Absent when the realm server doesn't have that check, the
   * check failed (see `definitionsNotChecked`), or none was asked for.
   */
  stage?: string;
  /**
   * Why the definitions couldn't be checked as written. Any definition problem
   * in `messages` is then at its line in `output`, not in the source.
   */
  definitionsNotChecked?: string;
  /**
   * Why the realm server couldn't look up the modules the source imports, so
   * definition problems that only those show aren't in `messages`. Linting
   * again may work.
   */
  importsNotChecked?: string;
}

/**
 * Sends one source to `POST <realmUrl>/_lint` with `X-Filename`
 * (percent-encoded, so a name outside Latin-1 survives the header) and
 * `X-HTTP-Method-Override: QUERY` headers. With `check`, the realm server
 * checks the source as written instead of fixing it, and names the stage; one
 * that doesn't know the check runs an ordinary lint and names none.
 */
export async function requestLint(
  authenticator: RealmAuthenticator,
  realmUrl: string,
  source: string,
  filename: string,
  check?: LintCheck,
  signal?: AbortSignal,
): Promise<LintResult> {
  let lintUrl = `${ensureTrailingSlash(realmUrl)}_lint`;
  if (check) {
    lintUrl += `?${LINT_CHECK_PARAM}=${check}`;
  }

  try {
    let response = await authenticator.authedRealmFetch(lintUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': SupportedMimeType.CardSource,
        [LINT_FILENAME_HEADER]: encodeLintFilename(filename),
        'X-HTTP-Method-Override': 'QUERY',
      },
      body: source,
      signal,
    });

    if (!response.ok) {
      let body = await response.text().catch(() => '(no body)');
      return {
        ok: false,
        error: `HTTP ${response.status}: ${body.slice(0, 300)}`,
      };
    }

    let json = (await response.json()) as {
      fixed: boolean;
      output: string;
      messages: LintMessage[];
      stage?: string;
      importsNotChecked?: string;
    };

    return {
      ok: true,
      fixed: json.fixed,
      output: json.output,
      messages: json.messages,
      ...(json.stage ? { stage: json.stage } : {}),
      ...(json.importsNotChecked
        ? { importsNotChecked: json.importsNotChecked }
        : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

import { service } from '@ember/service';

import {
  ensureTrailingSlash,
  PublishedCopyEditedError,
  resolvePublishedRealmUrl,
  type PublishTargetType,
} from '@cardstack/runtime-common';
import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';

import config from '@cardstack/host/config/environment';

import HostBaseTool from '../lib/host-base-tool';

import { PublishPendingError } from '../services/realm';

import type RealmService from '../services/realm';
import type {
  PublishabilityViolation,
  PublishabilityWarningType,
} from '../services/realm';
import type * as BaseToolModule from '@cardstack/base/command';

// How long the gate waits for the realm's indexing to settle before it
// refuses a report that is still pending.
const PUBLISHABILITY_SETTLE_TIMEOUT_MS = 300_000;

// Publishes a realm to one or more destinations (subdirectory Boxel Spaces or
// custom domains) and reports per-target status. `_publish-realm` returns 202
// before the published realm is indexed, so `realm.publish` polls each
// target's `_readiness-check` over HTTP before resolving — the command
// thus completes only once every published realm is indexed and viewable.
// (Readiness is polled over HTTP rather than awaited via realm `index` events,
// which aren't delivered to the run-command/prerender context.)
export default class PublishRealmTool extends HostBaseTool<
  typeof BaseToolModule.PublishRealmInput,
  typeof BaseToolModule.PublishRealmResult
> {
  @service declare private realm: RealmService;

  static actionVerb = 'Publish';
  description = 'Publish a realm to one or more destinations';

  async getInputType() {
    let commandModule = await this.loadToolModule();
    return commandModule.PublishRealmInput;
  }

  requireInputFields = ['realmURL'];

  protected async run(
    input: BaseToolModule.PublishRealmInput,
  ): Promise<BaseToolModule.PublishRealmResult> {
    let commandModule = await this.loadToolModule();
    let { PublishRealmResult, PublishTargetResult } = commandModule;

    // Normalize so endpoint URLs like `${realmURL}_publishability` are well
    // formed and the cached RealmResource (token/claims) is found even when the
    // caller omits the trailing slash.
    let realmURL = ensureTrailingSlash(input.realmURL);
    let matrixUsername = this.matrixUsernameFor(realmURL);

    // Targets are resolved to published-realm URLs; callers that already hold
    // resolved URLs (e.g. the publish UI) pass them via `publishedRealmURLs`.
    // Merge both, de-duplicated, preserving order.
    let resolvedFromTargets = (input.targets ?? []).map((target) =>
      resolvePublishedRealmUrl(
        { type: target.type as PublishTargetType, name: target.name },
        {
          sourceRealmURL: realmURL,
          matrixUsername,
          spaceDomain: config.publishedRealmBoxelSpaceDomain,
        },
      ),
    );
    let publishedRealmURLs = [
      ...new Set([...resolvedFromTargets, ...(input.publishedRealmURLs ?? [])]),
    ];
    if (publishedRealmURLs.length === 0) {
      throw new Error(
        'Provide at least one entry in `targets` or `publishedRealmURLs`',
      );
    }

    // Pre-publish gate: refuse to publish a realm with private-dependency or
    // error-document violations unless the caller explicitly forces it. A
    // realm still indexing, such as one the agent just wrote to, is waited for.
    if (!input.force) {
      let report = await this.realm.fetchPrivateDependencyReport(realmURL, {
        settleTimeoutMs: PUBLISHABILITY_SETTLE_TIMEOUT_MS,
      });
      if (!report.publishable) {
        throw new Error(
          describeViolations(report.violations, report.warningTypes),
        );
      }
    }

    let settled = await this.realm.publish(realmURL, publishedRealmURLs, {
      overwriteEdits: input.overwriteEdits,
    });

    let results = publishedRealmURLs.map((publishedRealmURL, i) => {
      let outcome = settled?.[i];
      if (outcome?.status === 'fulfilled') {
        return new PublishTargetResult({
          publishedRealmURL,
          status: 'published',
        });
      }
      if (
        outcome?.status === 'rejected' &&
        outcome.reason instanceof PublishPendingError
      ) {
        return new PublishTargetResult({
          publishedRealmURL,
          status: 'published-pending',
          error: errorMessage(outcome.reason),
        });
      }
      // One target among several may be refused, so it is this target's
      // outcome rather than a failure of the whole call.
      if (
        outcome?.status === 'rejected' &&
        outcome.reason instanceof PublishedCopyEditedError
      ) {
        return new PublishTargetResult({
          publishedRealmURL,
          status: 'error',
          error: `${errorMessage(outcome.reason)}. Nothing was published there. To replace the edits, publish again with overwriteEdits=true.`,
          wasEdited: true,
        });
      }
      return new PublishTargetResult({
        publishedRealmURL,
        status: 'error',
        error:
          outcome?.status === 'rejected'
            ? errorMessage(outcome.reason)
            : 'Publish request did not complete',
      });
    });

    return new PublishRealmResult({ results });
  }

  // The matrix username (used to form subdirectory Boxel Space URLs) is read
  // from the realm session claims rather than MatrixService, since the matrix
  // client is not started in the headless run-command context.
  private matrixUsernameFor(realmURL: string): string | undefined {
    let userId = this.realm.getOrCreateRealmResource(realmURL).claims?.user;
    return userId ? getMatrixUsername(userId) : undefined;
  }
}

function describeViolations(
  violations: PublishabilityViolation[],
  warningTypes: PublishabilityWarningType[] = [],
): string {
  if (violations.length === 0 && warningTypes.includes('index-pending')) {
    return `The realm was still indexing when the wait timed out, so whether it can be published isn't known yet. Try again once indexing finishes.`;
  }
  let privateCount = violations.filter(
    (v) => v.kind === 'private-dependency',
  ).length;
  let errorCount = violations.filter((v) => v.kind === 'error-document').length;

  let parts: string[] = [];
  if (privateCount) {
    parts.push(`${privateCount} private-dependency violation(s)`);
  }
  if (errorCount) {
    parts.push(`${errorCount} error-document violation(s)`);
  }
  let summary = parts.length
    ? parts.join(', ')
    : `${violations.length} violation(s)`;

  let resources = violations
    .map((v) => v.resource)
    .filter(Boolean)
    .slice(0, 5)
    .join(', ');

  return `Realm is not publishable (${summary}). Resolve them or pass force=true to override.${
    resources ? ` Affected: ${resources}` : ''
  }`;
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

// Pre-rename spellings: realm content references these classes by named
// export in imports and codeRefs, so the old names stay importable.
export { PublishRealmTool as PublishRealmCommand };

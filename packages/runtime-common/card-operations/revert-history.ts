import type { LocalPath } from '../paths.ts';
import type { PolicyAuditOptions } from '../policy-share-audit.ts';
import type { WriteContext } from '../realm-history.ts';
import type { OperationCore } from './dispatch.ts';
import type { GateDecision } from './gate.ts';
import {
  buildRevertPlan,
  RevertScope,
  REVERT_PREVIEW_SCOPE,
  type RevertPlan,
  type RevertPreviewClaims,
} from './dry-run-revert.ts';
import {
  historyPathOf,
  historyUnavailable,
  invalidParam,
  recordedHistoryRead,
  stringParam,
} from './read-history.ts';
import {
  OperationFailure,
  type OperationHistoryResult,
  type OperationRequest,
  WRITE_LOCK_RETRY_AFTER_SECONDS,
} from './types.ts';

// ============================================================================
// The `revertHistory` executor: applies the plan `dryRunRevert` previews (see
// `dry-run-revert.ts`) as one ordinary batch write, whose change event carries
// a `revert` intent, so realm-historian records it as a revision of its own
// with `Boxel-Revert-Of`, and `Boxel-Revert-Forced` when forced.
//
// The preview token is required unless the caller passes `force: true`. Under
// the write locks on every file the plan reads or writes, the plan is computed
// again and its fingerprint compared with the one the token pins, so a change
// to any file under the path since the preview, a new file included, answers
// a 409 and writes nothing. Every file the plan changes is checked against the
// caller's authority before anything is written. A plan that changes nothing
// writes nothing and records nothing.
// ============================================================================

// How often a forced revert recomputes its plan when the files under the path
// changed between computing it and taking their locks.
const MAX_LOCK_ATTEMPTS = 3;

export async function revertHistoryOperation(
  core: OperationCore,
  request: OperationRequest,
  decision: GateDecision | undefined,
  writeContext: WriteContext | undefined,
  // The caller's policy audit, so a revert that would bring back another
  // version of a realm's policy is judged as an `update` of it is: refused
  // for an app connected with OAuth (ADR 021 §1.6).
  policyAudit: PolicyAuditOptions | undefined,
): Promise<OperationHistoryResult> {
  let history = core.history;
  if (!history?.revert) {
    return historyUnavailable();
  }
  let revert = history.revert;
  let target = historyPathOf(core, request);
  let path = target.path === '' ? '/' : target.path;
  let revision = stringParam(request, 'revision');
  if (!revision) {
    throw invalidParam(request, '`revision` is required');
  }
  let force = request.params?.force;
  if (force !== undefined && typeof force !== 'boolean') {
    throw invalidParam(request, '`force` should be a boolean');
  }
  let token = stringParam(request, 'previewToken');
  let pinned: RevertPreviewClaims | undefined;
  if (!force) {
    if (!token) {
      throw invalidParam(
        request,
        '`previewToken` from a `dryRunRevert` is required, unless `force` is true',
      );
    }
    pinned = verifiedPreview(revert.verifyPreview, token, request);
    if (
      pinned.scope !== REVERT_PREVIEW_SCOPE ||
      pinned.realm !== core.realmURL ||
      pinned.user !== request.actor ||
      pinned.revision !== revision ||
      pinned.path !== path
    ) {
      throw invalidParam(
        request,
        '`previewToken` previews a different revert; preview this one with `dryRunRevert`',
      );
    }
  }

  return await recordedHistoryRead(core, 'revertHistory', async () => {
    let recording = await history.recording(target.path);
    if (!recording) {
      return historyUnavailable();
    }
    let plan = async () =>
      await buildRevertPlan(
        history,
        revert,
        recording.realmId,
        revision,
        target,
        request,
      );
    let outline = await plan();
    for (let attempt = 1; ; attempt++) {
      if (outline.kind !== 'plan') {
        return outline.kind === 'history-unavailable'
          ? historyUnavailable()
          : { history: { kind: outline.kind } };
      }
      let locked = lockedPaths(outline);
      let outcome = await revert.batch.withWriteLocks(
        [...locked] as LocalPath[],
        async () => {
          let current = await plan();
          if (current.kind !== 'plan') {
            return current;
          }
          if (pinned && current.digest !== pinned.digest) {
            throw changedSincePreview(core, request, path);
          }
          if ([...lockedPaths(current)].some((p) => !locked.has(p))) {
            // Only a forced revert gets here: anything new under the path
            // moves the fingerprint a token pins.
            return { kind: 'relock' as const, plan: current };
          }
          let scope = new RevertScope(core, current, decision);
          await scope.assertAuthorized(request, current);
          if (current.changes.length > 0) {
            await commit(current);
          }
          return {
            ...current,
            notRestorable: await scope.visibleNotRestorable(current),
          };
        },
      );
      if (outcome.kind !== 'relock') {
        outline = outcome;
        break;
      }
      if (attempt >= MAX_LOCK_ATTEMPTS) {
        throw keptChanging(core, request, path);
      }
      outline = outcome.plan;
    }
    if (outline.kind !== 'plan') {
      return outline.kind === 'history-unavailable'
        ? historyUnavailable()
        : { history: { kind: outline.kind } };
    }
    return {
      history: {
        kind: 'reverted',
        path,
        revision,
        ...(force ? { forced: true } : {}),
        changes: outline.changes.map(({ path, action }) => ({ path, action })),
        notRestorable: outline.notRestorable,
      },
    };
  });

  async function commit(plan: RevertPlan) {
    let writes = new Map<LocalPath, string | Uint8Array>();
    let deletes: LocalPath[] = [];
    for (let change of plan.changes) {
      if (change.action === 'delete') {
        deletes.push(change.path as LocalPath);
      } else {
        writes.set(change.path as LocalPath, change.content);
      }
    }
    await revert.batch.commitUnlocked(
      { writes, deletes },
      {
        clientRequestId: request.clientRequestId || null,
        initiatingUser: request.actor || null,
        requestActor: request.actor || null,
        ...(policyAudit ? { policyAudit } : {}),
        history: {
          ...(writeContext ?? { channel: 'api' }),
          intent: {
            kind: 'revert',
            revision: revision!,
            path,
            forced: force === true,
          },
        },
      },
    );
  }
}

// Every file a plan reads or writes: the files under the path now, and the
// ones it creates.
function lockedPaths(plan: RevertPlan): Set<string> {
  return new Set([
    ...plan.currentPaths,
    ...plan.changes.map(({ path }) => path),
  ]);
}

function verifiedPreview(
  verify: (token: string) => RevertPreviewClaims,
  token: string,
  request: OperationRequest,
): RevertPreviewClaims {
  try {
    return verify(token);
  } catch {
    throw invalidParam(
      request,
      '`previewToken` is not valid or has expired; preview the revert again with `dryRunRevert`',
    );
  }
}

function changedSincePreview(
  core: OperationCore,
  request: OperationRequest,
  path: string,
): OperationFailure {
  return new OperationFailure({
    id: new URL(path === '/' ? '' : path, core.realmURL).href,
    status: 409,
    code: 'version-conflict',
    title: 'Changed since the preview',
    detail:
      `a file under ${path} changed after the revert was previewed, so ` +
      `nothing was reverted; preview it again with \`dryRunRevert\`, or ` +
      `pass \`force: true\` to revert over the change`,
    meta: { operation: request.name },
  });
}

// A forced revert that kept finding new files under the path each time it
// took its locks.
function keptChanging(
  core: OperationCore,
  request: OperationRequest,
  path: string,
): OperationFailure {
  return new OperationFailure({
    id: new URL(path === '/' ? '' : path, core.realmURL).href,
    status: 503,
    code: 'write-lock-timeout',
    title: 'Files kept changing',
    detail:
      `files under ${path} kept changing while the revert was taking its ` +
      `locks, so nothing was reverted; retry shortly`,
    meta: {
      operation: request.name,
      retryAfterSeconds: WRITE_LOCK_RETRY_AFTER_SECONDS,
    },
  });
}

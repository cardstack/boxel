---
status: proposed
date: 2026-12-10
scope:
  - packages/runtime-common/paths.ts
  - packages/runtime-common/realm.ts
  - packages/runtime-common/router.ts
  - packages/runtime-common/card-operations/coordinator.ts
  - packages/realm-server/handlers/handle-remove-endpoint-namespace-files.ts
---

# 058. Reserve a realm's `_` names for its endpoints

A realm's endpoints live at names starting with `_` at its root: `_search`,
`_info`, `_atomic`, `_operations`, `_capture/` and the rest. A file stored
under such a name is shadowed by any endpoint that takes the name later, and
some endpoints already shadow what is stored beneath them. So the realm
refuses every write and every removal at a path whose first segment starts
with `_`, whichever route names it. Files a realm stored there before the
reservation leave only through an operator.

## 1. Decision

### 1.1. The namespace

A path is in the realm's endpoint namespace when its first segment, relative
to the realm's root, starts with `_`. `isEndpointNamespacePath` in
`packages/runtime-common/paths.ts` MUST be the one statement of that rule.
A `_` segment deeper in a path, such as `notes/_drafts/`, is not in the
namespace.

### 1.2. Writes and removals are refused on every surface

Every surface that stores or removes a caller's bytes or cards in a realm
MUST refuse a write, a create or a removal at a path in the namespace before
anything changes. That covers the card+json create, update and delete, the
card+source and binary writes and the card+source removal, `/_atomic`,
`/_operations` (including a create's `boxel:creationPath`, its side-loads and
a delete) and an automation run's writes and removals. Each surface MUST read
the reservation from `isEndpointNamespacePath`, through
`reservedWriteDestination` or `reservedRemoval` in `realm.ts`, or
`assertWritesAllowed` or `assertRemovalsAllowed` in
`card-operations/coordinator.ts`, rather than with a check of its own.

### 1.3. Endpoints keep their own paths

A route the realm registers at a `_` path is an endpoint, and MUST still
answer requests sent to it. A route that writes or removes what is stored at
the path its request names MUST declare `targetsRequestPath` (`RouteOptions`
in `router.ts`). The route chooser MUST refuse a write or removal at a
reserved path that such a route, or no route, would take, and MUST NOT decide
it from how a route's path is spelled.

### 1.4. Reads are not refused for the namespace

A read of a path in the namespace MUST NOT be refused for being in it. An
endpoint answers it where one claims the path, and otherwise it reads what is
stored there.

### 1.5. An operator removes what is already there

Before the reservation, the card+json create, the byte writes and `/_atomic`
stored `_` paths, so a realm can hold files in the namespace. No request
removes them (§1.2). An operator MUST be able to list them and remove them
through `POST /_grafana-remove-endpoint-namespace-files?realm=<realm>`,
which lists them and removes them only with `confirm=true`. The removal MUST
go through the realm's own removal (`Realm.removeEndpointNamespaceFiles`),
so the index and listings drop each file as they do for any removal.

## 2. Rationale

The card+json create minted cards beneath any directory a `POST` named, so
`POST <realm>/_foo/` stored `_foo/<Type>/<id>.json`, while the card+json
`PATCH` refused the same path with 405 and the metadata read treated it as
holding no file. Create and update disagreed. The byte routes and `/_atomic`
stored `_` paths too, though nothing used them: no realm the repository
ships holds a top-level `_` file, and the stored-bytes read stopped refusing
`_` names only to match what those routes happened to accept, not to support
a use.

A stored `_` file is already unreachable where an endpoint claims its path:
the capture serve answers every GET under `_capture/`. The realm reserved
that prefix, `_permissions` and partial-write names one at a time. A file at
any other `_` name would go dark the day an endpoint takes the name, and
reserving the whole namespace means adding an endpoint never needs a check
for files in the way.

Removals are refused too, so a `_` path means the same thing to every caller:
not theirs. Removing a file already there is a one-time cleanup, so it is an
operator's to do, not every writer's. Realm history and
its revert run on a single staging realm. A revert there can restore a `_`
file it recorded, and the operator removes that file the same way.

## 3. Considered options

- **Reserve the whole namespace for writes and removals (chosen).** One rule
  for every surface, in the place the realm's other reservations already
  live, and new endpoints can take any `_` name.
- **Refuse only card creates.** Matches the card+json `PATCH`, but leaves the
  byte routes and `/_atomic` storing files an endpoint can shadow, so the
  same collision stays possible through another route.
- **Allow cards beneath `_` directories.** Would make `PATCH` and the
  metadata read treat them like any card, and leaves every future endpoint
  name open to an existing file.
- **Reserve each endpoint's name as it is added.** What the realm did for
  `_capture/` and `_permissions`. Each new endpoint then has to find files
  already stored at its name, and the realm has no answer for them.
- **Keep removals open.** Lets a realm's writers clean up what is already
  stored, but leaves a part of the namespace that callers still change, and
  every removal surface keeps an exception to the rule.
- **Refuse history reverts into the namespace.** Would close the one path
  left that can put a `_` file back, but history runs on one staging realm,
  so the operator removal covers it without a reservation of its own.

## 4. Sources

- `packages/runtime-common/realm.ts`: `reservedWriteDestination`,
  `reservedRemoval`, the route chooser's `reserved-path` choice, the
  `/_atomic` precheck, `#runRemovalRefusal`.
- `packages/runtime-common/card-operations/coordinator.ts`:
  `assertWritesAllowed`, `assertRemovalsAllowed`.
- `packages/runtime-common/router.ts`: `RouteOptions.targetsRequestPath`.
- `packages/runtime-common/realm.ts`: `endpointNamespaceFiles`,
  `removeEndpointNamespaceFiles`, and
  `packages/realm-server/handlers/handle-remove-endpoint-namespace-files.ts`.
- Commit 27193c0b8c removed the stored-bytes read's `_` refusal to match the
  byte routes.

## 5. Remediation

Known gaps are listed in [remediation/058.md](remediation/058.md).

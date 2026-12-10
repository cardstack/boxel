---
status: proposed
date: 2026-12-10
scope:
  - packages/runtime-common/paths.ts
  - packages/runtime-common/realm.ts
  - packages/runtime-common/card-operations/coordinator.ts
---

# 058. Reserve a realm's `_` names for its endpoints

A realm's endpoints live at names starting with `_` at its root: `_search`,
`_info`, `_atomic`, `_operations`, `_capture/` and the rest. A file stored
under such a name is shadowed by any endpoint that takes the name later, and
some endpoints already shadow what is stored beneath them. So the realm
refuses every write to a path whose first segment starts with `_`, whichever
route names it, and keeps reading and removing anything stored there before
the reservation.

## 1. Decision

### 1.1. The namespace

A path is in the realm's endpoint namespace when its first segment, relative
to the realm's root, starts with `_`. `isEndpointNamespacePath` in
`packages/runtime-common/paths.ts` MUST be the one statement of that rule.
A `_` segment deeper in a path, such as `notes/_drafts/`, is not in the
namespace.

### 1.2. Writes are refused on every surface

Every surface that stores a caller's bytes or cards in a realm MUST refuse a
write or a create to a path in the namespace before anything is stored. That
covers the card+json create and update, the card+source and binary writes,
`/_atomic`, `/_operations` (including a create's `boxel:creationPath` and its
side-loads) and an automation run's writes. Each surface MUST read the
reservation through `reservedWriteDestination` in `realm.ts` or
`assertWritesAllowed` in `card-operations/coordinator.ts`, which already hold
the realm's other write reservations, rather than with a check of its own.

### 1.3. Endpoints keep their own paths

A route the realm registers at a `_` path is an endpoint, and MUST still
answer writes sent to it. The reservation MUST apply only where a catch-all
route would otherwise store the request's body at a `_` path.

### 1.4. Reads and removals stay open

Reads and removals of a path in the namespace MUST NOT be refused for being
in it. They are how a file stored before the reservation is found and
removed.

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

## 3. Considered options

- **Reserve the whole namespace for writes (chosen).** One rule for every
  surface, in the place the realm's other reservations already live, and new
  endpoints can take any `_` name.
- **Refuse only card creates.** Matches the card+json `PATCH`, but leaves the
  byte routes and `/_atomic` storing files an endpoint can shadow, so the
  same collision stays possible through another route.
- **Allow cards beneath `_` directories.** Would make `PATCH` and the
  metadata read treat them like any card, and leaves every future endpoint
  name open to an existing file.
- **Reserve each endpoint's name as it is added.** What the realm did for
  `_capture/` and `_permissions`. Each new endpoint then has to find files
  already stored at its name, and the realm has no answer for them.
- **Refuse reads and removals too.** Would strand anything stored before the
  reservation, with no way to find or remove it.

## 4. Sources

- `packages/runtime-common/realm.ts`: `reservedWriteDestination`, the route
  chooser's `reserved-path` choice, the `/_atomic` precheck.
- `packages/runtime-common/card-operations/coordinator.ts`:
  `assertWritesAllowed`.
- Commit 27193c0b8c removed the stored-bytes read's `_` refusal to match the
  byte routes.

## 5. Remediation

Known gaps are listed in [remediation/058.md](remediation/058.md).

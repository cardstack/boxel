---
status: proposed
date: 2026-12-03
scope:
  - packages/mcp-server/**
  - .github/workflows/ci.yaml
  - .github/workflows/ci-lint.yaml
  - .github/workflows/ci-host.yaml
---

# 053. Build the MCP server as erasable TypeScript that Node runs unbuilt

Boxel's MCP server answers MCP clients (claude.ai, ChatGPT, Claude Desktop) at
`/mcp`. It lives in its own package, `packages/mcp-server`, which exports
`createMcpHandler` and reaches Boxel only through the collaborators it is
given. The realm server mounts it in-process, so a change to the package is a
change to the realm server. This ADR fixes the package's conventions, after
realm-historian's
([ADR 018](018-build-realm-historian-as-erasable-typescript-node-runs-unbuilt.md)):
TypeScript restricted to syntax Node can strip, so nothing is built; a lint
that type-checks; its own test job; and CI change filters kept in step with
the package's imports and consumers by hand, because nothing derives them.

## 1. Decision

### 1.1. Erasable TypeScript, no build

The package's modules and tests MUST be TypeScript in `.ts` files, using only
the syntax Node strips, as ADR 019 §1.10 requires of the secure origin's
package and ADR 018 §1.1 of realm-historian's. The package's `tsconfig.json`
MUST set `module: nodenext`, `allowImportingTsExtensions` and
`isolatedModules`. The root ESLint configuration (`rootConfig()` in
`eslint/shared.mjs`) enforces the erasable syntax, and the package's lint MUST
run it. The package MUST NOT have a build step: its consumers and its tests
load the `.ts` sources directly.

### 1.2. Dependencies

The package MUST NOT depend on `packages/realm-server`, `packages/host` or
`packages/base`. It MUST reach realms, storage, limits, logging and
documentation only through the collaborators passed to `createMcpHandler`, so
it can run outside the realm server's process. Its MCP SDK dependency SHOULD
name the same version range as `packages/realm-server`'s, so the workspace
resolves one copy.

### 1.3. Lint

The package's `lint` script MUST run ESLint and a type-check over its modules
and tests. The Lint job in `.github/workflows/ci-lint.yaml` MUST run it, in a
step named "Lint MCP Server". The package MUST be in `RUNTIME_PACKAGE_FILES`
in `eslint/cloud-provider-sdk-imports.cjs`, since it runs in the realm
server's process (ADR 003 §1.2).

### 1.4. Tests

The package's tests MUST run in `.github/workflows/ci.yaml`'s
`mcp-server-test` job. The staging deploy job MUST list that job in its
`needs`.

### 1.5. CI change filters

`.github/workflows/ci.yaml` MUST define an `mcp-server` change filter, and the
`mcp-server-test` job MUST be gated on it. The filter MUST include the shared
list, `packages/mcp-server/**`, and every other workspace package the package
imports. Every suite that imports the package, or runs it in its test stack,
MUST include `packages/mcp-server/**` in its own filter: today the `boxel`,
`matrix` and `realm-server` filters in `ci.yaml` and the `paths` of
`.github/workflows/ci-host.yaml`, since the realm server mounts the package. A
change that adds an import to the package, or a consumer of it, MUST update
the filters in the same change, and a review MUST check that it did.

## 2. Rationale

The reasons are realm-historian's (ADR 018 §2). Node strips types and does not
compile them, so a non-erasable construct, or a type-only import without
`import type`, fails only when the file is loaded, which for the realm server
is at deploy time. The ESLint rules move that failure to the lint step. Unlike
the secure origin, the package doesn't set `erasableSyntaxOnly` and
`verbatimModuleSyntax`: ADR 018 §2 explains why those flags break once a
package's program reaches `@cardstack/runtime-common`, and this package will
import its rate-limit store and logger.

The package is separate from `packages/realm-server` so that it reaches Boxel
only through `createMcpHandler`'s collaborators, which keeps a later
standalone deployment possible. Its own filter lets its fast tests run without
the realm-server suite, and the consumers' filters make a change to it run the
suites that load it. A missed filter doesn't fail; it skips. The rule in §1.5
and a reviewer who checks it are the only guard, at the one change where it is
cheap: the one that adds the import.

## 3. Considered options

- **Erasable TypeScript, enforced by ESLint and type-checked in lint
  (chosen).** The same sources run in tests and in the realm server.
- **`erasableSyntaxOnly` and `verbatimModuleSyntax`, as the secure origin
  sets.** They work while the package imports nothing from the workspace, and
  would have to be removed when it first imports `@cardstack/runtime-common`
  (ADR 018 §3).
- **A directory in `packages/realm-server`.** Every change would run the
  realm-server suite, and nothing would stop a tool from importing realm-server
  internals.
- **Compiled TypeScript with a build step.** A second artifact that can
  disagree with the sources, for features the package doesn't need.
- **Deriving the change filters from imports.** Correct by construction, but
  no tool in the repository does it. A superseding ADR replaces §1.5 when one
  exists.

## 4. Sources

- ADR 018, whose conventions this package copies, and ADR 019 §1.10.
- `packages/realm-server/handlers/handle-mcp.ts`, the `/mcp` placeholder whose
  stateless transport `createMcpHandler` keeps.
- `.github/workflows/ci.yaml` (`change-check`), the hand-kept filters.

## 5. Remediation

Known gaps are listed in [remediation/053.md](remediation/053.md).

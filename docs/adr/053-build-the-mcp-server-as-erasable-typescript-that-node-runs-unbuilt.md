---
status: proposed
date: 2026-12-03
scope:
  - packages/mcp-server/**
  - .github/workflows/ci.yaml
  - .github/workflows/ci-lint.yaml
  - .github/workflows/ci-host.yaml
  - .github/workflows/ci-software-factory.yaml
---

# 053. Build the MCP server as erasable TypeScript that Node runs unbuilt

Boxel's MCP server answers MCP clients (claude.ai, ChatGPT, Claude Desktop) at
`/mcp`. It lives in its own package, `packages/mcp-server`, which exports
`createMcpHandler` and reaches Boxel only through the collaborators it is
given. Its one consumer is the realm server, which runs it in-process. This
ADR fixes the package's conventions, after realm-historian's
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
resolves one copy. Development tooling under `harness/` is exempt: it runs as
its own process, against a local stack only, and the server never imports it.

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
imports. The realm server is the package's consumer, so every change filter in
`ci.yaml`, and every workflow's `paths`, that includes
`packages/realm-server/**` MUST also include `packages/mcp-server/**`. A suite
SHOULD list the package before the realm server mounts it, so the filter is in
place when the mount lands. Any other suite that imports the package, or starts
it other than through the realm server, MUST include it too. A suite that runs
it only through the realm server follows the realm server's rule above, since
the package is realm-server code there. A change that adds an import to the
package, or a consumer of it, MUST update the filters in the same change, and a
review MUST check that it did.

## 2. Rationale

The reasons for erasable TypeScript, no build, and hand-kept filters are
realm-historian's (ADR 018 §2). One differs: unlike the secure origin, the
package doesn't set `erasableSyntaxOnly` and `verbatimModuleSyntax`, because
those flags break once a package's program reaches `@cardstack/runtime-common`
(ADR 018 §2), and this package will import its rate-limit store and logger.

The package is separate from `packages/realm-server` so that it reaches Boxel
only through `createMcpHandler`'s collaborators, which keeps a standalone
deployment possible. Its own filter lets its fast tests run without the
realm-server suite.

## 3. Considered options

- **Erasable TypeScript, enforced by ESLint and type-checked in lint
  (chosen).**
- **`erasableSyntaxOnly` and `verbatimModuleSyntax`, as the secure origin
  sets.** They would have to be removed when the package first imports
  `@cardstack/runtime-common`.
- **A directory in `packages/realm-server`.** Every change would run the
  realm-server suite, and nothing would stop a tool from importing realm-server
  internals.
- **Widening ADR 018 to cover every Node package that runs unbuilt.** The two
  packages differ in what a reviewer checks: their dependencies, their
  consumers and so their filters, and their test jobs. One ADR per package
  keeps each package's rules where `scripts/adr-for.mts` shows them.
- The other options ADR 018 §3 rejects (a build step, plain JavaScript,
  derived filters) are rejected for the same reasons.

## 4. Sources

- ADR 018, whose conventions this package copies, and ADR 019 §1.10.
- `packages/realm-server/handlers/handle-mcp.ts`, the `/mcp` placeholder whose
  stateless transport `createMcpHandler` keeps.
- `.github/workflows/ci.yaml` (`change-check`), the hand-kept filters.

## 5. Remediation

Known gaps are listed in [remediation/053.md](remediation/053.md).

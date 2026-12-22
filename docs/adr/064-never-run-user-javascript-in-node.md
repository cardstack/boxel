---
status: proposed
date: 2026-12-16
scope:
  - packages/realm-server/**
  - packages/ai-bot/**
  - packages/runtime-common/index-runner/**
  - packages/runtime-common/definition-builder.ts
  - packages/runtime-common/definition-lookup.ts
  - packages/runtime-common/transpile.ts
  - packages/runtime-common/amd-transpile/**
  - packages/runtime-common/automation-admission.ts
  - packages/runtime-common/card-operations/**
  - packages/runtime-common/worker.ts
  - packages/runtime-common/tasks/indexer.ts
  - packages/runtime-common/tasks/full-reindex.ts
  - packages/runtime-common/tasks/lint*.ts
  - packages/runtime-common/eslint.config.mjs
  - eslint/shared.mjs
---

# 064. Never run user JavaScript in Node

Boxel is a platform where people and AI agents write much of the code: every
realm holds card definitions and scripts that its users and their agents
wrote. We can't trust that code, so it doesn't run in our Node processes,
which hold the platform's secrets and serve every realm. It runs only inside a
sandbox built to contain it: a prerender tab, BXL's interpreter, which does no
I/O, or, possibly in the future, a QuickJS sandbox in Node that would get its
own ADR. Node may validate or parse user JavaScript with a parser, and runs it
in no other way.

## 1. Decision

### 1.1. User JavaScript and platform code

"User JavaScript" is the JavaScript and TypeScript a realm other than the base
realm serves: card and field modules, other modules, and scripts kept in a
realm, including as an automation's Realm Runner script. The catalog and every
other realm the platform hosts serve user JavaScript. Platform code is code
that ships in the platform's build from this repository: `runtime-common`,
`@cardstack/bxl`, the base realm's modules, the platform icon packages
(`@cardstack/boxel-icons` and `@cardstack/boxel-ui`'s icons), and their
dependencies. Code that is in neither list MUST be treated as user
JavaScript.

### 1.2. No Node process runs user JavaScript

Every Node process the platform runs as a service MUST NOT run user
JavaScript. This covers the realm server, the worker, the prerender server,
the prerender manager and ai-bot, and every service added later. They MUST NOT
run it in their main thread, a worker thread or a child process, except in a
QuickJS sandbox that §1.6 allows, or inside a browser sandbox. They MUST NOT
`import` it or load it through a `Loader`. They MUST NOT pass it to `eval`,
`new Function`, `node:vm`, `isolated-vm` or any other embedded engine, even
when the compiled result is never called, as in a syntax check.

### 1.3. Node reads user JavaScript only by parsing it

A Node process MAY read user JavaScript as text and validate or parse it
with a parser, into data such as a syntax tree or the module IR, or into a
verdict such as a syntax error. A parser MUST record an
import as an address and MUST NOT load the module it names. Code that a Node
process generates from user JavaScript, such as a transpiled module, MUST run
only in a browser.

### 1.4. Node may evaluate BXL under a budget

A Node process MAY evaluate the BXL that realms declare: computed fields,
helpers, operations, and a policy's predicates and grant expressions. A BXL
helper MUST reach the evaluator as BXL source that a parser read, never as a
JavaScript function. A Node process the platform runs as a service MUST
evaluate that BXL in a pool of processes apart from the one that runs the
index pass or serves requests, so that a program that exceeds the memory
budget can end only the process it runs in. Each evaluation MUST run under a
time budget and a memory budget. The budgets MUST be enforced from outside
the thread that evaluates the BXL. The index pass MUST budget each card, and a card that exceeds a
budget MUST cost only that card's result. An evaluation that exceeds a
budget MUST be treated as the program failing on its input, as one that
exceeds BXL's own runtime limit is, so a predicate or grant expression
refuses (ADR 024 §1.6). The realm server SHOULD keep one realm from holding
every process of its pool, so a realm whose evaluations keep running out of
budget leaves a process for other realms' requests.

### 1.5. Work that needs user JavaScript runs in a prerender tab

Work that needs user JavaScript to run MUST run in a prerender tab. This
includes HTML and captures, commands, automation runs (ADR 025 §1.1),
`definition_icon` jobs and, until the browser index visit is removed, the
index visits and definition builds routed to the browser. When the Node
indexer or the Node definition builder can't build a definition by parsing,
it MUST route the definition's cards to the browser, or record the definition
as unsupported once the browser index visit is gone. It MUST NOT run the
definition's code in Node instead, unless an ADR approves that use under
§1.6.

### 1.6. A QuickJS sandbox in Node needs its own ADR

A Node process MAY run user JavaScript in a QuickJS sandbox, but only for a
use that a later ADR approves by name. That ADR MUST say why the work can't
run in a prerender tab. The sandbox MUST meet ADR 022 §1.2: no network,
storage, credentials or host objects, a new sandbox for each run, off the
thread that serves requests, memory and stack limits, an interrupt at its
deadline, and a way to stop it from outside. The script MUST reach anything
outside the sandbox only through calls the host checks, with JSON arguments
and answers (ADR 022 §1.3). One run's sandbox MUST serve only one realm and
one identity.

## 2. Rationale

Anyone who may write a realm can put code in it, an OAuth app with
`boxel:write` among them, and the AI assistant writes some of it [1][2]. Code
in one of our Node processes can read that process's environment, files and
network position, and with them the secrets the server holds: the key that
decrypts stored credentials, the realm secret seed and the database
credentials [2]. One realm server process serves every realm on it, so that
code could also read other realms' data and stall all of them [3]; the worker
runs index jobs for all of those realms in the same way. The prerender server
already contains card code: it runs it in Chrome tabs, in a task apart from
the realm server's secrets [2], and each tab serves one affinity [1].

Moving indexing out of the tab is what made us write this down. The index pass
is moving into the worker, where it computes each card's row from the card's
parsed definition and its BXL instead of loading the card's module, and it
leaves HTML in the tab because templates are user JavaScript [4]. A spike
reproduced production index rows this way, from parsed modules [4], so an
index row doesn't need user code to run. The realm server already holds the
same line elsewhere. It runs card operations from a form lowered into the
definition cache, because card modules are author-written and the realm is a
trusted context [5]. It decides routes from rules as data, and ADR 015 §1.1
forbids the same forms this ADR forbids, `new Function` included [3]. This ADR
extends that line to every Node process.

QuickJS is the one engine this ADR leaves room for. The platform already runs
user scripts in it, under ADR 022's sandbox rules, where it gives a script
only the objects the host passes in and checks every call that leaves it
[2][9]. In Node it would still share a process and a task with the secrets,
with only the engine's isolation around it [2], so each use needs an ADR of
its own that weighs that risk against running in a tab. We chose to keep that
option open rather than close it now [10].

The catalog counts as user JavaScript because we decided so [4], and
because its code doesn't ship with the platform. Its source lives in
cardstack/boxel-catalog, and it reaches staging on every catalog merge and
production through its own deploy workflow [6]. The base realm's source is in
this repository and ships in the platform's build.

BXL is platform code interpreting declarative input. It does no I/O and meters
its own evaluation [3], and the `derive` profile bans clock and random reads
[12], so evaluating it reads nothing beyond what the indexer hands it.
Metering doesn't bound a single regular expression match, because BXL's
`test`, `match` and `LIKE` compile authored patterns for JavaScript's `RegExp`
[3]. So the budget is enforced from outside the evaluating thread, and the
pool keeps a runaway formula from stalling the pass [4]. `Worker.terminate()`
stops a worker thread in the middle of a regular expression match: on Node
24.22.1, the version `.mise.toml` pins, it ended a worker stuck backtracking
on `/^(a+)+$/` in about 2 ms [11].

The realm server evaluates the same kind of BXL while it serves a request: a
policy's `where` predicates and grant expressions, and an operation's
`transform` stages and programs. Anyone who may write the realm can write
them, and grant expressions run for callers who aren't signed in. A `where`
can't call `test` or `match` (ADR 024 §1.4), but it can rewrite a value with
`gsub`, and `.name | gsub("^(a+)+$"; "x") == "x"` held the thread for 9.7
seconds on a 31-character value, past BXL's own two-second limit, without
throwing. A `where` that builds thirty 40-million-character strings ended the
process [13]. Grant expressions may call `test` and `match` directly. One
realm server process serves every realm on it [3], so a stall there stops
every realm, and a crash ends every request in flight. So the realm server
budgets these evaluations the way the index pass does [14].

A worker thread can't hold the memory budget by itself. A worker's heap limit
stops some programs, but when one allocation overshoots it, V8 aborts the
whole process the thread runs in. On Node 24.22.1, a worker thread with a
128 MB limit that had already run one program took its process down with it
each time it ran the allocating `where` [17]. So the evaluation runs in a
process of its own, which the abort ends instead, and the pool starts
another. Inside that process it still runs on a worker thread, so that the
process's main thread, which runs no program, can enforce the time budget and
stop a regular expression match. Each evaluation then costs a message to
another process and back, about 100 microseconds [16].

In the browser `bxl.with` receives helpers
as values, but in Node the parser reads only each helper's import address, and
the resolver reads the helper's `def` from its module's parsed form [4].

## 3. Considered options

- **Parse user JavaScript, evaluate BXL, and run everything else in a tab
  (chosen).** It keeps user code inside the wall that already contains it,
  and gives the indexer everything an index row needs.
- **Run user modules in Node under `node:vm`.** Node documents that `node:vm`
  is not a security mechanism and must not run untrusted code [7], as ADR 015
  §3 and ADR 025 §3 also record.
- **Run them in an embedded engine in the worker, such as `isolated-vm` or
  QuickJS.** The code then runs in the same process and task as the secrets,
  with only the engine's isolation around it [2]. A card module also can't
  run without the host's runtime: `card-api.gts` imports Glimmer and Ember
  [8], so the engine would have to host the app the tab already runs.
- **Ban every embedded engine in Node, QuickJS included.** This is simpler to
  check, but it rules out a QuickJS sandbox for a case where a tab costs too
  much, before anyone has weighed that case [10]. §1.6 keeps the option and
  makes each use pass its own ADR.
- **Run them in a worker thread.** A worker thread starts with a copy of the
  process's environment and shares its file system and network [7]. ADR 025
  §3 rejects worker threads for automation scripts for this reason.
- **Run them in a separate sandbox process or service.** It needs its own
  isolation, deployment, capacity and auth to get what Chrome already gives
  [2]. It would also bring back the cost the project removes, loading each
  card's module graph [4].
- **Treat the catalog as platform code.** The catalog's code reaches
  production outside the platform's build (§2).
- **Evaluate BXL in a worker thread of the process that serves requests or
  runs the pass, with a heap limit.** The thread is cheaper to reach than a
  process, but V8 aborts the whole process when an allocation overshoots the
  limit [17], so one program ends every request in flight or the whole pass.
- **Cap how much one BXL step may build.** A program would fail before the
  heap does, but only for the builtins the cap covers, and every builtin that
  grows a string or a list would have to be covered, now and as BXL gains
  builtins.
- **Evaluate BXL on the worker's main thread, with step metering only.**
  Metering doesn't bound a single regular expression match [3], so one
  formula could stall the pass.
- **Exempt the BXL the realm server evaluates during a request.** The
  `policy` profile admits both a regular expression that runs for seconds and
  allocation that ends the process [13], and a stall there stops every realm
  on the process, not one index pass.
- **Deny regular expression calls in the profiles a request evaluates.** It
  would take `sub`, `gsub` and `split` with a pattern out of `where`, and
  `test`, `match` and the rest out of grant expressions and operation
  programs. It still leaves allocation unbounded [13]. ADR 015 §1.3 denies
  regular expressions in routing rules, but a routing rule can't allocate
  without limit the way a BXL program can.
- **Match authored patterns with a linear-time engine, such as RE2.** RE2
  doesn't backtrack, so a match takes time linear in its input [15]. It drops
  backreferences and lookaround, which authored patterns may use, and it
  leaves allocation unbounded [13].
- **Turn on V8's fallback to a linear-time engine for patterns that
  backtrack too much.** BXL compiles every pattern with the `d` flag, for
  match indices, and V8's linear-time engine doesn't take that flag, so the
  same `where` still held the thread for 27 seconds [13]. The fallback also
  can't take backreferences or lookaround, and leaves allocation unbounded.

## 4. Sources

1. ADR 051, its summary and §2.
2. ADR 025 §2 and §3.
3. ADR 015 §1.1, §2 and §3.
4. Luke Melia, 2026-12-16, settling the design of moving the index pass into
   Node: no card module is loaded, templates stay in the tab because they are
   user JavaScript, the parser never follows an import, `bxl.with` passes
   helpers by import, BXL runs in a thread pool in the worker, and the catalog
   is user JavaScript. A spike on 2026-12-17 reproduced index rows from parsed
   modules. Both are recorded in the project's private tracker.
5. `packages/runtime-common/card-operations/types.ts`, the comment on the
   lowered form, and `packages/runtime-common/card-operations/lowering.ts`.
6. `.agents/skills/catalog-deploy/SKILL.md`.
7. Node.js documentation: [`node:vm`](https://nodejs.org/api/vm.html) and
   the `env` option of
   [`new Worker`](https://nodejs.org/api/worker_threads.html#new-workerfilename-options).
8. `packages/base/card-api.gts`, its imports of `@glimmer/component` and
   `ember-modifier`.
9. ADR 022 §1.2 and §1.3.
10. Luke Melia, 2026-12-17: leave room for QuickJS sandboxes in Node in
    certain circumstances, though none is planned.
11. A test run on 2026-12-18: a worker thread started on
    `/^(a+)+$/.test('a'.repeat(40) + 'b')`, terminated from the main thread
    after 500 ms.
12. `packages/bxl/src/bxl/profiles/function-safety.ts`:
    `BXL_DERIVE_DENIED_CALLS` includes `BXL_VOLATILE_CALLS` (`NOW`, `RAND`,
    `TODAY`).
13. A test run on 2026-12-21 on Node 24.22.1, parsing each source with the
    `policy` profile and running it with `prepareBxlTransform`, as
    `packages/runtime-common/card-operations/gate.ts` runs a `where`. No
    source had a profile error, and neither `gsub` nor the allocating calls
    is among the builtins `PARTIAL_MATCH_BUILTINS` in
    `packages/runtime-common/card-operations/policy.ts` refuses in a `where`.
    `.name | gsub("^(a+)+$"; "x") == "x"` on 30 `a`s and a `b` ran for 9.7
    seconds without throwing, past the default `maxMillis` of 2,000 in
    `packages/bxl/src/jqtools/evaluate/runtimeState.ts`.
    `.name | test("^(a+)+$")`, as a grant expression may run it, ran for 29.3
    seconds on 29 `a`s and a `b`, and for 27 seconds with
    `--enable-experimental-regexp-engine-on-excessive-backtracks`. The `d`
    flag is added in `_match_impl` in
    `packages/bxl/src/jqtools/evaluate/filters/builtinNativeFilters.ts`.
    `[range(0;30)] | map("x" * 40000000) | length > 0`, with a 1 GB heap,
    ended the process with a JavaScript heap out-of-memory error.
14. Hassan Abdel-Rahman, 2026-12-21: the BXL the realm server evaluates
    during a request gets the same out-of-thread budget as the index pass.
15. RE2's documentation: [Why RE2](https://github.com/google/re2/wiki/WhyRE2)
    and [Syntax](https://github.com/google/re2/wiki/Syntax).
16. A test run on 2026-12-22 on Node 24.22.1 of
    `packages/realm-server/lib/request-bxl-pool.ts`: a program ran in a pool
    process and back in 80 to 100 microseconds.
17. Luke Melia's review of the implementation on 2026-12-21, and a test run
    on 2026-12-22 on Node 24.22.1: in a pool of worker threads with a 128 MB
    heap limit, `.a` and then
    `[range(0;30)] | map("x" * 40000000) | length > 0` ended the process with
    `FATAL ERROR: Reached heap limit` in 15 of 16 runs, and in 4 of 4.

## 5. Remediation

Known gaps are listed in [remediation/064.md](remediation/064.md).

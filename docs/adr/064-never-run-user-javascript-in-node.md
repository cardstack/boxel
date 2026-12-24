---
status: proposed
date: 2026-12-16
scope:
  - packages/realm-server/**
  - packages/ai-bot/**
  - packages/runtime-common/index-runner/**
  - packages/runtime-common/definition-builder.ts
  - packages/runtime-common/definition-lookup.ts
  - packages/runtime-common/node-definitions/**
  - packages/runtime-common/transpile.ts
  - packages/runtime-common/amd-transpile/**
  - packages/runtime-common/automation-admission.ts
  - packages/runtime-common/bxl-evaluator.ts
  - packages/runtime-common/card-operations/**
  - packages/bxl/src/**
  - packages/bxl/tests/unit/runtime-budget-fuzz-cli.ts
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

### 1.4. Node may evaluate BXL, which stops itself

A Node process MAY evaluate the BXL that user modules declare: computed
fields, helpers, operations and grant predicates. A BXL helper MUST reach the
evaluator as BXL source that a parser read, never as a JavaScript function.

BXL MAY run on the thread that asks for it, in the index pass and in a
request handler alike, because the evaluator MUST stop a runaway formula
itself, before it can stall the thread or exhaust the process's memory:

1. Each formula run MUST have a time budget, 250 ms by default, that the
   evaluator checks while it runs, inside any builtin whose work grows with
   its arguments included.
2. No value a run creates MAY be larger than an allocation budget, 64 MB by
   default. A builtin whose output can be larger than its inputs MUST charge
   the output's size before it allocates it.
3. A builtin that builds a value of 256 KB or more MUST check the time
   budget as it does, so a run holds at most the large values it can build
   within its time budget. The heap MUST NOT be a budget: it can't tell what
   a run holds from garbage not yet collected.
4. A regular expression a formula supplies MUST run on an engine that
   matches in linear time. Its compilation MUST be charged before it runs,
   and a pattern whose program would be too large to compile quickly MUST be
   refused. Each match MUST be charged before it starts, and the time budget
   checked after each match of a global search. A builtin's own regular
   expressions MUST run in time linear in their input, and the builtin MUST
   charge for that input before it runs them.
5. A lazy view over a card graph MUST count as one value of fixed size, so
   sizing what a run builds never reads a field the formula didn't.
6. A run over a budget MUST fail with an error that `try` can't catch, and
   that costs only the result that run was computing.
7. BXL's test suite MUST run every native builtin, generated programs and a
   list of known attacks against these budgets, in a process with a small
   heap, and MUST fail on a crash, a case slower than 1 s, or a value the
   engine refused to build.

A host MAY add a budget of its own around BXL, such as a per-card budget in
a thread pool, but MUST NOT depend on one to stay up.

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

BXL is platform code interpreting declarative input. It does no I/O and
meters its own evaluation [3], and the `derive` profile bans clock and random
reads [11], so evaluating it reads nothing beyond what the indexer hands it.
In Node, the parser reads only each helper's import address, and the resolver
reads the helper's `def` from its module's parsed form [4]; in the browser
`bxl.with` receives helpers as values.

The realm server evaluates BXL while it answers requests, grant predicates
among it, and we want to run hundreds to thousands of expressions a second
there [12]. A thread or process pool can stop a runaway from outside, but
each call through a process pool added about 80 to 100 µs [13], while an
ordinary expression evaluated inline takes 1 to 3 µs [14], so the pool would
dominate every request that evaluates one. A pool that only took the risky
expressions would need static analysis to find them, and an expression that
analysis misjudged would run inline unbudgeted. So the evaluator meters
everything a formula can spend instead, and the same budgets hold on any
thread, the browser's included.

Step metering alone left three ways for one formula to take down a process
[14]. A backtracking regular expression ran for 47 s on `^(a+)+$` and 31
characters; on RE2, which matches in linear time, it takes 10 ms. One
builtin call could allocate gigabytes before anything checked, as `split("")`
on 134 million characters or `"x" * 40000000` thirty times did, crashing the
process. And a builtin could loop in proportion to its arguments within one
step, as deep comparison of a value built by doubling a reference did for
42 s. With every builtin charged before it allocates or loops, each of these
now stops with a budget error within about 300 ms [14]. The fuzz suite fails
any case slower than 1 s, which leaves room for a slow CI machine.

Ordinary formulas cost about what they did before metering: within about
10%, except regular expressions, which re2js makes 1.1 to 2 times slower,
`like`, about 1.5 times, and building an object by assigning one key at a
time, about 1.4 times [14]. RE2 has no backreferences or lookahead, and
no BXL in the base realm, the catalog or the skills uses them [14].

A run can still hold many values, each under the allocation budget, by
binding them in a recursion. A budget on the heap's growth can't stop that
reliably, because the heap holds garbage until V8 collects it, and a
collection is V8's choice: on a heap above half its limit, a limit on growth
failed ordinary formulas holding under 1 MB in 4 to 12 runs of 20 [14]. So
each large value checks the clock instead, and a run holds at most what it
can build in its time budget. That bound grows with CPU speed: in the
fastest case measured it was about 360 MB on a Linux machine and 700 to
950 MB on an Apple M1 Max [14]. The process frees it when the run ends, and
it fits several times over in the 4 GB heap the realm server runs with in
CI, which sets no heap limit of its own.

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
- **Evaluate BXL on the calling thread, with step metering only.** A
  regular expression match, one builtin's allocation, and a loop inside one
  builtin each escaped the step count and could stall or crash the process
  (§2).
- **Evaluate BXL in a thread or process pool, with budgets enforced from
  outside.** Each call pays the pool's round trip, about 80 to 100 µs through
  a process pool, many times what an ordinary expression costs inline (§2).
  A worker thread also shares the process's heap limit: an allocation past
  it aborts the whole process, which only a process of its own contains.
- **Send only the risky expressions to a pool, found by static analysis.**
  An expression the analysis misjudges runs inline with no budget, so the
  analysis would have to be an allowlist that every builtin change keeps
  correct, and the pool's latency still falls on every expression it routes.
- **Bound a run's memory by how much the heap grows while it runs.** The
  heap holds garbage until V8 collects it, so the limit failed ordinary
  formulas at random once the heap was above half its limit, even counting
  only the spaces live values move to (§2).
- **Match regular expressions with V8's linear engine.** It needs a Node
  command-line flag, browsers don't have it, and the `d` flag BXL adds to
  every pattern turns it off.
- **Match them with RE2 in WebAssembly, or with our own metered backtracking
  engine.** Copying each input into WebAssembly memory costs more than a
  short match, and adds a module to load in the browser. Our own engine
  would keep backreferences and lookahead, but it would be ours to build and
  keep correct. re2js runs as plain JavaScript in both places.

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
11. `packages/bxl/src/bxl/profiles/function-safety.ts`:
    `BXL_DERIVE_DENIED_CALLS` includes `BXL_VOLATILE_CALLS` (`NOW`, `RAND`,
    `TODAY`).
12. Hassan Abdel-Rahman, 2026-12-23, on the request-time BXL budget: the team
    wants to run hundreds to thousands of BXL expressions a second, a process
    pool is too slow to ship, and BXL should meter itself on the calling
    thread with a 250 ms time budget and a 64 MB memory budget.
13. A measurement on 2026-12-22 of a process pool for request-time BXL:
    about 80 to 100 µs added to each call, with small inputs.
14. Measurements on 2026-12-23, on Node 24.22.1, comparing BXL with and
    without its budgets: each formula below was run in a process with a
    1 GB heap and the default limits.

    | Formula                                                       | Unbudgeted    | Budgeted                |
    | ------------------------------------------------------------- | ------------- | ----------------------- |
    | `.name \| test("^(a+)+$")`, 31 characters                     | 47 s          | 10 ms, no match         |
    | `[range(0;30)] \| map("x" * 40000000)`                        | out of memory | allocation budget error |
    | `("x" * 134000000) \| split("")`                              | out of memory | allocation budget error |
    | `reduce range(0;40) as $i ([]; [., .]) \| tojson`             | hang          | allocation budget error |
    | `reduce range(0;40) as $i ({}; .a = . \| .b = .a)`            | out of memory | time budget, 302 ms     |
    | deep comparison of a value doubled 30 times                   | 42 s          | allocation budget, 7 ms |
    | `.big \| indices("x" * 1000)`, 1 MB                           | 28 s          | step budget, 243 ms     |
    | a recursive `def` holding a 50 MB string at each of 40 levels | out of memory | time budget, 271 ms     |
    | `"x" * 30000000 \| @base64`                                   | 3 s, 1 GB     | allocation budget, 2 ms |
    | `[match("x.*y\|x"; "g")]` on 80,000 characters                | 4.5 s         | time budget, 256 ms     |
    | `test("(?:a\|b)?" * 1000000)`                                 | out of memory | refused, 7 ms           |

    The same runs timed ordinary formulas on a sample card, such as
    arithmetic, `IF`, a grant predicate, mapping over 20 items and `tojson`,
    at 0.5 to 160 µs, within about 10% of the unbudgeted evaluator; regular
    expression `test` and `sub` at 1.1 to 2 times, and `like` at about 1.5
    times, and building a 2,000-key object by assignment at about 1.4 times.
    A search of the base realm, the catalog and the skills found no
    pattern using a backreference or lookahead. With 700 MB of a 1.4 GB
    heap in use, a limit of 64 MB on growth of the old and large-object
    spaces stopped `[range(0; 5000; 1) | tostring | . + "abc"] | length` in
    4 of 20 runs and a 3,000-step `reduce` appending to a list in 7 of 20.
    With no heap limit, a recursion binding a large value at each level held
    at most 360 MB at once on a Linux machine before the time budget stopped
    it, across `tojson`, string slices and concatenation, `@html` and
    `@uri`; on an Apple M1 Max with Node 24.22.1 the same recursion reached
    700 MB of resident memory with a 1 GB heap and 950 MB with a 2 GB heap.

## 5. Remediation

Known gaps are listed in [remediation/064.md](remediation/064.md).

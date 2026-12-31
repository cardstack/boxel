---
status: proposed
date: 2026-12-23
scope:
  - packages/realm-server/**
  - packages/runtime-common/realm.ts
  - packages/runtime-common/transpile.ts
  - packages/runtime-common/cache/module-cache-invalidation.ts
  - packages/runtime-common/module-compile-stats.ts
  - packages/runtime-common/automation-admission.ts
---

# 074. Don't transpile or parse user-provided files on the realm server's main thread

The realm server answers every request for every realm it serves on one
JavaScript thread. A compiler or parser runs synchronously, so work on a large
file holds that thread for as long as the file takes, and every other request
waits, sign-in included. The realm server therefore compiles and parses the
files its realms store on worker threads, in a small pool, and keeps its main
thread for answering requests.

## 1. Decision

### 1.1. Terms

A user-provided file is a file a realm stores, whoever wrote it. The base
realm's files are included: they reach the compiler through the same path, and
the work their size causes is the same. To transpile or parse a file is to run
a compiler or a language parser over its contents, for example Babel,
content-tag, the template compiler, recast, a Markdown or YAML parser, ESLint,
or `new Function` used as a syntax check. The main thread is the realm-server
process's event-loop thread. The worker, the prerender server and other
processes are outside this ADR.

### 1.2. The main thread does no transpiling or parsing

The realm server MUST NOT transpile or parse a user-provided file on its main
thread. It MUST do that work on a worker thread instead.

### 1.3. Bounded pools

The threads that do this work MUST form pools, each with a fixed maximum size
and shared by every realm the process serves, so that the process's threads
for this work have a fixed maximum too. Each kind of work MAY have a pool of
its own, such as compiling modules and building Node definitions from them,
which load different code. Work that arrives while every thread of its pool is
busy MUST wait in its pool's queue, and MUST NOT start a thread beyond the
maximum. Work a thread asks for while it runs, such as a parse a resolve needs,
MAY run on that thread beside it instead of waiting in the queue.
Threads SHOULD start on demand, and SHOULD exit once they have been idle for a
while, since a thread keeps the memory of the largest file it handled. Each
thread SHOULD have a heap limit of its own. Work waiting for a thread, or
running on one, MUST NOT hold a database connection, or a queue of compiles
can take every connection from requests that compile nothing.

### 1.4. A thread changes where work runs, not its outcome

A transpile or parse on a thread MUST give the caller the same result, and the
same error, as running it in-process would. A thread that dies MUST fail only
the work it was running. Work on a thread MUST have a time limit: work that
runs past it MUST stop its thread and fail with an error naming the file, so
work that never ends can't hold a thread for the life of the process.

### 1.5. Collect facts during the compile

Code that needs facts about a compiled module, such as its import specifiers,
SHOULD collect them during the compile rather than parse the compiled output
again. A parse it does make is covered by §1.2.

### 1.6. Shared code takes the threaded implementation as an option

Code in `runtime-common` that transpiles or parses MUST keep an in-process
implementation, because the browser runs it too. The realm server MUST supply
the threaded implementation through an option, as `Realm` takes a
`moduleCompiler`. Code the browser loads MUST NOT import `node:worker_threads`.

### 1.7. JSON documents

`JSON.parse` of a JSON file within the realm's size limit for its kind MAY run
on the main thread.

## 2. Rationale

A thread blocked by one request stalls every request on the process, not just
the one that caused the work. In December 2026, a staging realm served bundled
`.js` files of about 2.8 million characters. Each compile took about 10
seconds. Requests for other realms on the same task waited the whole time and
finished together, and sign-in, which chains dozens of requests, hit a stall
almost every time. Babel's `transformAsync` returns a promise, but its parse,
transform and generate steps all run synchronously, so the stall can't be
shortened by awaiting it differently.

A worker thread moves the work without changing it. In a December 2026
measurement, a 2.3 million character bundle held the main thread for 3.4
seconds when compiled in-process. On a thread, the main thread's longest pause
during a 1.65 million character compile was 12 ms.

Each thread loads its own copy of Babel and the template compiler, so threads
cost memory. A bounded pool caps that cost, and a queue keeps a burst of
compiles from starting a thread per request.

ADR 064 §1.3 lets a Node process parse user JavaScript. This ADR decides which
thread of the realm server does it.

`JSON.parse` is native and linear, and the realm's size limits bound the
documents it reads, so moving it to a thread would cost more in copying than it
saves.

## 3. Considered options

- **A bounded pool of worker threads (chosen).** It moves the whole cost off
  the main thread, and the work and its result stay the same.
- **Yield inside the compile.** Babel offers no point to yield at: its
  transform runs to completion once started.
- **A size limit on compiled files.** It bounds the stall, but it refuses
  legitimate bundles, and a file just under the limit still stalls the
  process.
- **Cache compiles by content.** It removes repeated compiles, but the first
  compile of each file still stalls the process.
- **Child processes.** They isolate the work as well, but each costs a Node
  startup and more memory than a thread, for no isolation this work needs.
- **A thread per request.** It needs no queue, but a burst of compiles starts
  a copy of Babel for each one.
- **One pool for every kind of work.** It caps the threads with one number,
  but each thread would load every kind's code, and a burst of compiles would
  hold up the definition builds a request is waiting on.

## 4. Sources

- `packages/realm-server/lib/module-compile-pool.ts`, the pool, and
  `Realm#compileModule` in `packages/runtime-common/realm.ts`, added in #8445.
- `packages/realm-server/lib/node-definition-pool.ts`, the Node definition
  pool, and `packages/realm-server/lib/thread-pool.ts`, the machinery both
  pools share, added in #8648.

## 5. Remediation

Known gaps are listed in [remediation/074.md](remediation/074.md).

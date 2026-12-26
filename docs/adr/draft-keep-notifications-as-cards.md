---
status: proposed
date: 2026-12-24
scope:
  - packages/realm-server/lib/notifications/**
  - packages/realm-server/handlers/handle-notifications.ts
  - packages/realm-server/realm-procedures/procedures/notifications.ts
  - packages/runtime-common/notifications.ts
  - packages/base/notification.gts
  - packages/host/app/services/notifications.ts
---

# Draft. Keep each notification as a card, with Postgres as its working copy

A user's notifications are files in a realm of their own: for each, a
`Notification` card and two logs it is worked out from. Postgres holds the same
facts for the app to read quickly, and can be rebuilt from the files. Open tabs
are told of changes over one stream per user, which stores nothing. This covers
notifications only: AI sessions, sign-in and workspace updates stay on Matrix.

## 1. Decision

### 1.1. The logs are the record

Each notification MUST have two append-only logs in the user's
`/<username>/notifications/` realm: `events.jsonl`, what happened, and
`receipts.jsonl`, what the user did about it. Its state MUST be what replaying
them gives (`replayNotification`), and the code that changes a notification
MUST change it by applying one more line. The card says how the notification
stands, and MUST NOT hold anything the logs don't. How far the user has read
MUST stay in the receipts alone, which the card MUST NOT link to, so that
reading a notification doesn't have its card indexed and drawn again.

### 1.2. Postgres is a copy

Postgres MUST hold nothing about a notification that a rebuild from the realm
can't give back, apart from which changes are still to be written. A rebuild
MUST answer the same list as before: its order, read marks, what can be undone
and which events were told already. A test holds this.

### 1.3. How a change travels

A change MUST commit its log line, the state it leaves, its place in the queue
of realm writes and the `NOTIFY` that tells the other servers in one
transaction. The realm's files are written after it, grouped, and retried until
they are saved. No two servers MUST write one notification at a time. While its
oldest unwritten change is older than five minutes, a server logs an error.

### 1.4. The stream is a hint

The stream MUST carry whole notifications, each with its `rev`, and keep no
history. A tab MUST start listening before it reads the list, MUST ignore a
notification older than the one it holds, and MUST read the list again when it
reconnects or is told it may have missed something.

### 1.5. Who writes

Only the realm server MUST write a notifications realm: its owner may read it
and no one may write to it. A workspace a user made at that address before MUST
be left alone, neither written to nor read for a rebuild, since its writers
could make notifications up. Their notifications then stay in Postgres. A notification
MUST NOT be the authority on what it tells of. A sender keeps its own record,
such as the key limit and key approval notices.

The realm's own `realm.json` MUST keep it out of workspace lists
(`hiddenFromWorkspaceLists`) and of searches across realms
(`excludedFromFederatedSearch`). Code MUST NOT tell the realm by its address,
which a user could give a workspace of theirs.

### 1.6. Deleting and history

An update that never needed the user is deleted 30 days after it is resolved
or its time ran out.
Its files MUST go too, before its row does, or a rebuild would bring it back.
Each grouped write is one revision of the realm by `boxel-system`.

## 2. Rationale

Cards make notifications searchable, linkable and the user's own, and a rebuild
that is the same code as every change can't drift from it. Reading the panel
from Postgres means it never waits for an index pass. Several realm servers run
at once and overlap during a deploy, so the working copy has to be one they
share.

A stream that keeps no history has nothing to replay. A tab that replays old
events acts on what is no longer true.

## 3. Considered options

- **Cards as the record, Postgres as a copy (chosen).**
- **Postgres as the record, cards as a copy.** Rejected: the user's own files
  could lose facts without anyone noticing, and nothing would test them.
- **Only cards, found by a search.** Rejected: an index pass takes too long for
  something the user is waiting on, and each read mark would need one.
- **A SQLite file on each server.** Rejected: servers that overlap would each
  hold a different list.
- **Matrix.** Rejected for this: a room's timeline can't be edited into the
  state of one thread, and reading it back is slower than a query.

## 4. Consequences

- Marking something read writes one file. Grouping bounds it to one write for
  each notification a second.
- Losing Postgres loses at most what was not yet written.
- Each open tab holds a connection. A server ends a stream after 30 minutes,
  and the tab connects again, which checks its session again.
- Not decided here: whether tabs of one browser share a stream, and whether a
  notifications realm's history is worth keeping when its logs already are one.

## 5. Remediation

See [remediation/draft-keep-notifications-as-cards.md](remediation/draft-keep-notifications-as-cards.md).

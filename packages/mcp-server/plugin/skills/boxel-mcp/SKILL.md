---
name: boxel-mcp
description: Use when working in Boxel through its MCP connector (the `boxel_*` tools), from claude.ai, ChatGPT, Claude Desktop, Claude Code or Codex. Says which connector tool does what and how the tools differ from the `realm.*` script calls the other Boxel skills show. Read it before the first write.
---

# Boxel through the MCP connector

This copy can lag the server. When it differs from the connector's own tool list, or from `boxel_docs` topic `boxel-mcp`, the server wins.

The other Boxel skills teach card JSON, card queries, `.gts` definitions and themes. They show work as `realm.*` calls in a `run-realm-code` script, which only the Boxel app runs. Here, each of those jobs is a tool call.

With a local checkout of the workspace, use the `boxel` CLI; without one, use the connector.

Writing takes a tool that writes. When the connector's tool list has none, this connection can only read: say so to the user, and skip the sections below on writing.

## Tools

| Tool                    | What it does                                                                                                                                                                                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `boxel_list_workspaces` | Lists the workspaces you can open through this connection, each with its URL and your permission there (`read` or `write`). Start here.                                                                                                                                                                |
| `boxel_list_files`      | Lists the files and folders in one folder of a workspace, 100 a page, each with its path; pass a folder's path back as `folder` to look inside it.                                                                                                                                                     |
| `boxel_search_cards`    | Finds cards with a card query (`filter`, `sort`, `page`) when you know the card type or fields, in your workspaces or in realms you name, such as the catalog. Where a script calls `realm.cards.search`, call this.                                                                                   |
| `search`                | Finds cards, specs and files that match some text across your workspaces, best match first. Use it to find a file.                                                                                                                                                                                     |
| `boxel_card_schema`     | Lists the fields of a card type (`module`, `name`, as a card's `type` gives them): each field's kind, its type, and whether it is computed. Read the `.gts` for what a field means.                                                                                                                    |
| `boxel_view`            | Draws one card or file as the app shows it (`isolated`, `embedded` or `fitted`) and answers with the picture, to check that a template renders and looks right.                                                                                                                                        |
| `boxel_docs`            | Reads the Boxel skills: with no arguments, the topics; with `topic`, one skill or a file it links to, a page at a time; with `query`, the passages that match.                                                                                                                                         |
| `boxel_read_card`       | Reads one card by its URL: its fields (computed ones included), its `etag` and `contentVersion` for a later write, and what you may do to it (`can`). After a write, pass its writeId as `afterWrite` to read the card once that write has indexed. Where a script calls `realm.cards.get`, call this. |
| `fetch`                 | Reads any file by its URL as it is saved, such as a result's `id` from `search`: a file's text, or a card's `.json` file, cut to fit, with its `etag`. An image or other binary file answers with its metadata only. Where a script calls `realm.fs.readText`, call this.                              |
| `boxel_check`           | Says whether writes to one workspace indexed cleanly, by the workspace and the writeIds the writes answered with: `ok`, `errors` (listed), `pending`, `index-failed`, `unavailable` or `incomplete`, with what to do `next`.                                                                           |

## From scripts to tool calls

[references/runner-map.md](references/runner-map.md) names the tool for each `realm.*` call and how it behaves differently. A script's habits change too:

| In a script                                        | Through the connector                                                                                                                                                                                                  |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A loop that writes one card or file at a time      | One call that writes them all together, so they are saved, or refused, as one.                                                                                                                                         |
| Read a card, change it, write it back              | Read it with `boxel_read_card`, and send its `contentVersion` with the change. If someone changed it since, the write is refused rather than overwriting them.                                                         |
| Search inside the script that writes               | Search first, with `boxel_search_cards` or `search`, and write after you have read the results. Search can miss a card you have just written.                                                                          |
| Read a whole file to find one part                 | Read only what you need: `boxel_read_card` for a card's fields, `boxel_card_schema` for a type's fields, `fetch` for one file. Lists and searches come in pages; `fetch` cuts a long file to fit and says `truncated`. |
| Read a card again until it has indexed             | Read it once with the write's writeId as `afterWrite`.                                                                                                                                                                 |
| Return a value to see it                           | Each tool call answers its own result; nothing carries over between calls but what you pass in.                                                                                                                        |
| Work in the one workspace the app hands the script | Name the workspace or the URL in each call. `boxel_list_workspaces` lists the ones you can open, and whether you may write there.                                                                                      |

## After you write

Every write is saved when the tool returns. Never send the same write again because a check failed or is pending.

1. `.gts` and `.ts` files are linted and autofixed before they are saved; the write's result shows the autofixed text when it changed. Lint errors autofix can't repair refuse the write: fix what it names and write again.
2. A write answers how its indexing went: `ok`, `errors` (with the list), `pending` (still indexing), `index-failed`, or `unavailable` (your access can't check it: read it back).
3. On `pending`, call `boxel_check` with the write's `writeId`. It waits itself, so call it right away.
4. On `errors`, read each file it names again, fix it using its exact current text, and check again. After three rounds, stop and show the user what remains.
5. A `.gts` change reindexes every card of that type, so its check takes longer, and errors can appear on cards you didn't touch.
6. Search can miss what you just wrote. Read it by its URL, with `afterWrite`.
7. If a retry is refused as `already-exists` or `version-conflict`, your first attempt probably landed. Read it; don't write it again.
8. If an update is refused as `version-conflict`, read the cards it names again, apply your change to what they hold now, and send it with their new `contentVersion`.
9. If a result says `saved: unknown`, or you lost the answer, read the target before retrying. Always read before running an operation again.

## Reading the skills here

- A skill's links are relative to its own folder: for a link to `references/design-playbook.md` in skill `boxel`, pass topic `boxel/references/design-playbook.md`.
- A long topic comes in pages: the result says `page` and `pages`, and `next` says how to read the rest.
- Search with `query` when you don't know which skill covers something, then read the topic a passage names.

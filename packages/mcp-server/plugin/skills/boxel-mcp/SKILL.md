---
name: boxel-mcp
description: Use when working in Boxel through its MCP connector (the `boxel_*` tools), from claude.ai, ChatGPT, Claude Desktop, Claude Code or Codex. Says which connector tool does what and how the tools differ from the `realm.*` script calls the other Boxel skills show. Read it before the first write.
---

# Boxel through the MCP connector

This copy can lag the server. When it differs from the connector's own tool list, or from `boxel_docs` topic `boxel-mcp`, the server wins.

The other Boxel skills teach card JSON, card queries, `.gts` definitions and themes. They show work as `realm.*` calls in a `run-realm-code` script, which only the Boxel app runs. Here, each of those jobs is a tool call.

With a local checkout of the workspace, use the `boxel` CLI; without one, use the connector.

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
| `boxel_create_cards`    | Creates up to 50 cards in one workspace in one call, all or nothing, each at the `path` you name; cards in the call link to each other by path (`data.lid`). Answers what was `saved` apart from how its indexing went. Where a script creates cards one by one, send them all in one call.            |

## Writing

- A write is saved when its call returns. Its answer says what was `saved`, and separately whether it indexed cleanly: `checks` is `ok`, `errors` (listed in `errors`), `pending` or `unavailable`, and `next` says what to do.
- Never send a saved write again. While a write is `pending`, call `boxel_check` with the `writeId` it answered; don't write again.
- Fix what `errors` names with the exact current text, then check again. Stop after three rounds and show the user.
- Send many cards in one `boxel_create_cards` call. The skills show scripts that create cards one at a time in a loop; here that is one call per batch, never one call per card.
- A write refused `already-exists` after a retry was saved by the earlier attempt: read it instead of writing it again.
- Some workspaces choose the paths of the cards you create. Each saved card then gives the path you asked for as `requested`, and creating them again makes second copies, so read before retrying.

## Reading the skills here

- A skill's links are relative to its own folder: for a link to `references/design-playbook.md` in skill `boxel`, pass topic `boxel/references/design-playbook.md`.
- A long topic comes in pages: the result says `page` and `pages`, and `next` says how to read the rest.
- Search with `query` when you don't know which skill covers something, then read the topic a passage names.

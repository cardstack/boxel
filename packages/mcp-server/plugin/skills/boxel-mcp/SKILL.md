---
name: boxel-mcp
description: Use when working in Boxel through its MCP connector (the `boxel_*` tools), from claude.ai, ChatGPT, Claude Desktop, Claude Code or Codex. Says which connector tool does what and how the tools differ from the `realm.*` script calls the other Boxel skills show. Read it before the first write.
---

# Boxel through the MCP connector

This copy can lag the server. When it differs from the connector's own tool list, or from `boxel_docs` topic `boxel-mcp`, the server wins.

The other Boxel skills teach card JSON, card queries, `.gts` definitions and themes. They show work as `realm.*` calls in a `run-realm-code` script, which only the Boxel app runs. Here, each of those jobs is a tool call. This is your surface skill: where another skill says "in the app, …; elsewhere, see your surface skill", do what this skill says.

With a local checkout of the workspace, use the `boxel` CLI; without one, use the connector.

Writing takes a tool that writes. When the connector's tool list has none, this connection can only read: say so to the user, and skip the sections below on writing.

## Tools

| Tool                     | What it does                                                                                                                                                                                                                                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `boxel_list_workspaces`  | Lists the workspaces you can open through this connection, each with its URL and your permission there (`read` or `write`). Start here.                                                                                                                                                                                                                   |
| `boxel_list_files`       | Lists the files and folders in one folder of a workspace, 100 a page, each with its path; pass a folder's path back as `folder` to look inside it.                                                                                                                                                                                                        |
| `boxel_search_cards`     | Finds cards with a card query (`filter`, `sort`, `page`) when you know the card type or fields, in your workspaces or in realms you name, such as the catalog. Where a script calls `realm.cards.search`, call this.                                                                                                                                      |
| `search`                 | Finds cards, specs and files that match some text across your workspaces, best match first. Use it to find a file.                                                                                                                                                                                                                                        |
| `boxel_card_schema`      | Lists the fields of a card type (`module`, `name`, as a card's `type` gives them): each field's kind, its type, and whether it is computed, and the operations the type declares. Read the `.gts` for what a field means.                                                                                                                                 |
| `boxel_view`             | Draws one card or file as the app shows it (`isolated`, `embedded` or `fitted`) and answers with the picture, to check that a template renders and looks right.                                                                                                                                                                                           |
| `boxel_docs`             | Reads the Boxel skills: with no arguments, the topics; with `topic`, one skill or a file it links to, a page at a time; with `query`, the passages that match.                                                                                                                                                                                            |
| `boxel_read_card`        | Reads one card by its URL: its fields (computed ones included), its `etag` and `contentVersion` for a later write, and what you may do to it (`can`). After a write, pass its writeId as `afterWrite` to read the card once that write has indexed. Where a script calls `realm.cards.get`, call this.                                                    |
| `fetch`                  | Reads any file by its URL as it is saved, such as a result's `id` from `search`: a file's text, or a card's `.json` file, with its `etag`. A long file comes in pages: pass `metadata.nextOffset` as `offset` to read on. An image or other binary file answers with its metadata only. Where a script calls `realm.fs.readText`, call this.              |
| `boxel_check`            | Says whether writes to one workspace indexed cleanly, by the workspace and the writeIds the writes answered with: `ok`, `errors` (listed), `pending`, `index-failed`, `unavailable` or `incomplete`, with what to do `next`. With `deep`, also loads up to five of the modules the writes' indexing rewrote, those that import what was written included. |
| `boxel_create_files`     | Creates up to 20 new files in one workspace in one call, all or nothing: `.gts` definitions, `.json` cards, any text file. Code files are linted and autofixed first. A path that holds a file is refused.                                                                                                                                                |
| `boxel_create_cards`     | Creates up to 50 cards in one workspace in one call, all or nothing, each at the `path` you name; cards in the call link to each other by path (`data.lid`). Answers what was `saved` apart from how its indexing went. Where a script creates cards one by one, send them all in one call.                                                               |
| `boxel_upload_file`      | Stores one binary file (an image, audio, video, a PDF) at a path, from base64 (up to 2 MB), a public https URL (up to 10 MB) or a file the user attached; it replaces a file already there. Use it for binary files, not for a card's JSON or a `.gts`.                                                                                                   |
| `boxel_edit_file`        | Edits one file by exact text: `edits: [{ oldText, newText }]`, applied in order, all or none, from the `etag` `fetch` gave (or `boxel_create_files` in `fixed`), for a file of any length up to the workspace's limit. Lints a module with autofix first and refuses errors it can't fix. Answers what was `saved` and how it `checks`.                   |
| `boxel_create_workspace` | Creates a new workspace on your list, by `name` and an optional `endpoint` (the last segment of its URL, made from the name when not given), and answers its URL. Safe to retry: an endpoint that exists is refused `already-exists`.                                                                                                                     |
| `boxel_update_cards`     | Changes named fields and links on up to 200 cards of one workspace in one call, all or none, each from the `contentVersion` you read it at. A card that changed since is refused `version-conflict` with its new version in `stale`, and nothing is saved. Answers what was `saved` and how it `checks`.                                                  |
| `boxel_invoke_operation` | Runs one of a card's operations by name (`card`, or `type` with `workspace` for a create or a saved search), with its params in `payload`. A read answers its `result`; a write answers what was saved and its check, as the other write tools do. Not safe to retry: read the target first.                                                              |
| `boxel_delete`           | Removes one card or file, by its path and the `etag` you read (`boxel_read_card`'s `etag` or `contentVersion`, or `fetch`'s `metadata.etag`). Final: delete only what the user asked to remove. What changed since is refused `version-conflict`. `checks` names cards that used a definition you removed.                                                |

## From scripts to tool calls

[references/runner-map.md](references/runner-map.md) names the tool for each `realm.*` call and how it behaves differently. A script's habits change too:

| In a script                                          | Through the connector                                                                                                                                                                                                             |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A loop that writes one card or file at a time        | One call that writes them all together, so they are saved, or refused, as one: `boxel_create_files`, `boxel_create_cards` or `boxel_update_cards`.                                                                                |
| Read a card, change it, write it back                | Read it with `boxel_read_card`, and send its `contentVersion` with the change. If someone changed it since, the write is refused rather than overwriting them.                                                                    |
| Search inside the script that writes                 | Search first, with `boxel_search_cards` or `search`, and write after you have read the results. Search can miss a card you have just written.                                                                                     |
| Read a whole file to find one part                   | Read only what you need: `boxel_read_card` for a card's fields, `boxel_card_schema` for a type's fields, `fetch` for one file. Lists and searches come in pages; `fetch` cuts a long file to fit and says `truncated`.            |
| Read a card again until it has indexed               | Read it once with the write's writeId as `afterWrite`.                                                                                                                                                                            |
| Return a value to see it                             | Each tool call answers its own result; nothing carries over between calls but what you pass in.                                                                                                                                   |
| Work in the one workspace the app hands the script   | Name the workspace or the URL in each call. `boxel_list_workspaces` lists the ones you can open, and whether you may write there.                                                                                                 |
| Run in another realm, such as the catalog or Pret UI | Name the realm in the call. A realm's prefix name works as its URL does: `realms: ["@cardstack/catalog/"]` in `boxel_search_cards`, and `fetch` with `@cardstack/pretui/components/<name>.md` for a Pret UI component's write-up. |

### Runner calls with no tool

- `realm.fs.copy`: for a text file, `fetch` it, then write it with `boxel_create_files`, unless the read was `truncated`.
- `realm.operations.invokeBatchOperation`: nothing runs several operations all or nothing. `boxel_invoke_operation` runs one at a time; plain field changes to many cards can go in one `boxel_update_cards` call.
- `realm.index.*`: no tool reindexes. Tell the user when a card needs indexing again.
- `realm.transform`, `realm.resolve`, `realm.web.*` and `realm.images.generate`: run in the app's script runtime. Do the work yourself, or ask the user to run it in the Boxel app.
- `realm.ui.*`, `room.*`, `realm.ask`, `realm.plan`, `realm.activity`, `realm.progress.*` and `console.*`: these act on the Boxel app or its chat. Skip them, or ask the user in the chat.
- `realm.workspaces.delete`, `realm.hostURLs.*` and `realm.automations.*`: no tool does it. Tell the user it has to be done in the Boxel app.

## Writing

- A write is saved when its call returns, and answers `saved` apart from `checks`, how indexing went. Never send a saved write again.
- Follow `next`. On `errors`, fix what they name with the file's exact current text, then check again; after three rounds, show the user.
- On `pending`, call `boxel_check` with the writeId; don't write again. On `saved: 'unknown'`, read what you wrote before retrying.
- Create cards of types that exist with `boxel_create_cards`, all in one call. Use `boxel_create_files` for `.gts` and other files, or when a new card type and its cards must be saved together.
- Read `boxel_card_schema` for a card's type first and send only the fields it lists: an attribute or relationship the type doesn't declare isn't saved. `boxel_create_cards`, `boxel_update_cards` and `boxel_invoke_operation` name it under the card's `droppedAttributes` or `droppedRelationships`; other writes drop it without an error.
- Create every new file of a change in one `boxel_create_files` call, put every change to one file in one `boxel_edit_file` call, and update many cards in one `boxel_update_cards` call. The skills show scripts that loop over writes; here, batch them.
- A `.gts` change reindexes everything that depends on it: cards of that type, types that extend or use it, and their cards. Its check takes longer, and errors can appear on cards you didn't touch.
- On `version-conflict`, re-read the cards in `stale`, reconcile your change with what they hold now, and send it again with their new `contentVersion`.
- `.gts`, `.ts`, `.js` and `.gjs` files are linted before saving. An error autofix can't repair saves nothing.
- Card definition syntax Boxel doesn't support is saved all the same, and comes back in `definitionSyntax`: each finding has the file's `path`, the `source` line, and a `message` that says what to change and links to the rule. Fix what you wrote; after three rounds, show the user. Tell the user about findings in code you weren't asked to change, and leave that code alone. A file in `definitionSyntaxUnlisted` has findings that didn't fit in the answer; the next edit of it lists them. Lint skipped each file in `notLinted`, so nothing checked it: tell the user the reason its `message` gives. Lint checked each file in `importsNotChecked` without the modules it imports, so a problem with a parent, field type or BXL helper from one may be missing: tell the user that too. The next edit of the file checks it again.
- A card `.json` is stored as the realm formats it, not as you sent it. Files `boxel_create_files` saved with other text than you sent, from autofix or that formatting, come back in `fixed` with the text saved and its `etag`, so edit from that text with that `etag`. One listed without them: read it before editing it.
- If a retry of `boxel_create_files` or `boxel_create_cards` is refused as `already-exists`, your first attempt probably landed. Read it; don't write it again.
- Some workspaces choose the paths of the cards you create. Each saved card then gives the path you asked for as `requested`, and creating them again makes second copies, so read before retrying.
- A tool says in its description whether a retry is safe. `boxel_invoke_operation` is not: an operation can append, so running it twice can write twice.
- Find a type's operations and their params with `boxel_card_schema`.

## Reading the skills here

- A link is relative to the folder of the file that holds it. A link to another skill, such as `../catalog-reuse/SKILL.md`, works as written. A link within the same skill needs the skill's path: for `references/design-playbook.md` in skill `boxel`, pass topic `boxel/references/design-playbook.md`, and for `../SKILL.md` in `boxel-design/references/`, pass `boxel-design/SKILL.md`.
- A long topic comes in pages: the result says `page` and `pages`, and `next` says how to read the rest.
- Search with `query` when you don't know which skill covers something, then read the topic a passage names.

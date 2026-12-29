---
name: runner-calls
description: Use when a Boxel skill shows a `realm.*` call or a `run-realm-code` script and you are working from a terminal with the `boxel` CLI. Names the `boxel` command for each runner call, how it behaves differently, and what to do about runner calls no command does.
---

# Runner calls from the CLI

The other Boxel skills teach card JSON, card queries, `.gts` definitions and themes. They show work as `realm.*` calls in a `run-realm-code` script, which only the Boxel app runs. From a terminal, each of those jobs is a `boxel` command, or an edit to a local checkout that `boxel realm push` sends.

[references/runner-map.md](references/runner-map.md) names the command for each `realm.*` call and how it behaves differently.

## From scripts to commands

| In a script                                        | With the CLI                                                                                                                                                                                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A loop that writes one card or file at a time      | Write the files into a local checkout (`boxel realm pull`), then send them all with one `boxel realm push`. For one or two files, `boxel file write` each.                                                |
| Read a card, change a field, write it back         | Read its `.json` with `boxel file read`, change it, and write the whole file back with `boxel file write`. No write checks a version, so read right before you write when someone else may edit the card. |
| Search inside the script that writes               | Search first with `boxel search`, and write after you have read the results. Search can miss a card you have just written: run `boxel realm wait-for-ready` before a search that must see it.             |
| Read a card again until it has indexed             | Check the write once: `boxel realm indexing-errors --touched-by <client-request-id>` after `boxel file write`, or `boxel realm wait-for-ready` after a push.                                              |
| Work in the one workspace the app hands the script | Name the realm in each command with `--realm` or its URL. `boxel realm list --all-accessible` lists the ones you can open.                                                                                |

What to do after a write, and how to check it, is in "After you write" in [`/boxel-cli:file-ops`](../file-ops/SKILL.md#after-you-write) for one file and [`/boxel-cli:realm-sync`](../realm-sync/SKILL.md#after-you-write) for a push.

## Runner calls with no command

- `realm.fs.copy`: `boxel file read` the file into a local file, then `boxel file write <new-path> --file <local-file>`. Don't pipe one into the other: `file write` reads stdin as text, which corrupts a binary file.
- `realm.fs.download`: download the file with your own tools, then `boxel file write <path> --file <downloaded-file>`.
- `realm.operations.capabilities`: no command asks what you may do. Try the command; a refusal says what you may not do.
- `realm.operations.invokeBatchOperation`: nothing runs several operations all or nothing. `boxel operations invoke` runs one at a time.
- `realm.transform`, `realm.resolve`, `realm.web.*` and `realm.images.generate`: run in the app's script runtime. Do the work yourself, or ask the user to run it in the Boxel app.
- `realm.ui.*`, `room.*`, `realm.ask`, `realm.plan`, `realm.activity`, `realm.progress.*` and `console.*`: these act on the Boxel app or its chat. Skip them, or ask the user in the chat.
- `realm.automations.*`: no command runs, previews or switches on an automation. Tell the user it has to be done in the Boxel app.

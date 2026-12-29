// The CLI's call map: which `boxel` command does the job of each `realm.*`
// call the Boxel skills show in `run-realm-code` scripts, and how it behaves
// differently. `pnpm build:plugin` writes it into the `runner-calls` skill as
// `references/runner-map.md`, in the shape of the connector's map
// (`packages/mcp-server/scripts/build-plugin.ts`).
//
// `replaces` names runner calls without their `realm.` prefix, as the
// runner's `METHOD_REACH` does. A command with none is one the skills'
// write → check → fix loop needs that no runner call matches; `differs` then
// says what it is for. Runner calls no command does are listed by hand in the
// skill's SKILL.md.

export interface RunnerMapEntry {
  // The command's path under `boxel`, as `boxel --help` spells it.
  command: string;
  replaces: string[];
  differs: string;
}

export const RUNNER_MAP: RunnerMapEntry[] = [
  {
    command: 'file read',
    replaces: ['cards.get', 'fs.readText', 'fs.exists'],
    differs:
      "Reads one file by its realm-relative path as it is saved, so a card comes back as its `.json` file: its own attributes and links, without computed fields or the cards it links to. A file that doesn't exist exits 1, which is how to ask whether it exists.",
  },
  {
    command: 'search',
    replaces: ['cards.search', 'entries.search'],
    differs:
      "Takes the same card query as JSON in `--query`, across every realm named with `--realm` and no others: name the catalog with `--realm` to search it. Without a filter on a card type it lists plain files too. Run `boxel realm wait-for-ready` first when it must see what you just wrote: search can miss a write that hasn't indexed.",
  },
  {
    command: 'file write',
    replaces: ['fs.writeText', 'fs.writeBytes', 'fs.replace', 'cards.update'],
    differs:
      "Writes one whole file a run, from stdin or `--file`, and replaces a file already at the path: it never refuses one, and checks no version, so read the file first when someone else may have changed it. Stdin is read as text, so send a binary file only with `--file <local-file>`. There is no edit by text and no merge of card fields: change the file locally and write it whole. It doesn't lint, so lint a `.gts` first with `boxel file lint <path> --realm <realm-url> --file <local-file> --fix`. It prints the client request id to check the write with `boxel realm indexing-errors --touched-by`.",
  },
  {
    command: 'realm push',
    replaces: ['fs.writeText', 'fs.writeBytes', 'fs.replace', 'cards.update'],
    differs:
      "Writes every changed file of a local checkout in one run, where a script writes one file a call. It uploads nothing when a file changed both locally and on the realm since the last pull. In a directory that was never pulled, or with `--force`, it replaces the realm's copies without checking. `boxel realm pull` replaces local files the same way, so pull into an empty directory before you edit, and copy in any edits you already made. It exits 2 when some uploads failed, which the output lists. It prints no client request id: check its writes with `boxel realm wait-for-ready`, then `boxel realm indexing-errors` for the whole realm.",
  },
  {
    command: 'file delete',
    replaces: ['fs.delete'],
    differs:
      'Removes one file a run, by its realm-relative path, with no version check and no confirmation. Always give the extension: a path with none that matches no file deletes the first of `.js`, `.gjs`, `.ts`, `.gts` and `.json` beside it, so deleting it twice removes another file. The app asks the user before a script deletes; here, delete only what the user asked to remove. `boxel realm revert` can bring it back.',
  },
  {
    command: 'file list',
    replaces: ['fs.list', 'fs.exists'],
    differs:
      'Lists every file in the realm, not one folder. To ask whether one file exists, look for its path here, or `boxel file read` it.',
  },
  {
    command: 'capture',
    replaces: ['capture'],
    differs:
      'Renders one card, or a batch from `--spec`, and writes the image files into `--out` (or prints their URLs with `--url-only`); open the files to look at them. `--format` takes `isolated`, `embedded` or `fitted` (with `--envelope`), and `--full-page` and `--target` work as in the runner. There is no limit of 3 a run.',
  },
  {
    command: 'operations invoke',
    replaces: ['operations.invoke'],
    differs:
      'Runs one operation on a card by its URL, or on a type as `<module>#<Class>`, with its params as JSON in `--params`. The CLI counts as interactive: an operation that sends a key is refused unless its approval covers interactive use. Not safe to retry: read the target before running it again.',
  },
  {
    command: 'realm create',
    replaces: ['workspaces.create'],
    differs:
      'Takes the realm name (its URL endpoint) and a display name, both required, and adds the realm to your workspace list. Run `boxel realm wait-for-ready` before writing to it.',
  },
  {
    command: 'realm remove',
    replaces: ['workspaces.delete'],
    differs:
      'Deletes the realm and its files on the server, after a confirmation `--yes` skips. Run it only when the user asked to remove the realm.',
  },
  {
    command: 'file touch',
    replaces: ['index.reindex', 'index.invalidate', 'index.fullReindex'],
    differs:
      "Reindexes files by saving each with an edit that changes nothing it means, which indexes it and what depends on it again. Each touch is a write: a revision in the realm's history, with no version check against someone else's edit; `--all` touches every `.json` and `.gts` in the realm. It skips other extensions.",
  },
  {
    command: 'realm cancel-indexing',
    replaces: ['index.cancelJob'],
    differs:
      "Cancels the realm's running index jobs, and its queued ones with `--cancel-pending`, rather than one job by its id.",
  },
  {
    command: 'realm mount',
    replaces: ['hostURLs.mount'],
    differs:
      'Mounts any realm you administer, by its URL, at a host URL or its Boxel Space URL (`--space`), not only the workspace a script runs in.',
  },
  {
    command: 'realm unmount',
    replaces: ['hostURLs.unmount'],
    differs:
      'Unmounts any realm you administer, by its URL, from a host URL. Mark another host URL canonical first when you unmount the canonical one.',
  },
  {
    command: 'realm wait-for-ready',
    replaces: [],
    differs:
      "No script call waits: the app's own check waits on each write. This waits for the whole realm to finish indexing, and stops at once with the reason when the realm's index failed. Run it after a push, before a read or search that must see the writes.",
  },
  {
    command: 'realm indexing-errors',
    replaces: [],
    differs:
      "No script call: the app checks a script's writes itself. With `--touched-by` and the client request id `boxel file write` printed, it says how that one write indexed; without it, it lists the realm's indexing errors.",
  },
  {
    command: 'file lint',
    replaces: [],
    differs:
      "No script call: the app lints a module before it saves. `boxel file write` doesn't, so lint a `.gts` before writing it, with `--file <local-file> --fix` to lint and fix the local copy.",
  },
  {
    command: 'realm pull',
    replaces: [],
    differs:
      'No script call: a script reads the realm where it runs. This copies the realm into a local directory, where you read and edit files with your own tools, then `boxel realm push` them back.',
  },
];

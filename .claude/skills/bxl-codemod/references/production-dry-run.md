# Dry-run the codemod over production

`scripts/rank-codemod-blockers/run.sh` runs the codemod over every production realm without writing anything, and ranks what keeps cards off the Node indexer by how many index rows it holds back. Use it to decide which JavaScript pattern the translator should learn next, and which definitions are worth rewriting by hand.

## Run it

It needs a current `claude-prod` session with more than an hour left, which `aws-access` says how to get. From the root of the repo:

```sh
scripts/rank-codemod-blockers/run.sh > "$TMPDIR/ranking.md"
```

- It reads every realm's files from EFS and one count of the index rows from the database, both read-only. Progress goes to stderr. Expect it to take about half an hour and 4 GB of memory.
- `--json` prints every name, class, function and realm. The Markdown lists the first 50 of each; `--top <n>` changes that.
- `DB_PORT` and `FS_PORT` choose the local ports of its tunnels, for when another session holds the default ones.

**The output is private.** It holds the names of people's realms, classes, fields and methods. Post it on the Linear issue, and keep every name and count from it out of pull requests, commits and code.

## Check that the run is complete

Read the list at the top first:

- **Not read** counts the realm directories, files and requests that gave nothing. Failed requests mean the run is incomplete, so run it again. A few missing directories are realms that no longer have files. A module nested too deeply to parse counts as missing.
- **Rows whose type was found** leaves out rows whose own module is gone from the realm's files, doesn't parse, or no longer has the export. The codemod can't help those, and they aren't in the ranking.

## Read the ranking

A row is held back when the card's own definition, or one its indexing reads, has a reason the resolver rejects. The definitions it reads are its parents, the types of the fields it contains, and the types of the links that a `searchable` route or a formula follows. Those routes are the card's own: a linked card's `searchable` fields aren't followed. A link that is only stored doesn't hold a row back.

- **Rows it alone holds back** is what supporting the code would gain by itself. The tables are sorted by it.
- **Rows that reach it** also counts rows that something else on the same list holds back too. Supporting only this code leaves those where they are.
- **Classes and functions** ranks the code itself, with the fields at fault. A definition with three such fields is one entry, so its rows alone are what rewriting that definition would gain. A function is listed apart from the cards whose formulas call it.
- **A code with many rows in few classes and functions** is usually one shared definition. Rewriting that definition is cheaper than teaching the translator the pattern.
- **Codes that come together** hold back rows that are alone under neither. When two codes near the top both have many rows and few alone, look for a definition with both.
- **Names** splits `method-call`, `unsupported-builtin` and `new-expression` by what the code calls. A name is alone when the row has no other reason of any code. A method is listed as `.name`, whatever it is called on.
- **From the catalog, from copies, from other code** says whose code is at fault. A fix to a catalog definition reaches the rows from the catalog as soon as the catalog deploys. A copy is a module, class or function outside the catalog with exactly the catalog's text, which that fix doesn't reach. A copy somebody edited counts as other code. A row can count under more than one.
- **`module-error`** is a module or an icon that another definition needs and that is missing, doesn't parse, or lacks an export asked of it. Its author has to fix it.
- **An object passed to a rejected method, builtin or constructor**, such as the options of `toLocaleDateString`, counts as part of the call. One passed to an author's function (`helper-call`) is counted as its own reason. The codemod's report and the comments it leaves name `object-literal` as well.

The counts are estimates, because rows are grouped by type and no card's data is read:

- **Too low** for a card with a JavaScript body the translator rejects. What that body reads through a link isn't known, so a second reason behind the link shows only once the body translates. Run it again after a pattern ships instead of adding up rows from an old ranking.
- **Too low** for a link or contained value that holds a subtype of its declared type, such as `linksTo(() => CardDef)`. The indexer reads the type the value names, and the ranking knows only the declared one. Running it again doesn't show these.
- **Too high** for a card whose links are empty, since every link is taken as set.

The last table says what the codemod would do to each realm's definitions, with the outcomes and codes of the [report](../../bxl-engine/SKILL.md#converting-a-whole-realm-and-its-report). It counts definitions, whether or not they have cards. Published realms aren't in it, because each is a copy of a realm that is, but their rows count in the tables above.

[`translator-reasons.md`](../../bxl-engine/references/translator-reasons.md) says what each code means and what it would take to translate it.

---
name: bxl-codemod
description: >-
  Convert the JavaScript `computeVia` fields of a realm on this machine to BXL
  formulas with `mise run codemod:bxl`: a realm checked into a repo, such as
  `packages/experiments-realm` or a boxel-catalog checkout, a workspace synced
  with the Boxel CLI, or, by its URL, a realm the local dev stack serves that
  is in no checkout. Covers finding the realms to convert, the
  dry run and its report, mapping the other realms the modules import
  (`--map`), guarding fields whose value would change when an input is empty,
  writing the result (`--write`, `--allow-dirty`), what to do about
  each `@boxel-codemod` comment and each reason code, showing that the realm's
  cards still index the same, and linting the result. Also covers cards declared
  inside test files, and a synced
  workspace whose realm the platform converted already: pull first, then convert
  local edits. Also covers dry-running the codemod over every production realm,
  and reading its ranking of which reason codes, methods and definitions hold
  the most index rows back. Use when asked to run the codemod, convert a realm,
  card or `computeVia` to BXL, resolve `@boxel-codemod` comments, explain a
  conversion report, or decide which JavaScript pattern the translator should
  support next. For the codemod's own code, use `bxl-engine`.
---

# Convert a local realm to BXL

**Rollout stage:** this skill applies to stages 1 (shadow) and 2 (Node with browser fallback) of the Indexing Speed Up rollout. The browser runs both JavaScript and BXL computed fields in both, so a partly converted realm works. [`docs/card-definition-syntax.md`](../../../docs/card-definition-syntax.md#which-rollout-stage-this-describes) says which stage is current and what a field left in JavaScript means in each. In stage 3, cards that use one become error rows.

`mise run codemod:bxl` rewrites each JavaScript `computeVia` it can translate as a formula in place, adds BXL versions of the shared functions those fields call, and comments what it can't convert. Give it one of two things:

- **A directory** on this machine. It needs no running stack.
- **The URL of a realm that a realm server on this machine serves**, for a dev-stack realm that isn't in a checkout. It reads and writes the realm through its API.

It refuses the URL of a deployed realm. The platform converts those, not this task.

To see what the codemod would do to every production realm, and which reasons keep the most cards off the Node indexer, read [`references/production-dry-run.md`](references/production-dry-run.md). That run is read-only and private.

## 1. Find the realm

A realm's root is a directory with a `realm.json`, or the `.boxel-sync.json` the Boxel CLI leaves in a synced workspace.

```sh
git ls-files '*realm.json'                     # realms checked into this repo
grep -rl --include='*.gts' computeVia <directory>
BOXEL_PROFILE=<id> boxel realm list            # realms a local stack serves
```

- **Leave `packages/base` as it is.** It is platform code, not a realm to convert.
- **Leave a card that exists to show or test a JavaScript `computeVia`.** The task has no option to skip a file, so restore it after writing, mark the field with a [`@js-compute-fixture` comment](#8-cards-declared-in-test-files), and say so in the pull request. A second run still reports such a file, and that is the only change it should.
- **A fixture directory with no `realm.json`** gets its root from whoever serves it, as `packages/ai-assistant-evals/eval-realm` does. Add one that holds `{}` for the run, and remove it afterwards.
- **The task reads realm files, not cards declared in a test file.** For those, see [Cards declared in test files](#8-cards-declared-in-test-files).
- **boxel-catalog is its own repo.** Convert a checkout of it in a pull request there, after loading `catalog-pairing`. `packages/catalog/contents` is a clone that boxel's git ignores.

### A realm the dev stack serves

Use the URL only for a realm that is in no directory you keep, such as a workspace you made in the local app. When the realm is served from a checkout, as `https://localhost:4201/experiments/` is, convert the directory instead: git can then undo the change.

```sh
mise run codemod:bxl -- https://localhost:4201/<user>/<realm>/ --profile <id>
```

- **It signs in with the Boxel CLI's profile:** the one `--profile` or `BOXEL_PROFILE` names, or else the active one. The profile must be for the realm server that serves the realm. `boxel profile list` shows the profiles you have, and `boxel profile add` makes one. The task never asks for a token or prints one.
- **The user needs `write` on the realm** for `--write`, and `read` for a dry run.
- **Give the realm's root,** not a directory in it.

### A synced workspace

Pull before you convert, because the platform may have converted the realm already. If it has, converting your old copy as well leaves two versions of the same change to reconcile.

`boxel realm pull` replaces every local file with the realm's copy, without a warning. So when some edits aren't pushed yet:

1. Commit the directory to git, or copy it somewhere else.
2. Run `boxel realm pull <realm URL> <directory>`.
3. Put your edits back on top of the pulled files.
4. Run the codemod. It converts only what is still JavaScript, so it leaves the platform's formulas as they are.
5. Push as usual.

## 2. Dry run

```sh
mise run codemod:bxl -- packages/experiments-realm > /tmp/report.md
```

Nothing is written without `--write`. The report goes to stdout, as Markdown or with `--json` as JSON, and the list of files that would change goes to stderr. The whole catalog takes a minute or two.

- **A directory inside a realm** converts only the modules in it, as part of that realm. The rest of the realm is read and never changed. A directory in no realm is refused.
- **Left alone:** files that `.gitignore` or `.boxelignore` ignore, `node_modules`, directories whose name starts with a dot, symbolic links, and a realm nested in the directory, which stderr names. Convert that one by itself.

With a realm's URL, the modules are the ones the realm lists, which leaves out what its `.gitignore` and `.boxelignore` ignore.

### Map the other realms

A field that calls a function from another realm, or whose type is from one, can be judged only when the codemod can read that realm. The base, openrouter and Pret UI realms are read from this repo. Give a directory for each other one, by the realm's prefix or URL as the imports spell it:

```sh
mise run codemod:bxl -- packages/experiments-realm \
  --map @cardstack/catalog/="$HOME/codez/boxel-catalog"
```

Give the realm's own address the same way when its modules import each other by it. The catalog's do:

```sh
mise run codemod:bxl -- ../boxel-catalog --map @cardstack/catalog/=../boxel-catalog
```

A synced workspace's own address comes from its `.boxel-sync.json`. With neither, the report calls the realm `https://realm.invalid/<directory>/`, which affects nothing else.

With a realm's URL, a realm you don't map is read from the same machine's realm servers when the profile's user can read it, so most need no `--map`. One the user can't read is reported as one the codemod has no directory for. If its server fails, the task stops.

Mapped realms are only read. Use a checkout at the revision the realm runs against: the codemod trusts what it finds there.

## 3. Read the report

Read these sections first, because they say whether the rest can be trusted:

- **Imports that could not be read.** For "wasn't given a directory", map the realm and run again. An import from a CDN says the same but has no realm to map, and a field that calls it stays JavaScript. The import can also be of a field's type: see [Guard what can be empty](#guard-what-can-be-empty). "File not found" is a wrong path or a stale checkout.
- **Files left alone.** A module with a syntax error is skipped, and its fields aren't counted.

Then:

- **What you need to change** groups the fields left by reason code. Each has a comment in the code after `--write`. When the fault is inside an imported helper, the comment is in the helper's module, and there is none if this run doesn't convert that module: the report names it.
- **Functions that need a BXL version first** are in a realm or a file this run may not change. For one in the same realm, convert the realm's root instead of a directory in it. For one in another realm, add the helper there first, in that realm's own pull request, then run again.
- **Constants copied into formulas:** each formula holds the constant's value. A later edit to the constant doesn't reach it.

A converted definition has nothing left for the codemod to do. That doesn't promise the Node indexer handles its cards, which depends on everything they reach. `bxl-engine` ("Converting a whole realm, and its report") documents every field of the JSON.

### Guard what can be empty

A card can leave out a value that a field reads. The JavaScript reads that as `undefined` and the formula as `null`, so the two can give different values. The same goes for a callback that returns nothing on some path, as in `map((x) => { if (x.ok) return x.n; })`. The report lists the converted fields where that happens, in three sections:

- **Fields that give a wrong value when an input is empty.** The formula gives a date, a number or an order that looks right, such as 1970 for `new Date(this.due)`. Guard every one before `--write`.
- **Fields that become null when an input is empty.** Where the JavaScript gives `undefined`, card-api gives the field its empty value: an empty list, a new instance of a compound type such as `Money`, or `false` for a `BooleanField`. The formula gives `null`. Code that loops over the field or reads a property of it can fail, and a search for `false` misses the card. Guard every one before `--write`, as in `this.friend?.pets ?? []`, `this.friend?.price ?? new Money()` or `this.friend?.active ?? false`.
- **Fields that say "null" when an input is empty.** The text says "null" where it said "undefined". Guard the ones whose text people read.

The report shows the guard for each kind. "Because of" a file means a shared function there converts the value, so guard it in that function or in the call. In the JSON the list is `differsWhenEmpty`, on each field.

A field whose code already handles the empty value, with `??`, a condition or an early return, isn't listed. Some guards aren't recognized, so a field that has one is listed though it needs no change. Leave it as it is:

- a filter that takes out the empty items before they are added up;
- a test of the list's length before `this.tags[0]`;
- a test of another name for the value, such as `const p = this.price; if (!p) { return 0; }` before a use of `this.price`;
- a test held in a variable, such as `const has = !!this.price`;
- a `case` of a `switch`;
- a fallback inside a computed field that this field reads, such as `this.friendPets` whose own formula ends in `?? []`.

Two kinds of list, compound or boolean field can become `null` without being listed, so look for them yourself:

- a field that returns a property of something other than the card, such as `this.friends[0].config`, or `config` read inside a shared function that is given `this.friend`;
- a compound or boolean field whose type comes from an import under "Imports that could not be read". Map that realm and run again.

The three sections cover empty inputs only. Read ["Where a translation can still differ"](../bxl-engine/references/translator-reasons.md#where-a-translation-can-still-differ) before converting a realm: it lists the other known differences, including values that make the formula fail, and code that reads a computed again right after a write, which no comparison of index rows shows.

A guard also changes what the field gives today for an empty value, so pick the value its readers should see, and list the guarded fields in the pull request. Then do the dry run again.

## 4. Write

```sh
mise run codemod:bxl -- packages/experiments-realm --write
```

`--write` refuses, and writes nothing, when git has no commit of a file it would change as that file is now: one with edits, an untracked one, or one git ignores. Commit it. `--allow-dirty` overrides that, and then git can't separate your edits from the codemod's.

A synced workspace often has no commit to go back to. Copy the directory before you write. Outside a git checkout nothing is checked, and in a directory a checkout ignores you need `--allow-dirty`.

The codemod doesn't format what it writes. Run Prettier on the changed files, and then the codemod again: it should say "Nothing to change". Leave out a file that wasn't formatted before the conversion, or the whole file is reformatted: `prettier --list-different` finds those when you run it before `--write`.

The codemod leaves two things in the module for you:

- **A constant that only a converted field read.** The formula holds its value, so delete the constant, and move a comment that explains it to the field.
- **A number elsewhere that describes the file,** such as an evaluation's criterion that counts a module's lines.

### Writing to a realm by its URL

`--write` sends every changed file in one request, so the realm's history has one revision to undo and the realm indexes once. `--allow-dirty` doesn't apply.

**It saves the files it replaces,** since a local stack may not record history. The last line on stderr names the directory, which holds each file at its path in the realm. To undo the write, run `boxel realm push <that directory> <realm URL>` without `--delete`. That also replaces any edit made to those files since. The directory is in the system's temporary files, so move it if you want to keep it.

**A file that changed after the codemod read it is left alone,** and named on stderr as "Left alone". Files that need a change to it keep their JavaScript too. Run the task again to convert them. The check comes just before the write, so an edit that lands in the moment between the two is overwritten: don't convert a realm while someone is saving to it.

To handle the comments and lint the result, pull the realm and work on the files as a synced workspace.

## 5. Handle each comment

```sh
grep -rn '@boxel-codemod' <directory>
```

Each comment names its reason codes and what to change. [`translator-reasons.md`](../bxl-engine/references/translator-reasons.md) says more about every code from the translator: what triggers it, and the path to translating it. [`docs/card-definition-syntax.md`](../../../docs/card-definition-syntax.md) has an entry with an example for each code lint reports.

Choose the first of these that fits:

1. **Reword the JavaScript so it translates,** when the fix is small: a `??` fallback, `===` in place of `==`, a function moved to the top level of a module. Run the codemod again and it converts the field.
2. **Write the formula by hand,** when BXL has a function for what the JavaScript did. For the name of the card's realm, that is `realmName()`. The codemod converts `this[realmInfo]?.name` read directly, but not `this[realmInfo]` held in a constant first. A formula can read nothing else of the realm's info.
3. **Move the value to a getter or the template,** when it is only shown. This is the only fix for `reads-clock`. Check first that no query, `searchable` route or other computed field reads it, since the field leaves the index.
4. **Leave the field and its comment,** when none of these is small. List it in the pull request.

Some fields need a particular rewrite:

- **`reads-getter`:** the code reads a getter, a method or a plain property. A formula sees only fields, so it would get `null`. Make the getter a computed field, or write what it gives into the field. When each subclass overrides the getter with its own name, read `this.constructor.displayName`, which a formula can read.
- **`this[realmInfo]` or `this[realmURL]`:** no formula can read them. When the value is only a fallback for display, fall back in the component instead, and check every other place that reads the field for the fallback, such as a component it passes its model to. The indexed value loses the fallback, so give it another one: a `cardTitle` override that only added the realm's name can go, and the card inherits "Untitled" and its type's name. Say so in the pull request.
- **`Number.isNaN(value)` after a null check:** a formula has no `NaN`. Write `!Number.isFinite(value)`, which gives the same answer for every number JSON can hold.
- **A query kept in a constant, or built by a call:** write it out in the field's options. `on` can go when it names the field's own type.

Don't delete a comment by hand. Every run removes them all and writes back the ones still needed, so run the codemod with `--write` after your edits.

A hand-written formula has no check that it gives what the JavaScript did. Compare the rows, as below.

## 6. Show that the cards index the same

Record the realm's index rows before writing, then reindex and compare after, with `mise run index-rows`. Mode U of `indexing-diagnostics` has the steps. This part needs a local stack that serves the files you changed, so coordinate through `agent-peer-collaboration` when others use it.

These differences are expected, and the pull request lists each one:

- the `undefined` shapes [ADR 069](../../../docs/adr/069-read-javascripts-undefined-as-null-in-translated-computed-fields.md) §1.4 names, which the comparison lists "To confirm". Check that each new value is right for its card. One that isn't, such as a year of 1970, needs a guard;
- `null` where a `catch` returned fallback text;
- the value a guard you added gives for an empty input.

For any other difference in a field the codemod converted, look for its cause in "Where a translation can still differ":

- **A listed cause with a guard:** put the field's JavaScript back, add the guard, and convert it again.
- **A listed cause without one:** rewrite the field so it doesn't depend on that behavior, or leave it in JavaScript.
- **A cause that isn't listed** is a translator bug. Report it instead of patching the formula.

In a formula you wrote by hand, fix the formula.

**A clean comparison covers only the values the realm's cards have.** If every card has a `due`, it says nothing about the first card without one, so it doesn't replace the check for empty values in section 3.

## 7. Lint

Lint takes its severity from `INDEXING_STAGE`, and in stage 1 it reports none of these codes, so a clean lint there says nothing about the conversion. Set the next stage to see what is left:

```sh
cd packages/experiments-realm
pnpm lint:js                                    # at the current stage: must pass
INDEXING_STAGE=browser-fallback pnpm lint:js    # warns on each form still rejected
```

Every warning should match a comment you decided to leave. For a synced workspace, `boxel file lint <path> --realm <realm URL> --file <local file>` lints at the severity of that realm's server.

## 8. Cards declared in test files

The host tests declare most of their cards as classes inside a test's function, and some as source text in a string. The task reads neither. Call the codemod core from a throwaway script, and don't add a mode to the task for it.

The core converts only classes at a module's top level. So the script builds one module for each function that declares cards, and converts that:

1. Parse the test file with `parseProgram` (`runtime-common/module-ir/parse.ts`). Its offsets are offsets into the test file, templates included.
2. For each function, write a module with the test file's own imports, then each class the function declares, with `export` in front.
3. Pass those modules to `convertRealm` (`runtime-common/codemod/convert-realm.ts`), with a `lookupModule` that reads `@cardstack/base/` from `packages/base`.
4. Put each class of the result back over the one in the test file.
5. Take out the `@boxel-codemod` comments that came with them. In a realm the next run removes them, but no run reads a test file.
6. Add the `@cardstack/bxl` import once, at the top, and run Prettier.

A field that reads a variable of its test is left, as `free-variable`, unless its module declares the variable too. A class that extends one its module doesn't have still converts, with a `non-literal-extends` comment for step 5 to take out.

A test file often gets its base classes from `loader.import` instead of an import, so write those into the module as imports too. In a file where `bxl` already names something else, such as the export of `@cardstack/base/operations`, import the tag as `bxl as formula` and write the formulas with that name.

**A card written as source text** is a module of its own. Take the text between the backticks, undo its escapes (`` \` ``, `\$` and `\\`), convert it with `convertModules` (`runtime-common/codemod/convert-module.ts`), and escape the result again. In the file a formula then reads ``bxl(jq\`.firstName\`)``, and its import goes inside the text, not at the top of the test file. Look for assertions that compare that text or count its lines, because the import adds one. Look too for a card made by editing that text, such as `countrySource.replace('return this.name', 'return missing(this.name)')`: once the function is a formula, the edit finds nothing and changes nothing, without an error.

- **The text has `${…}` in it.** Put a name such as `INTERPOLATED_0_` in place of each before converting, and put each back after. A formula may hold one: `js_index(.${rosterField}; 0)` is plain text by the time the card's module is parsed.
- **The text is put together from pieces.** A class that a function such as `labelled('Item', '@field …')` writes has no module of its own to convert. Write its formula by hand, and add the import to the text around the pieces.
- **The import isn't indented,** because the codemod adds it at the start of a line. Indent it to match the others.
- **The text has its compiled form beside it,** as `cardSrc` and `compiledCard` in `runtime-common/etc/test-fixtures.ts` do. Change both.

**A test that edits a constant the field imports needs a helper.** The codemod copies an imported constant's value into the formula, so an edit to the constant's module no longer changes the field. Export the value as a helper instead, ``export const versionLabel = jq`def versionLabel: "L1";` ``, and pass it with ``bxl.with({ versionLabel })(jq`versionLabel + " v1"`)``. The field still depends on that module. Don't name the helper after a jq keyword, such as `label`, `def` or `reduce`: `bxl.with` then throws, and the module doesn't load.

**A field that gives a date needs a `Date`.** The value of a `DateField` is a `Date` at local midnight, and `new Date(year, month, day)` is left as `reads-zone-or-locale`. By hand, add days to the field it starts from: ``bxl(jq`js_date(js_get_time(.birthdate) + 7 * 24 * 60 * 60 * 1000)`)``. When clocks go back between the two dates it gives the day before, so use it for a fixture's fixed dates and not in a realm's cards. `DATE` gives a serial number, which the field doesn't read as a date, `EDATE` gives `null` for a `Date`, and `js_date_utc` gives midnight UTC, which is the day before in the Americas.

**Keep the JavaScript when the test is about it.** The browser runs JavaScript computed fields until stage 3, so a test of how they run still needs one. These do:

- a card that throws on purpose, or that throws because a link is broken or a query's rows are missing. A formula gives `null` instead;
- a test of what card-api does with an `undefined` result, which it turns into the field's empty value. A formula can't give `undefined`;
- a `computeVia` that counts its own calls;
- one that reads what a formula can't, such as `this[realmURL]`, or calls `getRelationshipMembershipState`;
- a test that gives the function to a tool as input, such as `ModuleSyntax.addField`;
- a test that compares JavaScript with BXL.

Read each test before you convert it, because the codemod doesn't warn about the first kind when the error comes from reading an empty value. `this.other.name` with no `other` throws in JavaScript, and its formula gives `null`.

Mark each one with a comment on the line above its `computeVia` that says what the test checks, such as `// @js-compute-fixture: checks that a computeVia that throws makes an error row`. Stage 3 finds them all by it:

```sh
grep -rn '@js-compute-fixture' packages/*/tests packages/test-realm-cards
```

Tests of the translator, the codemod, the module IR parser, the definition resolver, the Node indexer and lint keep their JavaScript without the comment. It is their input, whichever indexer runs the cards.

A test about something else, such as serialization or links, converts even when its name says "computed". List the marked tests in the pull request.

The assertions stay as they are. If one fails after the conversion, the formula gives a different value: fix the formula, not the assertion.

The exception is a test that reads a computed, writes a field it depends on and reads it again without an `await`. The formula isn't wrong: it keeps its result until the current microtask ends, so the second read gives the old value where the JavaScript gave the new one. Add `await Promise.resolve()` between the write and the second read. When the test is about that same-turn read, keep its JavaScript.

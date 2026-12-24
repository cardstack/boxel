# Reindex requests

A card's prerendered HTML and the data the indexer records for it are stored when the card is indexed, and served until the card is indexed again. A change to `packages/base`, the host, or the Pret UI that host bundles reaches them only when the affected cards are indexed again. A PR whose change would leave cards indexed before its deploy wrong or broken asks for a full reindex by adding a file here.

## When to add a request

Each request queues a full reindex of every unarchived realm in each environment, and that cost grows with customer count. So add one only when the prerendered HTML or indexed data of cards indexed before the deploy would be wrong or broken for users, and the cards' own files don't change. For example:

- a base card or field template stops rendering a field, or renders different data
- a change to a base template or a Pret UI component breaks the stored layout, such as markup the new styles no longer match
- the data the indexer records for a card changes, such as search docs or its types

Don't add one for a cosmetic change, such as spacing, color, or typography that looks slightly different until each card is indexed again. Don't add one for changes that only affect live rendering in the host, server code, or tests.

## How to add a request

- Add one Markdown file named `YYYY-MM-DD-<short-slug>.md`, using the date you write it.
- Use a name no file here has ever had. Each environment records the names it has reindexed for, so a reused name triggers nothing.
- In the file, say what changed and name a card that shows the change, so whoever checks the deploy knows where to look.
- Reverting a change that added a request also adds a new request, under a new name. Deleting the old file alone triggers nothing, and cards indexed while the change was live keep serving it.

CI Lint checks the file's name with `scripts/check-reindex-requests.mts`. It fails on a file that isn't directly in this folder or isn't named `YYYY-MM-DD-<short-slug>.md` with a lowercase slug, and on a new file whose name is already in `main`'s history, even if that file was deleted. It doesn't catch an edit to a request already on `main`. An environment that has recorded the name ignores the edit, so add a new file instead.

On the next deploy, each environment queues one full reindex covering every request it hasn't seen, together with any reindex the boxel-ui checksum asks for. A request whose reindex couldn't be queued stays pending until a later deploy queues it.

Removing a request file triggers nothing. Old requests can be deleted once every environment has deployed past them.

## After the deploy

Once the full reindex completes, check the served prerendered output of an affected card that was indexed before the deploy, and confirm it shows the change.

Rolling an environment back to an image from before a request queues nothing, because the older image has no request the environment hasn't seen. Cards the request's reindex rendered keep the newer output until someone runs a full reindex by hand. Rolling forward again also queues nothing for requests already recorded, and cards indexed while the older image served keep the older output, so after a roll-forward run a full reindex by hand too. Staging can roll back without anyone choosing to: re-running an older CI run or one of its failed jobs, or starting a CI run by hand on main, can deploy an older commit after a newer one, and nothing flags it. When the older commit is from before a request, the next deploy is a roll-forward and needs the same full reindex by hand. Each deploy's Actions run shows the commit it deployed.

## When the hook can't read or record the requests

When the post-deployment hook can't read this folder or the record of the requests an environment has seen, or can't write that record, it reports the error to Sentry and puts it in `reindexRequestsError` in its response, which the deploy's post-deployment job shows as a warning on the run's summary. The hook still answers 200, so the release goes on. It still queues the reindex a changed boxel-ui checksum asks for, and the requests wait until a deploy's hook can read and record them.

The record is `/persistent/reindex-requests-seen.json` on the realm server's persistent volume. If it isn't a JSON array of request file names, every later deploy reports the same error until someone fixes it. Repair it, keeping only the names it already held: a name added that this environment hasn't reindexed for never gets its reindex. Or delete it: with no record, every request still in this folder counts as new, so the next deploy queues one full reindex for all of them.

The hook writes the new record to `/persistent/reindex-requests-seen.json.tmp` before it queues the job, and renames it over the record once the queue has the job. When it can't write the temporary file, usually because the realm server can't write to `/persistent`, every later deploy reports the same error until the realm server can write there again, and the next deploy that can queues the requests. When the rename fails after the job is queued, the error says so, and the next deploy queues those requests once more. When nothing on `/persistent` can be written, such as a read-only or full volume, a deploy whose boxel-ui checksum changed still fails, because the hook can't record the checksum either.

When the folder is what can't be read, the hook found no `reindex-requests/README.md` where it looks: the image lacks it, or the hook looks in the wrong place. Every deploy reports the error until an image that fixes it deploys.

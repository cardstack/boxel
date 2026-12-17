# Reindex requests

A card's prerendered HTML is stored when the card is indexed, and served until the card is indexed again. A change to `packages/base`, the host, or the Pret UI that host bundles reaches that HTML only when the affected cards are prerendered again. A PR whose change must reach cards indexed before its deploy asks for a full reindex by adding a file here.

## When to add a request

Add one when the change alters what an already-indexed card renders or how it is indexed, and the card's own files don't change. For example:

- markup or scoped CSS in a base card or field template
- a Pret UI component that base or card templates render
- the data the indexer records for a card, such as search docs or its types

Don't add one for changes that only affect live rendering in the host, server code, or tests.

## How to add a request

- Add one Markdown file named `YYYY-MM-DD-<short-slug>.md`, using the date you write it.
- Use a name no file here has ever had. Each environment records the names it has reindexed for, so a reused name triggers nothing.
- In the file, say what changed and name a card that shows the change, so whoever checks the deploy knows where to look.
- Reverting a change that added a request also adds a new request, under a new name. Deleting the old file alone triggers nothing, and cards indexed while the change was live keep serving it.

On the next deploy, each environment queues one full reindex covering every request it hasn't seen, together with any reindex the boxel-ui checksum asks for. A request whose reindex couldn't be queued stays pending until a later deploy queues it.

Removing a request file triggers nothing. Old requests can be deleted once every environment has deployed past them.

## After the deploy

Once the full reindex completes, check the served prerendered output of an affected card that was indexed before the deploy, and confirm it shows the change.

Rolling an environment back to an image from before a request queues nothing, because the older image has no request the environment hasn't seen. Cards the request's reindex rendered keep the newer output until someone runs a full reindex by hand. Rolling forward again also queues nothing for requests already recorded, and cards indexed while the older image served keep the older output, so after a roll-forward run a full reindex by hand too. Staging can roll back without anyone choosing to: re-running an older CI run or one of its failed jobs, or starting a CI run by hand on main, can deploy an older commit after a newer one, and nothing flags it. When the older commit is from before a request, the next deploy is a roll-forward and needs the same full reindex by hand. Each deploy's Actions run shows the commit it deployed.

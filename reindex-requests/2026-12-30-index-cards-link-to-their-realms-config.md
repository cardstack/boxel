# Index cards that link to their realm's config

A `CardsGrid`, a `Workspace`, the OpenRouter realm's index card and the software factory dashboard now take the realm's name from a `realmConfig` link to their realm's `realm.json`. The link is stored in the card's indexed document. A card indexed before the deploy doesn't have it, so each time a `CardsGrid`, a `Workspace` or a dashboard with no name of its own is opened, its title is the name of the card's type, such as "Cards Grid", until the browser has loaded the config.

The request `2026-12-30-cards-that-read-their-realms-name.md` covers the same cards but not this change: an environment that has already reindexed for it won't do so again.

To check a deploy, take a realm whose `index.json` is a `CardsGrid` or a `Workspace` and was indexed before it. After the deploy's reindex, `pristine_doc` of its row in `boxel_index` should have a `realmConfig` relationship that names the realm's `realm.json`, and opening the card should show the realm's name from the start.

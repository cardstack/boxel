# Cards that read their realm's name

A computed field that reads its realm's name now makes its card depend on that realm's `realm.json`, so renaming the realm indexes the card again. The dependency is recorded when the card is indexed. A card indexed before the deploy doesn't have it: its stored title is the old one if its realm was renamed since, and a later rename doesn't change it.

The affected cards are a realm's index card, when it is a `CardsGrid` or a `Workspace`, the OpenRouter realm's index card, and any card in a user's realm whose computed field reads `realmInfo`.

To check a deploy, take a realm whose `index.json` is a `CardsGrid` or a `Workspace` and was indexed before it. After the deploy's reindex, the `deps` of its row in `boxel_index` should include the realm's `realm.json`, and its `cardTitle` should be the realm's name.

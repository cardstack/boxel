# Types of cards whose ancestor isn't exported

The index now records every type of a card that extends a class its module doesn't export. For `class Paper extends CardDef {}` and `export class Report extends Paper {}`, the browser could stop at `Report`, depending on what else the tab had loaded, so a search for `CardDef` missed the card. `display_names` stopped at the same place. File rows had the same gap for a file type a realm defines.

No card in this repo's realms or in the catalog extends such a class. Before the deploy, this query finds the cards that show the change in an environment:

```sql
SELECT url, types FROM boxel_index
WHERE type = 'instance' AND types IS NOT NULL
  AND types ->> -1 <> '@cardstack/base/card-api/BaseDef'
LIMIT 20;
```

After the deploy's reindex, the query should find none in unarchived realms, and each card it found before should have `@cardstack/base/card-api/CardDef` in its `types`.

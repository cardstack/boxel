# Types of cards whose ancestor isn't exported

The index now records every type of a card that extends a class its module doesn't export. For `class Paper extends CardDef {}` and `export class Report extends Paper {}`, the browser could stop at `Report`, depending on what else the tab had loaded, so a search for `CardDef` missed the card. It could also name `Paper` through another card that extends it, as `Memo/ancestor` in place of `Report/ancestor`. `display_names` stopped at the same place as the types. File rows had the same gaps for a file type a realm defines. The HTML stored for `Paper` was `Report`'s own template, and is now `Paper`'s.

No card in this repo's realms or in the catalog extends such a class. Before the deploy, this query finds the cards and files that can show the change in an environment:

```sql
SELECT url, type, types FROM boxel_index
WHERE types IS NOT NULL
  AND (types ->> -1 <> '@cardstack/base/card-api/BaseDef'
    OR types::text LIKE '%/ancestor%')
LIMIT 20;
```

After the deploy's reindex, no row in an unarchived realm should have a last type other than `@cardstack/base/card-api/BaseDef`. Rows with `/ancestor` in their types are expected, each named through the card's own type.

# Search docs that embed a linked card

A card whose search doc embeds a linked card (a link with `searchable`) could record that card in `deps` by its id instead of its `.json` URL. A changed card is matched by its `.json` URL, so editing the linked card didn't re-index the card that embeds it, and its search doc kept the old values. In the experiments realm, 139 of 257 card dependencies had this problem. Rows indexed before the deploy keep the wrong form until they are indexed again, and may already hold old values.

Before the deploy, this query finds rows with the wrong form. After the deploy's reindex it should return none for an unarchived realm:

```sql
SELECT i.url, d.dep FROM boxel_index i, jsonb_array_elements_text(i.deps) AS d(dep)
WHERE i.type = 'instance' AND i.is_deleted IS NOT TRUE
  AND EXISTS (SELECT 1 FROM boxel_index t WHERE t.type = 'instance' AND t.url = d.dep || '.json')
LIMIT 20;
```

The experiments realm's `BlogPost/ultimate-guide-remote-work` shows the change: its `deps` should name `Author/jane-doe.json`.

# Values a formula builds with `{ as }`

A computed field whose formula has `{ as: X }`, such as ``bxl(jq`{ currency: .currency, due: .due }`, { as: Price })``, now keeps a value it read from the card as it is. It used to copy each one into a new instance of the field's type. A date became an empty date field, which failed with "Invalid time value" when the card was indexed, and a value of a subclass lost its own fields and its type. Rows and prerendered HTML indexed before the deploy keep those results.

No card in this repo's realms or in the catalog uses `{ as }`, so there is none to name here. In an environment, look for a card whose module calls `bxl(…, { as: … })` with a date or a compound field of the card in the object it builds. After the deploy's reindex, that value in its search doc should match the field it came from.

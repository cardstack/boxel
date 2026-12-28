# Same-named fields with different configurations

A card's field and a same-named field inside one of its contained fields or linked cards could render with one shared configuration: whichever rendered first supplied it for both. For an `enumField`, the stored HTML could show the other field's label for a value, or the raw value when the other field's options lack it. Each field now renders with its own configuration.

A card shows the change when all of these hold:

- It has a field with a configuration, such as a `status` made with `enumField`.
- It contains a field or links to a card whose class has a field of the same name with a different configuration.
- One of its stored formats renders both through `@fields`. For a linked card, the default isolated view is enough, when the linked card's `fitted` template renders `<@fields.status />`.

A search of base, the catalog, the Software Factory and the experiments realm found no card whose stored formats render both, so the affected cards are in users' realms. To check a deploy, create a card before it with a `status` enum that links to a card whose own `status` enum has a different label for the same value, and whose `fitted` template renders `<@fields.status />`. After the deploy's reindex, the card's stored isolated HTML should show each card's own label.

# Broken link details open from a button

CardContainer, RealmIcon and BrokenLink now come from host, and base renders host's versions. BrokenLink's details overlay used to open from a hidden checkbox and a `<label>`. It now opens from a `<button>` with `aria-expanded`, and its styles no longer match the old checkbox markup. Prerendered HTML stored before the deploy still has the checkbox, and nothing opens its overlay. RealmIcon's and BrokenLink's scoped styles now come from host's files, so stored HTML whose class names came from the boxel-ui copies can lose those styles. CardContainer also stops adding the `boxel-card-container--themed` class, which no style reads.

After the deploy's reindex, check a card in any realm that links to a missing card, such as a `linksTo` field whose target was deleted. In its prerendered embedded HTML, the broken link's warning triangle should be a `<button>` with `aria-expanded="false"`, and the HTML should contain no `reveal-toggle` checkbox.

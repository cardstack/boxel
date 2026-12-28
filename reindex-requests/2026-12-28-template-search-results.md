# Template search results on prerendered HTML rows

A card's prerendered HTML row now records the cards each search in its templates returned (`diagnostics.templateSearchResults`), from both the search entries resource and `getCards`. Rows rendered before this deploy have no record. The Host URLs dialog's visitor access proposal reads it to tell the cards a page's search shows from the cards the page links to. Without it, the dialog can propose opening a searched card with no checkbox, until that page is rendered again.

To check: in a realm whose home card runs a search in its template, such as one that lists every post with `getCards`, read the home card's `prerendered_html` row and confirm `diagnostics.templateSearchResults` names the posts the search returned.

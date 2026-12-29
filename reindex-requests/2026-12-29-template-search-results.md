# Template search results on prerendered HTML rows

A card's prerendered HTML row now records the cards each search in its templates returned (`diagnostics.templateSearchResults`), from both the search entries resource and `getCards`. Rows rendered before this deploy have no record. The Host URLs wizard reads it to find the cards a page's search shows. Without it, the wizard doesn't suggest those cards, and when the owner makes one public by hand, the page's search doesn't find it for visitors, until the page is rendered again.

To check: in a realm whose home card runs a search in its template, such as one that lists every post with `getCards`, read the home card's `prerendered_html` row and confirm `diagnostics.templateSearchResults` names the posts the search returned.

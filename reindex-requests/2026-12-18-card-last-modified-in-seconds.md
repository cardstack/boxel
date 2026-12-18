# Card `meta.lastModified` in seconds

The indexing render now gives a card `meta.lastModified` in epoch seconds, as card-api documents it and as every card document the realm serves carries it. It used to give milliseconds. A computed field that reads it, such as the catalog blog post's `lastUpdated` (`getCardMeta(this, 'lastModified') * 1000`), stored a date tens of thousands of years in the future in its search doc and prerendered HTML.

After the deploy's reindex, check the catalog blog post `7af9aa-blog-app/BlogPost/bike-city-copenhagen`: its "Updated" date in the prerendered isolated and embedded HTML, and `lastUpdated` in its search doc, should be the date the card's file last changed.

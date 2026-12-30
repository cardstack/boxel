A realm with a host URL now draws each card's declared captures a second time, as a visitor who isn't signed in, and such a visitor is served only those. A card rendered before the deploy has none, so until it is rendered again a visitor gets no capture of it, and its page's `og:image` and the tiles that show its `useAsThumbnail` capture show nothing.

To check: on a realm with a host URL, pick a card whose type declares a `useAsThumbnail` capture and that wasn't edited after the deploy. Its page's `og:image` URL (`_capture/…?name=…`) answers 200 to a request with no `Authorization` header.

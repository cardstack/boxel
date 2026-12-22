// Reading a workspace path the way the realm reads it, for the tools that
// refuse some paths before the realm sees them: `boxel_list_files` never
// enters a hidden folder, and the write core never writes one (ADR 057 §1.6,
// ADR 070 §1.6).

// A path segment escaped as the realm unescapes a path (`decodeURI`), so a
// name with `&`, `+` or `,` reaches the file or folder it names: only what
// would end the path, `?` and `#`, is escaped as a component.
export function encodePathSegment(segment: string): string {
  return encodeURI(segment).replace(/[?#]/g, (character) =>
    encodeURIComponent(character),
  );
}

export function decodedSegments(pathname: string): string[] {
  return pathname.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
}

// Whether any way the realm could read the URL `refuses`. The realm reads a
// URL's path by decoding it and parsing it again, which turns `\` into `/`,
// drops tabs and newlines, and resolves the dot segments that decoding exposes
// (`RealmPaths.local`), and some routes do that more than once. So
// `notes\..\.history`, `.his%09tory` and `%252Ehistory` all name `.history/`
// once read. The URL is read that way until a reading changes nothing, and
// every reading is checked.
export function anyReading(
  url: URL,
  refuses: (reading: URL) => boolean,
): boolean {
  let reading = url;
  for (let readings = 0; readings < 8; readings++) {
    if (refuses(reading)) {
      return true;
    }
    let next: URL;
    try {
      next = new URL(reading.origin + decodeURI(reading.pathname));
    } catch {
      return false;
    }
    if (next.href === reading.href) {
      return false;
    }
    reading = next;
  }
  // A path that still decodes after this many readings is refused: no file a
  // tool names is spelled that way.
  return true;
}

export function isHttpURL(text: string): boolean {
  if (!URL.canParse(text)) {
    return false;
  }
  let { protocol } = new URL(text);
  return protocol === 'http:' || protocol === 'https:';
}

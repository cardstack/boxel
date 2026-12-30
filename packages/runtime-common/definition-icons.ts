import { computeContentHash } from './content-hash.ts';
import type { DBAdapter } from './db.ts';
import {
  addExplicitParens,
  any,
  every,
  param,
  query,
  separatedByCommas,
  type Expression,
} from './expression.ts';

// The icons stored for definitions (`definition_icons`), and which of them a
// read may show.

export interface DefinitionIcon {
  iconHtml: string;
  // Changes exactly when the markup does. A response that shows the icon names
  // it in its validator, since storing an icon moves no generation.
  version: string;
}

// The stored icons a read of `realmURLs` may show: those of definitions in
// these realms, and in realms anyone may read. An icon of a definition in any
// other realm is left out, because the reader may not be able to read that
// realm, and the row's own icon stands in for it.
//
// Who is asking plays no part, so a response shows the same icons to everyone
// it is shared between.
function showableIn(realmURLs: string[]): Expression {
  return any([
    [
      'realm_url IN',
      ...addExplicitParens(
        separatedByCommas(realmURLs.map((realmURL) => [param(realmURL)])),
      ),
    ],
    [
      `realm_url IN (SELECT realm_url FROM realm_user_permissions WHERE username = '*' AND read = TRUE)`,
    ],
  ]) as Expression;
}

// The stored icons of `typeKeys` that a read of `realmURL` may show, by type
// key (the `internalKeyFor` spelling `boxel_index.types` holds).
export async function fetchDefinitionIcons(
  dbAdapter: DBAdapter,
  realmURL: string,
  typeKeys: Iterable<string>,
): Promise<Map<string, DefinitionIcon>> {
  let keys = [...new Set(typeKeys)];
  if (keys.length === 0) {
    return new Map();
  }
  let rows = (await query(dbAdapter, [
    'SELECT type_key, icon_html FROM definition_icons WHERE',
    ...every([
      [
        'type_key IN',
        ...addExplicitParens(
          separatedByCommas(keys.map((key) => [param(key)])),
        ),
      ],
      showableIn([realmURL]),
    ]),
  ] as Expression)) as { type_key: string; icon_html: string }[];
  return new Map(
    rows.map(({ type_key, icon_html }) => [
      type_key,
      {
        iconHtml: icon_html,
        version: computeContentHash(icon_html).slice(0, 8),
      },
    ]),
  );
}

// Moves whenever an icon that a read of `realmURLs` may show is stored,
// replaced or deleted, so a cache of search results that folds it into its key
// never answers with an icon from before the change. The sum moves when an
// icon is replaced, whichever process stored it and however far its clock is
// from the others'; the count moves when one is deleted.
export async function fetchDefinitionIconFingerprint(
  dbAdapter: DBAdapter,
  realmURLs: string[],
): Promise<string> {
  if (realmURLs.length === 0) {
    return '0:0';
  }
  let [row] = (await query(dbAdapter, [
    'SELECT COUNT(*) AS total, COALESCE(SUM(rendered_at), 0) AS rendered FROM definition_icons WHERE',
    ...showableIn(realmURLs),
  ] as Expression)) as {
    total: string | number;
    rendered: string | number;
  }[];
  return `${row.total}:${row.rendered}`;
}

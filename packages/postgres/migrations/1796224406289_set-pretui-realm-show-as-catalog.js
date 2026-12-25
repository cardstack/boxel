// Lists the public Pret UI realm in every user's Catalogs section, as the
// /catalog realm is: /_catalog-realms returns only realms whose
// show_as_catalog is true.
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    INSERT INTO realm_metadata (url, show_as_catalog)
    SELECT rup.realm_url, true
    FROM realm_user_permissions rup
    WHERE rup.username = '*' AND rup.read = true AND rup.realm_url LIKE '%/pretui/'
    ON CONFLICT (url) DO UPDATE SET show_as_catalog = true
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    UPDATE realm_metadata SET show_as_catalog = NULL
    WHERE url IN (
      SELECT realm_url FROM realm_user_permissions
      WHERE username = '*' AND read = true AND realm_url LIKE '%/pretui/'
    )
  `);
};

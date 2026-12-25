// Query 2.2 Object-Database Navigation & Field-Type Index Tables.
//
// Adds:
//   1. `card_meta.field_types TEXT[]` + partial GIN index for O(matches)
//      `hasField` existence queries over embedded `FieldDef` ancestor chains.
//   2. `card_field_types` — maps `(realm_url, field_type, field_path, url, type)`
//      for `hasField` queries with path/predicate `where` clauses.
//   3. `card_links` + reverse B-tree index `card_links_reverse_idx` — powers
//      polymorphic forward `links` and reverse `linkedFrom` semi-joins
//      (certified by `QueryV2.ObjectModel.reverse_semijoin_eq_forward_exists`,
//      `polymorphic_hop_target_eq`, and `bounded_hops_rev_eq_fwd`).
//
// Backfills `card_links` from existing `boxel_index.relationship_deps` (with
// `field_path = ''` until incremental indexing populates exact field paths)
// and keeps `card_links` synced via trigger on `boxel_index`.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE card_meta
      ADD COLUMN IF NOT EXISTS field_types TEXT[];

    CREATE INDEX IF NOT EXISTS card_meta_field_types_gin_idx
      ON card_meta USING gin (field_types)
      WITH (gin_pending_list_limit = 256)
      WHERE is_deleted = FALSE AND type = 'instance' AND is_card_instance_file = FALSE;

    CREATE TABLE IF NOT EXISTS card_field_types (
      realm_url VARCHAR NOT NULL,
      field_type TEXT NOT NULL,
      field_path TEXT NOT NULL,
      url VARCHAR NOT NULL,
      type VARCHAR NOT NULL,
      PRIMARY KEY (realm_url, field_type, field_path, url, type)
    );

    ALTER TABLE card_field_types SET (
      autovacuum_vacuum_scale_factor = 0.03,
      autovacuum_analyze_scale_factor = 0.02
    );

    CREATE INDEX IF NOT EXISTS card_field_types_owner_idx
      ON card_field_types (realm_url, url, type);

    CREATE TABLE IF NOT EXISTS card_links (
      realm_url VARCHAR NOT NULL,
      src_url VARCHAR NOT NULL,
      src_type VARCHAR NOT NULL,
      field_path TEXT NOT NULL,
      dst_url VARCHAR NOT NULL,
      PRIMARY KEY (realm_url, src_url, src_type, field_path, dst_url)
    );

    ALTER TABLE card_links SET (
      autovacuum_vacuum_scale_factor = 0.03,
      autovacuum_analyze_scale_factor = 0.02
    );

    CREATE INDEX IF NOT EXISTS card_links_reverse_idx
      ON card_links (dst_url, field_path, realm_url, src_url, src_type);

    CREATE OR REPLACE FUNCTION sync_card_links() RETURNS TRIGGER AS $$
    BEGIN
      IF (TG_OP = 'DELETE') THEN
        DELETE FROM card_links
        WHERE realm_url = OLD.realm_url AND src_url = OLD.url AND src_type = OLD.type;
        DELETE FROM card_field_types
        WHERE realm_url = OLD.realm_url AND url = OLD.url AND type = OLD.type;
        RETURN OLD;
      ELSE
        IF TG_OP = 'UPDATE'
           AND OLD.search_doc IS NOT DISTINCT FROM NEW.search_doc
           AND OLD.relationship_deps IS NOT DISTINCT FROM NEW.relationship_deps THEN
          RETURN NEW;
        END IF;
        DELETE FROM card_links
        WHERE realm_url = NEW.realm_url AND src_url = NEW.url AND src_type = NEW.type AND field_path = '';
        IF NEW.relationship_deps IS NOT NULL AND jsonb_typeof(NEW.relationship_deps) = 'array' THEN
          INSERT INTO card_links (realm_url, src_url, src_type, field_path, dst_url)
          SELECT DISTINCT
            NEW.realm_url,
            NEW.url,
            NEW.type,
            '',
            regexp_replace(dep, '\\.json$', '')
          FROM jsonb_array_elements_text(NEW.relationship_deps) AS dep
          ON CONFLICT DO NOTHING;
        END IF;
        DELETE FROM card_field_types
        WHERE realm_url = NEW.realm_url AND url = NEW.url AND type = NEW.type;
        IF NEW.search_doc IS NOT NULL
          AND jsonb_typeof(NEW.search_doc -> '_fieldTypes') = 'object'
        THEN
          INSERT INTO card_field_types (realm_url, field_type, field_path, url, type)
          SELECT DISTINCT
            NEW.realm_url,
            ft,
            kv.key,
            NEW.url,
            NEW.type
          FROM jsonb_each(NEW.search_doc -> '_fieldTypes') AS kv
          CROSS JOIN LATERAL jsonb_array_elements_text(kv.value) AS ft
          WHERE jsonb_typeof(kv.value) = 'array'
          ON CONFLICT DO NOTHING;

          UPDATE card_meta
          SET field_types = ARRAY(
            SELECT DISTINCT ft
            FROM jsonb_each(NEW.search_doc -> '_fieldTypes') AS kv
            CROSS JOIN LATERAL jsonb_array_elements_text(kv.value) AS ft
            WHERE jsonb_typeof(kv.value) = 'array'
          )
          WHERE realm_url = NEW.realm_url AND url = NEW.url AND type = NEW.type;
        ELSE
          UPDATE card_meta
          SET field_types = NULL
          WHERE realm_url = NEW.realm_url AND url = NEW.url AND type = NEW.type
            AND field_types IS NOT NULL;
        END IF;
        RETURN NEW;
      END IF;
    END;
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION sync_card_links_truncate() RETURNS TRIGGER AS $$
    BEGIN
      TRUNCATE TABLE card_links;
      TRUNCATE TABLE card_field_types;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_sync_card_links ON boxel_index;
    CREATE TRIGGER trg_sync_card_links
      AFTER INSERT OR UPDATE OR DELETE ON boxel_index
      FOR EACH ROW EXECUTE FUNCTION sync_card_links();

    DROP TRIGGER IF EXISTS trg_sync_card_links_truncate ON boxel_index;
    CREATE TRIGGER trg_sync_card_links_truncate
      AFTER TRUNCATE ON boxel_index
      FOR EACH STATEMENT EXECUTE FUNCTION sync_card_links_truncate();
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_sync_card_links_truncate ON boxel_index;
    DROP TRIGGER IF EXISTS trg_sync_card_links ON boxel_index;
    DROP FUNCTION IF EXISTS sync_card_links_truncate();
    DROP FUNCTION IF EXISTS sync_card_links();
    DROP TABLE IF EXISTS card_links;
    DROP TABLE IF EXISTS card_field_types;
    DROP INDEX IF EXISTS card_meta_field_types_gin_idx;
    ALTER TABLE card_meta DROP COLUMN IF EXISTS field_types;
  `);
};

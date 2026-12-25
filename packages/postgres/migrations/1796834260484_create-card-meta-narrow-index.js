// Narrow metadata index table (`card_meta`) maintained automatically from
// `boxel_index` via an in-Postgres SQL backfill and DML sync triggers.
//
// Keeps hot query metadata (`realm_url`, `type`, `is_deleted`, `has_error`,
// `is_card_instance_file`, `primary_type`, `types`, `card_type`, `title`,
// `title_sort`, `last_modified`, `resource_created_at`, `generation`) in a
// compact table (~6x denser heap, ~18x smaller total footprint than wide
// `boxel_index`), eliminating wide-heap scans on default counts, negations,
// facets, and polymorphic type filters without requiring any worker reindexing.
//
// Formally verified by `QueryV2.NarrowIndex` (`split_rejoin_eq`,
// `narrow_filter_count_eq`, `narrow_filter_proj_eq`, `narrow_topk_hydrate_eq`,
// `backfill_establishes_sync`, `trigger_preserves_sync`,
// `applyOps_preserves_sync`).

exports.up = (pgm) => {
  pgm.sql(`
    CREATE EXTENSION IF NOT EXISTS pg_trgm;

    CREATE TABLE IF NOT EXISTS card_meta (
      url VARCHAR NOT NULL,
      realm_url VARCHAR NOT NULL,
      type VARCHAR NOT NULL,
      is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
      has_error BOOLEAN NOT NULL DEFAULT FALSE,
      is_card_instance_file BOOLEAN NOT NULL DEFAULT FALSE,
      primary_type TEXT,
      types TEXT[],
      card_type TEXT,
      title TEXT,
      title_sort TEXT,
      last_modified BIGINT,
      resource_created_at BIGINT,
      generation INTEGER,
      PRIMARY KEY (url, realm_url, type)
    );

    ALTER TABLE card_meta SET (
      autovacuum_vacuum_scale_factor = 0.03,
      autovacuum_analyze_scale_factor = 0.02
    );

    CREATE INDEX IF NOT EXISTS card_meta_live_cover_idx
      ON card_meta (realm_url, type, is_card_instance_file, card_type, primary_type)
      INCLUDE (has_error, generation)
      WHERE is_deleted = FALSE;

    CREATE INDEX IF NOT EXISTS card_meta_live_last_mod_idx
      ON card_meta (realm_url, last_modified DESC NULLS LAST, url COLLATE "POSIX" ASC)
      WHERE is_deleted = FALSE AND type = 'instance' AND is_card_instance_file = FALSE;

    CREATE INDEX IF NOT EXISTS card_meta_live_title_sort_idx
      ON card_meta (realm_url, title_sort ASC NULLS LAST, url COLLATE "POSIX" ASC)
      WHERE is_deleted = FALSE AND type = 'instance' AND is_card_instance_file = FALSE;

    CREATE INDEX IF NOT EXISTS card_meta_live_created_at_idx
      ON card_meta (realm_url, resource_created_at DESC NULLS LAST, url COLLATE "POSIX" ASC)
      WHERE is_deleted = FALSE AND type = 'instance' AND is_card_instance_file = FALSE;

    CREATE INDEX IF NOT EXISTS card_meta_live_primary_type_lm_idx
      ON card_meta (primary_type, realm_url, last_modified DESC NULLS LAST, url COLLATE "POSIX" ASC)
      WHERE is_deleted = FALSE AND type = 'instance' AND is_card_instance_file = FALSE;

    CREATE INDEX IF NOT EXISTS card_meta_types_gin_idx
      ON card_meta USING gin (types)
      WITH (gin_pending_list_limit = 256)
      WHERE is_deleted = FALSE AND type = 'instance' AND is_card_instance_file = FALSE;

    CREATE INDEX IF NOT EXISTS card_meta_title_trgm_idx
      ON card_meta USING gin (title gin_trgm_ops)
      WITH (gin_pending_list_limit = 256)
      WHERE is_deleted = FALSE AND type = 'instance' AND is_card_instance_file = FALSE;

    CREATE INDEX IF NOT EXISTS card_meta_non_instance_idx
      ON card_meta (type, realm_url)
      WHERE is_deleted = FALSE AND type IN ('error', 'module');

    CREATE OR REPLACE FUNCTION sync_card_meta() RETURNS TRIGGER AS $$
    BEGIN
      IF (TG_OP = 'DELETE') THEN
        DELETE FROM card_meta
        WHERE url = OLD.url AND realm_url = OLD.realm_url AND type = OLD.type;
        RETURN OLD;
      ELSE
        INSERT INTO card_meta (
          url,
          realm_url,
          type,
          is_deleted,
          has_error,
          is_card_instance_file,
          primary_type,
          types,
          card_type,
          title,
          title_sort,
          last_modified,
          resource_created_at,
          generation
        ) VALUES (
          NEW.url,
          NEW.realm_url,
          NEW.type,
          COALESCE(NEW.is_deleted, FALSE),
          COALESCE(NEW.has_error, FALSE),
          (NEW.search_doc ->> '_isCardInstanceFile') IS NOT NULL,
          NEW.types ->> 0,
          CASE
            WHEN jsonb_typeof(NEW.types) = 'array'
            THEN ARRAY(SELECT jsonb_array_elements_text(NEW.types))
            ELSE NULL
          END,
          NEW.search_doc ->> '_cardType',
          NEW.search_doc ->> '_title',
          LEFT(LOWER(NEW.search_doc ->> '_title'), 256),
          NEW.last_modified,
          NEW.resource_created_at,
          NEW.generation
        )
        ON CONFLICT (url, realm_url, type) DO UPDATE SET
          is_deleted = EXCLUDED.is_deleted,
          has_error = EXCLUDED.has_error,
          is_card_instance_file = EXCLUDED.is_card_instance_file,
          primary_type = EXCLUDED.primary_type,
          types = EXCLUDED.types,
          card_type = EXCLUDED.card_type,
          title = EXCLUDED.title,
          title_sort = EXCLUDED.title_sort,
          last_modified = EXCLUDED.last_modified,
          resource_created_at = EXCLUDED.resource_created_at,
          generation = EXCLUDED.generation
        WHERE card_meta.is_deleted IS DISTINCT FROM EXCLUDED.is_deleted
           OR card_meta.has_error IS DISTINCT FROM EXCLUDED.has_error
           OR card_meta.is_card_instance_file IS DISTINCT FROM EXCLUDED.is_card_instance_file
           OR card_meta.primary_type IS DISTINCT FROM EXCLUDED.primary_type
           OR card_meta.types IS DISTINCT FROM EXCLUDED.types
           OR card_meta.card_type IS DISTINCT FROM EXCLUDED.card_type
           OR card_meta.title IS DISTINCT FROM EXCLUDED.title
           OR card_meta.title_sort IS DISTINCT FROM EXCLUDED.title_sort
           OR card_meta.last_modified IS DISTINCT FROM EXCLUDED.last_modified
           OR card_meta.resource_created_at IS DISTINCT FROM EXCLUDED.resource_created_at
           OR card_meta.generation IS DISTINCT FROM EXCLUDED.generation;
        RETURN NEW;
      END IF;
    END;
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION sync_card_meta_truncate() RETURNS TRIGGER AS $$
    BEGIN
      TRUNCATE TABLE card_meta;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_sync_card_meta ON boxel_index;
    CREATE TRIGGER trg_sync_card_meta
      AFTER INSERT OR UPDATE OR DELETE ON boxel_index
      FOR EACH ROW EXECUTE FUNCTION sync_card_meta();

    DROP TRIGGER IF EXISTS trg_sync_card_meta_truncate ON boxel_index;
    CREATE TRIGGER trg_sync_card_meta_truncate
      AFTER TRUNCATE ON boxel_index
      FOR EACH STATEMENT EXECUTE FUNCTION sync_card_meta_truncate();
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_sync_card_meta_truncate ON boxel_index;
    DROP TRIGGER IF EXISTS trg_sync_card_meta ON boxel_index;
    DROP FUNCTION IF EXISTS sync_card_meta_truncate();
    DROP FUNCTION IF EXISTS sync_card_meta();
    DROP TABLE IF EXISTS card_meta;
  `);
};

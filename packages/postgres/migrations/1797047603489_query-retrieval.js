exports.up = (pgm) => {
  pgm.sql(`
    -- 1. Weighted full-text search tsvector on card_meta (A: title, B: card_type + text fields)
    ALTER TABLE card_meta
      ADD COLUMN IF NOT EXISTS search_tsv tsvector;

    CREATE OR REPLACE FUNCTION build_card_search_tsv(
      p_title TEXT,
      p_card_type TEXT,
      p_search_doc JSONB
    )
    RETURNS tsvector
    LANGUAGE plpgsql
    IMMUTABLE
    AS $$
    DECLARE
      v_body TEXT := '';
      k TEXT;
      v JSONB;
    BEGIN
      IF p_search_doc IS NOT NULL AND jsonb_typeof(p_search_doc) = 'object' THEN
        FOR k, v IN SELECT * FROM jsonb_each(p_search_doc) LOOP
          IF left(k, 1) = '_' THEN
            CONTINUE;
          END IF;
          IF jsonb_typeof(v) = 'string' THEN
            v_body := v_body || ' ' || left(v #>> '{}', 1024);
          ELSIF jsonb_typeof(v) = 'array' THEN
            v_body := v_body || ' ' || left(
              COALESCE(
                (SELECT string_agg(elem, ' ')
                 FROM jsonb_array_elements_text(v) AS elem),
                ''
              ),
              1024
            );
          END IF;
          IF length(v_body) > 4096 THEN
            EXIT;
          END IF;
        END LOOP;
      END IF;

      RETURN
        setweight(to_tsvector('english', COALESCE(p_title, '')), 'A') ||
        setweight(to_tsvector('english', COALESCE(p_card_type, '') || ' ' || v_body), 'B');
    END;
    $$;

    CREATE OR REPLACE FUNCTION sync_card_meta_search_tsv()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF TG_OP = 'UPDATE'
         AND OLD.search_doc IS NOT DISTINCT FROM NEW.search_doc
         AND OLD.is_deleted IS NOT DISTINCT FROM NEW.is_deleted THEN
        RETURN NEW;
      END IF;

      UPDATE card_meta
      SET search_tsv = build_card_search_tsv(
        NEW.search_doc ->> '_title',
        NEW.search_doc ->> '_cardType',
        NEW.search_doc
      )
      WHERE realm_url = NEW.realm_url
        AND url = NEW.url
        AND type = NEW.type;

      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS trg_sync_card_meta_search_tsv ON boxel_index;
    CREATE TRIGGER trg_sync_card_meta_search_tsv
      AFTER INSERT OR UPDATE ON boxel_index
      FOR EACH ROW
      EXECUTE FUNCTION sync_card_meta_search_tsv();

    -- Backfill search_tsv for existing card_meta rows (zero reindex)
    UPDATE card_meta cm
    SET search_tsv = build_card_search_tsv(cm.title, cm.card_type, bi.search_doc)
    FROM boxel_index bi
    WHERE bi.realm_url = cm.realm_url
      AND bi.url = cm.url
      AND bi.type = cm.type
      AND cm.search_tsv IS NULL;

    CREATE INDEX IF NOT EXISTS idx_card_meta_search_tsv
      ON card_meta USING GIN (search_tsv)
      WHERE is_deleted = FALSE;

    -- 2. Passages & structured log lines table
    CREATE TABLE IF NOT EXISTS card_passages (
      id BIGSERIAL PRIMARY KEY,
      realm_url TEXT NOT NULL,
      url TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'instance',
      passage_index INTEGER NOT NULL DEFAULT 0,
      heading TEXT,
      body TEXT NOT NULL,
      body_tsv tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('english', COALESCE(heading, '')), 'A') ||
        setweight(to_tsvector('english', body), 'B')
      ) STORED,
      UNIQUE (realm_url, url, type, passage_index)
    );

    CREATE INDEX IF NOT EXISTS idx_card_passages_tsv
      ON card_passages USING GIN (body_tsv);

    CREATE INDEX IF NOT EXISTS idx_card_passages_card
      ON card_passages (realm_url, url, type);

    -- 3. Semantic embeddings table + exact cosine distance helper
    -- (Works on every Postgres; enables pgvector extension if available on the host.)
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        CREATE EXTENSION IF NOT EXISTS vector;
      END IF;
    END;
    $$;

    CREATE TABLE IF NOT EXISTS card_embeddings (
      realm_url TEXT NOT NULL,
      url TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'instance',
      field_path TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT 'default',
      dims INTEGER NOT NULL,
      vec DOUBLE PRECISION[] NOT NULL,
      PRIMARY KEY (realm_url, url, type, field_path, model)
    );

    CREATE INDEX IF NOT EXISTS idx_card_embeddings_lookup
      ON card_embeddings (realm_url, field_path, model);

    CREATE OR REPLACE FUNCTION boxel_cosine_distance(
      a DOUBLE PRECISION[],
      b DOUBLE PRECISION[]
    )
    RETURNS DOUBLE PRECISION
    LANGUAGE sql
    IMMUTABLE
    STRICT
    AS $$
      SELECT CASE
        WHEN array_length(a, 1) IS NULL OR array_length(a, 1) <> array_length(b, 1) THEN 2.0
        ELSE COALESCE(
          (
            SELECT CASE
              WHEN norm_a = 0 OR norm_b = 0 THEN 2.0
              ELSE 1.0 - (dot / (sqrt(norm_a) * sqrt(norm_b)))
            END
            FROM (
              SELECT
                SUM(va * vb) AS dot,
                SUM(va * va) AS norm_a,
                SUM(vb * vb) AS norm_b
              FROM unnest(a, b) AS t(va, vb)
            ) s
          ),
          2.0
        )
      END;
    $$;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'boxel') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON
          card_passages,
          card_embeddings
        TO boxel;
        GRANT USAGE, SELECT ON SEQUENCE card_passages_id_seq TO boxel;
      END IF;
    END;
    $$;

    CREATE OR REPLACE FUNCTION boxel_extract_search_doc_links(
      doc jsonb,
      prefix text DEFAULT '',
      depth int DEFAULT 0
    ) RETURNS TABLE(field_path text, dst_url text)
    LANGUAGE plpgsql
    IMMUTABLE
    AS $$
    DECLARE
      kv RECORD;
      elem jsonb;
      full_path text;
      jtype text;
    BEGIN
      IF doc IS NULL OR depth > 6 OR jsonb_typeof(doc) <> 'object' THEN
        RETURN;
      END IF;
      FOR kv IN SELECT key, value FROM jsonb_each(doc) LOOP
        IF left(kv.key, 1) = '_' OR (depth = 0 AND kv.key = 'id') THEN
          CONTINUE;
        END IF;
        full_path := CASE WHEN prefix = '' THEN kv.key ELSE prefix || '.' || kv.key END;
        jtype := jsonb_typeof(kv.value);
        IF jtype = 'object' THEN
          IF (kv.value ? 'id') AND jsonb_typeof(kv.value -> 'id') = 'string' THEN
            field_path := full_path;
            dst_url := regexp_replace(kv.value ->> 'id', '\\.json$', '');
            RETURN NEXT;
          END IF;
          IF depth < 6 THEN
            RETURN QUERY SELECT * FROM boxel_extract_search_doc_links(kv.value, full_path, depth + 1);
          END IF;
        ELSIF jtype = 'array' THEN
          FOR elem IN SELECT value FROM jsonb_array_elements(kv.value) LOOP
            IF jsonb_typeof(elem) = 'object' THEN
              IF (elem ? 'id') AND jsonb_typeof(elem -> 'id') = 'string' THEN
                field_path := full_path;
                dst_url := regexp_replace(elem ->> 'id', '\\.json$', '');
                RETURN NEXT;
              END IF;
              IF depth < 6 THEN
                RETURN QUERY SELECT * FROM boxel_extract_search_doc_links(elem, full_path, depth + 1);
              END IF;
            END IF;
          END LOOP;
        END IF;
      END LOOP;
    END;
    $$;

    -- Postgres fires same-event triggers alphabetically. The z prefix puts
    -- field type updates after insertion of the card_meta row.
    CREATE OR REPLACE FUNCTION sync_card_links() RETURNS TRIGGER AS $$
    BEGIN
      IF (TG_OP = 'DELETE') THEN
        DELETE FROM card_links
        WHERE realm_url = OLD.realm_url AND src_url = OLD.url AND src_type = OLD.type;
        DELETE FROM card_field_types
        WHERE realm_url = OLD.realm_url AND url = OLD.url AND type = OLD.type;
        DELETE FROM card_passages
        WHERE realm_url = OLD.realm_url AND url = OLD.url AND type = OLD.type;
        DELETE FROM card_embeddings
        WHERE realm_url = OLD.realm_url AND url = OLD.url AND type = OLD.type;
        RETURN OLD;
      END IF;

      -- Always clear prior derived navigation rows for this (realm, url, type)
      DELETE FROM card_links
      WHERE realm_url = NEW.realm_url AND src_url = NEW.url AND src_type = NEW.type;
      DELETE FROM card_field_types
      WHERE realm_url = NEW.realm_url AND url = NEW.url AND type = NEW.type;

      -- Soft-deleted or errored rows must not retain stale links, field types,
      -- passages, or embeddings.
      IF COALESCE(NEW.is_deleted, FALSE) OR COALESCE(NEW.has_error, FALSE) THEN
        DELETE FROM card_passages
        WHERE realm_url = NEW.realm_url AND url = NEW.url AND type = NEW.type;
        DELETE FROM card_embeddings
        WHERE realm_url = NEW.realm_url AND url = NEW.url AND type = NEW.type;
        UPDATE card_meta
        SET field_types = NULL
        WHERE realm_url = NEW.realm_url AND url = NEW.url AND type = NEW.type;
        RETURN NEW;
      END IF;

      IF NEW.search_doc IS NOT NULL THEN
        INSERT INTO card_links (realm_url, src_url, src_type, field_path, dst_url)
        SELECT DISTINCT
          NEW.realm_url,
          NEW.url,
          NEW.type,
          lnk.field_path,
          lnk.dst_url
        FROM boxel_extract_search_doc_links(NEW.search_doc) AS lnk
        WHERE lnk.dst_url <> ''
        ON CONFLICT DO NOTHING;
      END IF;

      IF NEW.relationship_deps IS NOT NULL AND jsonb_typeof(NEW.relationship_deps) = 'array' THEN
        INSERT INTO card_links (realm_url, src_url, src_type, field_path, dst_url)
        SELECT DISTINCT
          NEW.realm_url,
          NEW.url,
          NEW.type,
          '',
          regexp_replace(dep, '\\.json$', '')
        FROM jsonb_array_elements_text(NEW.relationship_deps) AS dep
        WHERE NOT EXISTS (
          SELECT 1 FROM card_links AS existing
          WHERE existing.realm_url = NEW.realm_url
            AND existing.src_url = NEW.url
            AND existing.src_type = NEW.type
            AND existing.dst_url = regexp_replace(dep, '\\.json$', '')
            AND existing.field_path <> ''
        )
        ON CONFLICT DO NOTHING;
      END IF;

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
        SET field_types = (
          SELECT ARRAY(
            SELECT DISTINCT ft
            FROM jsonb_each(NEW.search_doc -> '_fieldTypes') AS kv
            CROSS JOIN LATERAL jsonb_array_elements_text(kv.value) AS ft
            WHERE jsonb_typeof(kv.value) = 'array'
          )
        )
        WHERE realm_url = NEW.realm_url AND url = NEW.url AND type = NEW.type;
      ELSE
        UPDATE card_meta
        SET field_types = NULL
        WHERE realm_url = NEW.realm_url AND url = NEW.url AND type = NEW.type;
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_sync_card_links ON boxel_index;
    DROP TRIGGER IF EXISTS trg_z_sync_card_links ON boxel_index;
    CREATE TRIGGER trg_z_sync_card_links
      AFTER INSERT OR UPDATE OR DELETE ON boxel_index
      FOR EACH ROW EXECUTE FUNCTION sync_card_links();

    CREATE OR REPLACE FUNCTION sync_query22_truncate() RETURNS TRIGGER AS $$
    BEGIN
      TRUNCATE TABLE boxel_index_values;
      TRUNCATE TABLE card_passages;
      TRUNCATE TABLE card_embeddings;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_sync_query22_truncate ON boxel_index;
    CREATE TRIGGER trg_sync_query22_truncate
      AFTER TRUNCATE ON boxel_index
      FOR EACH STATEMENT EXECUTE FUNCTION sync_query22_truncate();

    -- Backfill field-specific card_links for existing live rows
    INSERT INTO card_links (realm_url, src_url, src_type, field_path, dst_url)
    SELECT DISTINCT
      b.realm_url,
      b.url,
      b.type,
      lnk.field_path,
      lnk.dst_url
    FROM boxel_index AS b
    CROSS JOIN LATERAL boxel_extract_search_doc_links(b.search_doc) AS lnk
    WHERE COALESCE(b.is_deleted, FALSE) = FALSE
      AND COALESCE(b.has_error, FALSE) = FALSE
      AND b.search_doc IS NOT NULL
      AND lnk.dst_url <> ''
    ON CONFLICT DO NOTHING;

    DELETE FROM card_links AS blank
    WHERE blank.field_path = ''
      AND EXISTS (
        SELECT 1 FROM card_links AS named
        WHERE named.realm_url = blank.realm_url
          AND named.src_url = blank.src_url
          AND named.src_type = blank.src_type
          AND named.dst_url = blank.dst_url
          AND named.field_path <> ''
      );

    -- Backfill card_field_types and card_meta.field_types for existing live rows
    INSERT INTO card_field_types (realm_url, field_type, field_path, url, type)
    SELECT DISTINCT
      b.realm_url,
      ft,
      kv.key,
      b.url,
      b.type
    FROM boxel_index AS b
    CROSS JOIN LATERAL jsonb_each(b.search_doc -> '_fieldTypes') AS kv
    CROSS JOIN LATERAL jsonb_array_elements_text(kv.value) AS ft
    WHERE COALESCE(b.is_deleted, FALSE) = FALSE
      AND COALESCE(b.has_error, FALSE) = FALSE
      AND b.search_doc IS NOT NULL
      AND jsonb_typeof(b.search_doc -> '_fieldTypes') = 'object'
      AND jsonb_typeof(kv.value) = 'array'
    ON CONFLICT DO NOTHING;

    UPDATE card_meta AS cm
    SET field_types = sub.fts
    FROM (
      SELECT realm_url, url, type, array_agg(DISTINCT field_type) AS fts
      FROM card_field_types
      GROUP BY realm_url, url, type
    ) AS sub
    WHERE cm.realm_url = sub.realm_url
      AND cm.url = sub.url
      AND cm.type = sub.type
      AND cm.field_types IS NULL;

    -- Mirror additional search columns only when the live table has them.
    DO $$
    DECLARE
      col RECORD;
    BEGIN
      FOR col IN
        SELECT attname, format_type(atttypid, atttypmod) AS sql_type
        FROM pg_attribute
        WHERE attrelid = 'boxel_index'::regclass AND NOT attisdropped
          AND attname IN ('search_tsv', 'pattern_text', 'rank_tsv', 'search_title',
                          'title_sort', 'search_text_fp', 'search_keys_fp')
      LOOP
        EXECUTE format('ALTER TABLE boxel_index_pending ADD COLUMN IF NOT EXISTS %I %s',
                       col.attname, col.sql_type);
      END LOOP;
    END $$;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_sync_query22_truncate ON boxel_index;
    DROP FUNCTION IF EXISTS sync_query22_truncate();
    DROP TRIGGER IF EXISTS trg_z_sync_card_links ON boxel_index;
    DROP FUNCTION IF EXISTS boxel_extract_search_doc_links(jsonb, text, int);
    CREATE OR REPLACE FUNCTION sync_card_links() RETURNS TRIGGER AS $$
    BEGIN
      IF (TG_OP = 'DELETE') THEN
        DELETE FROM card_links
        WHERE realm_url = OLD.realm_url AND src_url = OLD.url AND src_type = OLD.type;
        DELETE FROM card_field_types
        WHERE realm_url = OLD.realm_url AND url = OLD.url AND type = OLD.type;
        RETURN OLD;
      ELSE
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

    CREATE TRIGGER trg_sync_card_links
      AFTER INSERT OR UPDATE OR DELETE ON boxel_index
      FOR EACH ROW EXECUTE FUNCTION sync_card_links();

    DROP TRIGGER IF EXISTS trg_sync_card_meta_search_tsv ON boxel_index;
    DROP FUNCTION IF EXISTS sync_card_meta_search_tsv();
    DROP FUNCTION IF EXISTS build_card_search_tsv(TEXT, TEXT, JSONB);
    DROP FUNCTION IF EXISTS boxel_cosine_distance(DOUBLE PRECISION[], DOUBLE PRECISION[]);
    DROP TABLE IF EXISTS card_embeddings;
    DROP TABLE IF EXISTS card_passages;
    DROP INDEX IF EXISTS idx_card_meta_search_tsv;
    ALTER TABLE card_meta DROP COLUMN IF EXISTS search_tsv;
  `);
};

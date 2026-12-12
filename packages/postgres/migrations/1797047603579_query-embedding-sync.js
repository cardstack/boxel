exports.up = (pgm) => {
  pgm.sql(`
    -- Both backends accept a bound JSON vector. Standard Postgres computes
    -- exact distance over arrays when the optional extension is unavailable.
    DO $setup$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        CREATE OR REPLACE FUNCTION boxel_query_vector(text) RETURNS vector
          LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1::vector';

        ALTER TABLE card_embeddings
          ADD COLUMN IF NOT EXISTS vec_pg vector;

        CREATE OR REPLACE FUNCTION sync_card_embeddings_vec_pg()
        RETURNS TRIGGER
        LANGUAGE plpgsql
        AS $$
        BEGIN
          IF NEW.vec IS NOT NULL AND array_length(NEW.vec, 1) BETWEEN 1 AND 2000 THEN
            NEW.vec_pg := NEW.vec::real[]::vector;
          ELSE
            NEW.vec_pg := NULL;
          END IF;
          RETURN NEW;
        END;
        $$;

        DROP TRIGGER IF EXISTS trg_a_sync_card_embeddings_vec_pg ON card_embeddings;
        CREATE TRIGGER trg_a_sync_card_embeddings_vec_pg
          BEFORE INSERT OR UPDATE OF vec ON card_embeddings
          FOR EACH ROW
          EXECUTE FUNCTION sync_card_embeddings_vec_pg();

        UPDATE card_embeddings
        SET vec_pg = vec::real[]::vector
        WHERE vec_pg IS NULL
          AND vec IS NOT NULL
          AND array_length(vec, 1) BETWEEN 1 AND 2000;

        CREATE INDEX IF NOT EXISTS idx_card_embeddings_hnsw_256
          ON card_embeddings USING hnsw ((vec_pg::vector(256)) vector_cosine_ops)
          WHERE dims = 256 AND vec_pg IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_card_embeddings_hnsw_768
          ON card_embeddings USING hnsw ((vec_pg::vector(768)) vector_cosine_ops)
          WHERE dims = 768 AND vec_pg IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_card_embeddings_hnsw_1024
          ON card_embeddings USING hnsw ((vec_pg::vector(1024)) vector_cosine_ops)
          WHERE dims = 1024 AND vec_pg IS NOT NULL;

      ELSE
        ALTER TABLE card_embeddings ADD COLUMN IF NOT EXISTS vec_pg double precision[]
          GENERATED ALWAYS AS (vec) STORED;
        CREATE OR REPLACE FUNCTION boxel_query_vector(text) RETURNS double precision[]
          LANGUAGE sql IMMUTABLE STRICT AS $fn$
            SELECT ARRAY(SELECT jsonb_array_elements_text($1::jsonb)::double precision)
          $fn$;
        CREATE OR REPLACE FUNCTION cosine_distance(double precision[], double precision[])
          RETURNS double precision LANGUAGE sql IMMUTABLE STRICT
          AS 'SELECT boxel_cosine_distance($1, $2)';
      END IF;
    END $setup$;

    CREATE OR REPLACE FUNCTION boxel_extract_search_doc_vectors(
      doc JSONB,
      prefix TEXT DEFAULT '',
      depth INTEGER DEFAULT 0
    )
    RETURNS TABLE(field_path TEXT, vec DOUBLE PRECISION[])
    LANGUAGE plpgsql
    IMMUTABLE
    AS $$
    DECLARE
      kv RECORD;
      full_path TEXT;
      raw_text TEXT;
      parsed DOUBLE PRECISION[];
    BEGIN
      IF doc IS NULL OR jsonb_typeof(doc) <> 'object' OR depth > 6 THEN
        RETURN;
      END IF;
      FOR kv IN SELECT key, value FROM jsonb_each(doc) LOOP
        IF left(kv.key, 1) = '_' THEN
          CONTINUE;
        END IF;
        full_path := CASE WHEN prefix = '' THEN kv.key ELSE prefix || '.' || kv.key END;
        IF jsonb_typeof(kv.value) = 'string' THEN
          raw_text := kv.value #>> '{}';
          IF left(raw_text, 5) = 'vec:[' AND right(raw_text, 1) = ']' THEN
            BEGIN
              SELECT ARRAY(
                SELECT elem::double precision
                FROM jsonb_array_elements_text(substr(raw_text, 5)::jsonb) AS elem
              ) INTO parsed;
              IF parsed IS NOT NULL AND array_length(parsed, 1) >= 1 THEN
                field_path := full_path;
                vec := parsed;
                RETURN NEXT;
              END IF;
            EXCEPTION WHEN OTHERS THEN
              -- Skip malformed vector string without failing the index write
              NULL;
            END;
          END IF;
        ELSIF jsonb_typeof(kv.value) = 'object' THEN
          RETURN QUERY
            SELECT r.field_path, r.vec
            FROM boxel_extract_search_doc_vectors(kv.value, full_path, depth + 1) AS r;
        END IF;
      END LOOP;
    END;
    $$;

    CREATE OR REPLACE FUNCTION sync_card_embeddings_from_boxel_index()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF TG_OP = 'UPDATE'
         AND OLD.search_doc IS NOT DISTINCT FROM NEW.search_doc
         AND OLD.is_deleted IS NOT DISTINCT FROM NEW.is_deleted
         AND OLD.has_error IS NOT DISTINCT FROM NEW.has_error
         AND (OLD.error_doc IS NULL) = (NEW.error_doc IS NULL)
      THEN
        RETURN NEW;
      END IF;

      IF NEW.is_deleted IS TRUE OR NEW.error_doc IS NOT NULL OR NEW.has_error IS TRUE THEN
        DELETE FROM card_embeddings
        WHERE realm_url = NEW.realm_url
          AND url = NEW.url
          AND type = NEW.type;
        RETURN NEW;
      END IF;

      -- Remove only inline vector fields that were present in OLD.search_doc
      -- and removed in NEW.search_doc, preserving sidecar-only embeddings.
      IF TG_OP = 'UPDATE' AND OLD.search_doc IS NOT NULL THEN
        DELETE FROM card_embeddings AS ce
        WHERE ce.realm_url = NEW.realm_url
          AND ce.url = NEW.url
          AND ce.type = NEW.type
          AND ce.model = 'default'
          AND ce.field_path IN (
            SELECT ov.field_path
            FROM boxel_extract_search_doc_vectors(OLD.search_doc) AS ov
          )
          AND ce.field_path NOT IN (
            SELECT nv.field_path
            FROM boxel_extract_search_doc_vectors(NEW.search_doc) AS nv
          );
      END IF;

      IF NEW.search_doc IS NULL THEN
        RETURN NEW;
      END IF;

      INSERT INTO card_embeddings (realm_url, url, type, field_path, model, dims, vec)
      SELECT
        NEW.realm_url,
        NEW.url,
        NEW.type,
        v.field_path,
        'default',
        array_length(v.vec, 1),
        v.vec
      FROM boxel_extract_search_doc_vectors(NEW.search_doc) AS v
      ON CONFLICT (realm_url, url, type, field_path, model) DO UPDATE SET
        dims = EXCLUDED.dims,
        vec = EXCLUDED.vec;

      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS trg_z_sync_card_embeddings_from_boxel_index ON boxel_index;
    CREATE TRIGGER trg_z_sync_card_embeddings_from_boxel_index
      AFTER INSERT OR UPDATE ON boxel_index
      FOR EACH ROW
      EXECUTE FUNCTION sync_card_embeddings_from_boxel_index();

    -- Backfill existing non-deleted, non-errored cards that carry VectorField values.
    INSERT INTO card_embeddings (realm_url, url, type, field_path, model, dims, vec)
    SELECT
      i.realm_url,
      i.url,
      i.type,
      v.field_path,
      'default',
      array_length(v.vec, 1),
      v.vec
    FROM boxel_index AS i
    CROSS JOIN LATERAL boxel_extract_search_doc_vectors(i.search_doc) AS v
    WHERE i.is_deleted IS NOT TRUE
      AND i.error_doc IS NULL
      AND i.search_doc IS NOT NULL
      AND i.search_doc::text LIKE '%vec:[%'
    ON CONFLICT (realm_url, url, type, field_path, model) DO UPDATE SET
      dims = EXCLUDED.dims,
      vec = EXCLUDED.vec;

    ALTER TABLE prerendered_html ADD COLUMN IF NOT EXISTS markdown_tsv tsvector;
    ALTER TABLE prerendered_html_pending ADD COLUMN IF NOT EXISTS markdown_tsv tsvector;
    CREATE OR REPLACE FUNCTION sync_prerendered_html_markdown_tsv()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF NEW.markdown IS NOT NULL THEN
        NEW.markdown_tsv := to_tsvector('english', markdown_search_text(NEW.markdown));
      ELSE
        NEW.markdown_tsv := NULL;
      END IF;
      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS trg_a_sync_prerendered_html_markdown_tsv ON prerendered_html;
    CREATE TRIGGER trg_a_sync_prerendered_html_markdown_tsv
      BEFORE INSERT OR UPDATE OF markdown ON prerendered_html
      FOR EACH ROW
      EXECUTE FUNCTION sync_prerendered_html_markdown_tsv();

    UPDATE prerendered_html
    SET markdown_tsv = to_tsvector('english', markdown_search_text(markdown))
    WHERE markdown IS NOT NULL AND markdown_tsv IS NULL;

    CREATE INDEX IF NOT EXISTS prerendered_html_markdown_tsv_idx
      ON prerendered_html USING gin (markdown_tsv) WHERE markdown_tsv IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_z_sync_card_embeddings_from_boxel_index ON boxel_index;
    DROP FUNCTION IF EXISTS sync_card_embeddings_from_boxel_index();
    DROP FUNCTION IF EXISTS boxel_extract_search_doc_vectors(JSONB, TEXT, INTEGER);

    DROP TRIGGER IF EXISTS trg_a_sync_prerendered_html_markdown_tsv ON prerendered_html;
    DROP FUNCTION IF EXISTS sync_prerendered_html_markdown_tsv();
    DROP INDEX IF EXISTS idx_card_embeddings_hnsw_1024;
    DROP INDEX IF EXISTS idx_card_embeddings_hnsw_768;
    DROP INDEX IF EXISTS idx_card_embeddings_hnsw_256;
    DROP TRIGGER IF EXISTS trg_a_sync_card_embeddings_vec_pg ON card_embeddings;
    DROP FUNCTION IF EXISTS sync_card_embeddings_vec_pg();
    ALTER TABLE card_embeddings DROP COLUMN IF EXISTS vec_pg;

    DROP FUNCTION IF EXISTS boxel_query_vector(text);
    DROP FUNCTION IF EXISTS cosine_distance(double precision[], double precision[]);
    DROP INDEX IF EXISTS prerendered_html_markdown_tsv_idx;
    ALTER TABLE prerendered_html DROP COLUMN IF EXISTS markdown_tsv;
    ALTER TABLE prerendered_html_pending DROP COLUMN IF EXISTS markdown_tsv;
  `);
};

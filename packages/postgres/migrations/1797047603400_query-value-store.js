exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS boxel_index_value_realms (
      id SERIAL PRIMARY KEY,
      realm_url TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS boxel_index_value_paths (
      id SERIAL PRIMARY KEY,
      path TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS boxel_index_value_cards (
      id BIGSERIAL PRIMARY KEY,
      realm_url TEXT NOT NULL,
      url TEXT NOT NULL,
      UNIQUE (realm_url, url)
    );

    CREATE TABLE IF NOT EXISTS boxel_index_values (
      realm_id INTEGER NOT NULL,
      path_id INTEGER NOT NULL,
      card_id BIGINT NOT NULL,
      txt TEXT,
      num DOUBLE PRECISION
    );

    -- If upgrading a database that already had the legacy boxel_index_values schema
    -- (with NOT NULL type_id/kind columns), relax those constraints so the slim
    -- trigger writer can maintain the table without dropping existing rows.
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'boxel_index_values' AND column_name = 'type_id'
      ) THEN
        ALTER TABLE boxel_index_values ALTER COLUMN type_id DROP NOT NULL;
      END IF;
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'boxel_index_values' AND column_name = 'kind'
      ) THEN
        ALTER TABLE boxel_index_values ALTER COLUMN kind DROP NOT NULL;
      END IF;
    END;
    $$;

    -- Two cross-type covering B-tree indexes + card_id index for O(k) trigger deletes.
    CREATE INDEX IF NOT EXISTS idx_biv_realm_path_txt
      ON boxel_index_values (realm_id, path_id, txt)
      INCLUDE (card_id)
      WHERE txt IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_biv_realm_path_num
      ON boxel_index_values (realm_id, path_id, num)
      INCLUDE (card_id)
      WHERE num IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_biv_card_id
      ON boxel_index_values (card_id);

    -- Recursively flatten a card's search_doc JSONB into (path, txt, num) rows.
    -- Caps string length at 512 characters to stay well below Postgres's 2704-byte B-tree limit.
    CREATE OR REPLACE FUNCTION extract_search_doc_values(
      doc JSONB,
      prefix TEXT DEFAULT '',
      depth INTEGER DEFAULT 0
    )
    RETURNS TABLE(path TEXT, txt TEXT, num DOUBLE PRECISION)
    LANGUAGE plpgsql
    IMMUTABLE
    AS $$
    DECLARE
      jtype TEXT;
      k TEXT;
      v JSONB;
      child_path TEXT;
      elem JSONB;
      num_val DOUBLE PRECISION;
    BEGIN
      IF doc IS NULL OR depth > 6 THEN
        RETURN;
      END IF;

      jtype := jsonb_typeof(doc);

      IF jtype = 'object' THEN
        FOR k, v IN SELECT * FROM jsonb_each(doc) LOOP
          -- Skip internal synthetic keys except _title and _cardType
          IF left(k, 1) = '_' AND k NOT IN ('_title', '_cardType') THEN
            CONTINUE;
          END IF;
          child_path := CASE WHEN prefix = '' THEN k ELSE prefix || '.' || k END;
          RETURN QUERY SELECT * FROM extract_search_doc_values(v, child_path, depth + 1);
        END LOOP;
      ELSIF jtype = 'array' THEN
        IF prefix <> '' THEN
          FOR elem IN SELECT * FROM jsonb_array_elements(doc) LOOP
            RETURN QUERY SELECT * FROM extract_search_doc_values(elem, prefix, depth + 1);
          END LOOP;
        END IF;
      ELSIF prefix <> '' THEN
        IF jtype = 'string' THEN
          path := prefix;
          txt := left(doc #>> '{}', 512);
          num := NULL;
          RETURN NEXT;
        ELSIF jtype = 'number' THEN
          BEGIN
            num_val := (doc #>> '{}')::DOUBLE PRECISION;
            path := prefix;
            txt := NULL;
            num := num_val;
            RETURN NEXT;
          EXCEPTION WHEN others THEN
            -- Ignore non-finite or malformed numeric tokens
          END;
        ELSIF jtype = 'boolean' THEN
          path := prefix;
          txt := doc #>> '{}';
          num := NULL;
          RETURN NEXT;
        END IF;
      END IF;
    END;
    $$;

    CREATE OR REPLACE FUNCTION refresh_boxel_index_values_for_row(
      p_realm_url TEXT,
      p_url TEXT,
      p_search_doc JSONB
    )
    RETURNS VOID
    LANGUAGE plpgsql
    AS $$
    DECLARE
      v_realm_id INTEGER;
      v_card_id BIGINT;
    BEGIN
      INSERT INTO boxel_index_value_realms (realm_url)
      VALUES (p_realm_url)
      ON CONFLICT (realm_url) DO NOTHING;

      SELECT id INTO v_realm_id
      FROM boxel_index_value_realms
      WHERE realm_url = p_realm_url;

      INSERT INTO boxel_index_value_cards (realm_url, url)
      VALUES (p_realm_url, p_url)
      ON CONFLICT (realm_url, url) DO NOTHING;

      SELECT id INTO v_card_id
      FROM boxel_index_value_cards
      WHERE realm_url = p_realm_url AND url = p_url;

      DELETE FROM boxel_index_values WHERE card_id = v_card_id;

      IF p_search_doc IS NULL THEN
        RETURN;
      END IF;

      -- Ensure all paths exist in the path dictionary before bulk insert
      INSERT INTO boxel_index_value_paths (path)
      SELECT DISTINCT e.path
      FROM extract_search_doc_values(p_search_doc) AS e
      ON CONFLICT (path) DO NOTHING;

      INSERT INTO boxel_index_values (realm_id, path_id, card_id, txt, num)
      SELECT v_realm_id, vp.id, v_card_id, e.txt, e.num
      FROM extract_search_doc_values(p_search_doc) AS e
      JOIN boxel_index_value_paths AS vp ON vp.path = e.path;
    END;
    $$;

    CREATE OR REPLACE FUNCTION sync_boxel_index_values()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
    DECLARE
      v_card_id BIGINT;
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.type = 'instance' THEN
          SELECT id INTO v_card_id
          FROM boxel_index_value_cards
          WHERE realm_url = OLD.realm_url AND url = OLD.url;
          IF v_card_id IS NOT NULL THEN
            DELETE FROM boxel_index_values WHERE card_id = v_card_id;
          END IF;
        END IF;
        RETURN OLD;
      END IF;

      IF NEW.type <> 'instance' THEN
        RETURN NEW;
      END IF;

      IF TG_OP = 'UPDATE'
         AND OLD.search_doc IS NOT DISTINCT FROM NEW.search_doc
         AND OLD.is_deleted IS NOT DISTINCT FROM NEW.is_deleted
         AND OLD.has_error IS NOT DISTINCT FROM NEW.has_error THEN
        RETURN NEW;
      END IF;

      IF COALESCE(NEW.is_deleted, FALSE) OR COALESCE(NEW.has_error, FALSE) OR NEW.search_doc IS NULL THEN
        SELECT id INTO v_card_id
        FROM boxel_index_value_cards
        WHERE realm_url = NEW.realm_url AND url = NEW.url;
        IF v_card_id IS NOT NULL THEN
          DELETE FROM boxel_index_values WHERE card_id = v_card_id;
        END IF;
        RETURN NEW;
      END IF;

      PERFORM refresh_boxel_index_values_for_row(NEW.realm_url, NEW.url, NEW.search_doc);
      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS trg_sync_boxel_index_values ON boxel_index;
    CREATE TRIGGER trg_sync_boxel_index_values
      AFTER INSERT OR UPDATE OR DELETE ON boxel_index
      FOR EACH ROW
      EXECUTE FUNCTION sync_boxel_index_values();

    -- Zero-reindex backfill for any existing live instance rows (skip if already populated)
    DO $$
    DECLARE
      r RECORD;
    BEGIN
      IF EXISTS (SELECT 1 FROM boxel_index_values LIMIT 1) THEN
        RETURN;
      END IF;
      FOR r IN
        SELECT realm_url, url, search_doc
        FROM boxel_index
        WHERE type = 'instance'
          AND NOT COALESCE(is_deleted, FALSE)
          AND NOT COALESCE(has_error, FALSE)
          AND search_doc IS NOT NULL
      LOOP
        PERFORM refresh_boxel_index_values_for_row(r.realm_url, r.url, r.search_doc);
      END LOOP;
    END;
    $$;

    -- Grant privileges to application role if distinct from migration runner
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'boxel') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON
          boxel_index_value_realms,
          boxel_index_value_paths,
          boxel_index_value_cards,
          boxel_index_values
        TO boxel;
        GRANT USAGE, SELECT ON SEQUENCE
          boxel_index_value_realms_id_seq, boxel_index_value_paths_id_seq,
          boxel_index_value_cards_id_seq TO boxel;
      END IF;
    END;
    $$;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_sync_boxel_index_values ON boxel_index;
    DROP FUNCTION IF EXISTS sync_boxel_index_values();
    DROP FUNCTION IF EXISTS refresh_boxel_index_values_for_row(TEXT, TEXT, JSONB);
    DROP FUNCTION IF EXISTS extract_search_doc_values(JSONB, TEXT, INTEGER);
    DROP TABLE IF EXISTS boxel_index_values;
    DROP TABLE IF EXISTS boxel_index_value_cards;
    DROP TABLE IF EXISTS boxel_index_value_paths;
    DROP TABLE IF EXISTS boxel_index_value_realms;
  `);
};

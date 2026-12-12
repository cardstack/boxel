// Align `card_meta` ownership and table privileges with `boxel_index`.
//
// `sync_card_meta()` and `sync_card_meta_truncate()` execute with the caller's
// privileges (`SECURITY INVOKER`) whenever rows are written to `boxel_index`.
// In environments where migrations run under a different role than the runtime
// realm-server/worker role, `card_meta` must be owned by (or granted DML and
// TRUNCATE privileges to) every role that can access `boxel_index`, and
// readable by `readonly_role` when present.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    DO $$
    DECLARE
      idx_owner text;
      g record;
    BEGIN
      IF to_regclass('public.card_meta') IS NULL THEN
        RETURN;
      END IF;

      SELECT tableowner INTO idx_owner
      FROM pg_tables
      WHERE schemaname = 'public' AND tablename = 'boxel_index';

      IF idx_owner IS NOT NULL THEN
        IF pg_has_role(current_user, idx_owner, 'MEMBER') THEN
          EXECUTE format('ALTER TABLE public.card_meta OWNER TO %I', idx_owner);
          IF to_regprocedure('public.sync_card_meta()') IS NOT NULL THEN
            EXECUTE format('ALTER FUNCTION public.sync_card_meta() OWNER TO %I', idx_owner);
          END IF;
          IF to_regprocedure('public.sync_card_meta_truncate()') IS NOT NULL THEN
            EXECUTE format('ALTER FUNCTION public.sync_card_meta_truncate() OWNER TO %I', idx_owner);
          END IF;
        ELSE
          EXECUTE format(
            'GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.card_meta TO %I',
            idx_owner
          );
        END IF;
      END IF;

      FOR g IN
        SELECT DISTINCT grantee, privilege_type
        FROM information_schema.role_table_grants
        WHERE table_schema = 'public'
          AND table_name = 'boxel_index'
          AND grantee <> 'PUBLIC'
          AND privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
      LOOP
        EXECUTE format(
          'GRANT %s ON TABLE public.card_meta TO %I',
          g.privilege_type,
          g.grantee
        );
      END LOOP;

      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'readonly_role') THEN
        GRANT SELECT ON TABLE public.card_meta TO readonly_role;
      END IF;
    END
    $$;
  `);
};

exports.down = () => {
  // No-op: revoking privileges on rollback would break active `boxel_index`
  // writers while `trg_sync_card_meta` is still attached.
};

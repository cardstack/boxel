import type { DBAdapter } from '@cardstack/runtime-common';

// Turns recording on for every realm registered from here on, as the rollout
// does for new realms once it reaches an environment. Each test starts from
// its own copy of the database, so the trigger ends with it.
export async function recordNewRealms(dbAdapter: DBAdapter): Promise<void> {
  await dbAdapter.execute(`
    CREATE FUNCTION record_new_realm() RETURNS trigger AS $$
    BEGIN
      INSERT INTO realm_history_state (realm_id, enabled) VALUES (NEW.id, true);
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql`);
  await dbAdapter.execute(`
    CREATE TRIGGER record_new_realm AFTER INSERT ON realm_registry
    FOR EACH ROW EXECUTE FUNCTION record_new_realm()`);
}

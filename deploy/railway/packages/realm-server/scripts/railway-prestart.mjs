// Railway-only pre-start for the derived (lattice/server-slice) stack, which
// runs beside the Query V2 stack and shares its Synapse.
// Staging gets these from its ops setup; Railway has none, so this does them:
//   1. checks that every stack-specific setting is set and none points at the
//      Query V2 stack (no defaults: a missing value stops the start);
//   2. registers the realm server's and each realm's Matrix user on the shared
//      Synapse, idempotently, under this stack's own usernames;
//   3. runs the migrations (realm only);
//   4. grants each shared realm its owner and public read (realm only): the
//      migrations seed these rows only for staging's, production's and
//      localhost's URLs, so without this every shared realm but base has no
//      rows at all and answers 401 to every caller;
//   5. QV2_HOLD=true: stops here, without serving.
// Usage: node railway-prestart.mjs <role>   (role: realm | worker)
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import pg from 'pg';

const role = process.argv[2];
const hold = () => {
  console.log(
    `[railway-prestart] QV2_HOLD=true: ${role} is held (not serving)`,
  );
  setInterval(() => {}, 1 << 30);
};

function required(name) {
  let value = process.env[name];
  if (value === undefined || value === '')
    throw new Error(`[railway-prestart] ${name} must be set (no default)`);
  return value;
}

// The Query V2 stack's names. The derived stack must use none of them.
const QV2_DATABASES = new Set(['boxel', 'qv2', 'synapse', 'postgres']);
const QV2_PGHOST = 'postgres.railway.internal';
const QV2_BOT = 'realm_server';

// The realms this stack mounts, by the stem of their Matrix username. Must
// match start-railway-staging-body.sh.
const REALM_STEMS = ['base', 'catalog', 'skills', 'pretui', 'openrouter'];

// Service variables set before the rename carry the LATTICE_* names; read
// them under the new names so a deploy needs no settings change.
for (let name of ['REALM_SERVER_ORIGIN', 'HOST_ORIGIN', 'SITES_DOMAIN']) {
  if (!process.env[`DERIVED_${name}`] && process.env[`LATTICE_${name}`]) {
    process.env[`DERIVED_${name}`] = process.env[`LATTICE_${name}`];
  }
}

function checkSettings() {
  for (let name of [
    'MATRIX_URL',
    'MATRIX_SERVER_NAME',
    'PRERENDER_MANAGER_URL',
    'DERIVED_REALM_SERVER_ORIGIN',
    'PGHOST',
    'PGDATABASE',
    'PGUSER',
  ])
    required(name);
  if (role === 'realm')
    for (let name of [
      'DERIVED_HOST_ORIGIN',
      'SECURE_ORIGIN_URL',
      'DERIVED_SITES_DOMAIN',
      'BOXEL_HOST_URL',
    ])
      required(name);
  if (QV2_DATABASES.has(process.env.PGDATABASE))
    throw new Error(
      `Refusing PGDATABASE=${process.env.PGDATABASE}: that name belongs to another stack`,
    );
  if (process.env.PGUSER === 'postgres')
    throw new Error("Refusing PGUSER=postgres: use the stack's own role");
  if (process.env.PGHOST === QV2_PGHOST)
    throw new Error(
      `Refusing PGHOST=${QV2_PGHOST}: the derived stack has its own Postgres`,
    );
  let bot = required('REALM_SERVER_MATRIX_USERNAME');
  if (bot === QV2_BOT || !bot.endsWith('_realm-server'))
    throw new Error(
      'REALM_SERVER_MATRIX_USERNAME must end in _realm-server (so the platform counts it as a bot) and must not be realm_server',
    );
  if (role !== 'realm') return [bot];
  let suffix = required('REALM_MATRIX_USERNAME_SUFFIX');
  if (!/^_[a-z0-9]+$/.test(suffix))
    throw new Error(
      'REALM_MATRIX_USERNAME_SUFFIX must look like _derived (realm users are <stem><suffix>_realm)',
    );
  return [bot, ...REALM_STEMS.map((stem) => `${stem}${suffix}_realm`)];
}

async function retry429(url, options) {
  for (let i = 0; i < 30; i++) {
    const r = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(30_000),
    });
    if (r.status !== 429) return r;
    const body = await r.json().catch(() => ({}));
    await new Promise((res) =>
      setTimeout(res, Math.max(1000, Number(body.retry_after_ms) || 5000)),
    );
  }
  throw new Error('Matrix rate limit outlasted the bootstrap');
}

async function bootstrapMatrix(REALM_USERS) {
  const url = process.env.MATRIX_URL.replace(/\/$/, '');
  const seed = process.env.REALM_SECRET_SEED;
  const shared = process.env.MATRIX_REGISTRATION_SHARED_SECRET;
  if (!seed || !shared)
    throw new Error(
      'Missing REALM_SECRET_SEED or MATRIX_REGISTRATION_SHARED_SECRET',
    );
  for (const username of REALM_USERS) {
    const password = createHash('sha256')
      .update(username)
      .update(seed)
      .digest('hex');
    const n = await fetch(`${url}/_synapse/admin/v1/register`);
    if (!n.ok) throw new Error(`Matrix registration nonce: ${n.status}`);
    const { nonce } = await n.json();
    const mac = createHmac('sha1', shared)
      .update([nonce, username, password, 'notadmin'].join('\x00'))
      .digest('hex');
    const r = await fetch(`${url}/_synapse/admin/v1/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce, username, password, admin: false, mac }),
    });
    if (r.ok) {
      await r.body.cancel();
      console.log(`[railway-prestart] created Matrix user ${username}`);
      continue;
    }
    const f = await r.json();
    if (f.errcode !== 'M_USER_IN_USE')
      throw new Error(
        `Matrix registration refused (${r.status}) for ${username}`,
      );
    const login = await retry429(`${url}/_matrix/client/v3/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: username },
        password,
      }),
    });
    if (!login.ok)
      throw new Error(
        `Existing Matrix user ${username} does not accept its seed-derived password (${login.status})`,
      );
    const { access_token } = await login.json();
    const out = await retry429(`${url}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access_token}` },
    });
    await out.body?.cancel();
  }
  console.log('[railway-prestart] Matrix realm users ready');
}

// The URL each shared realm's permission rows are keyed by: base keeps its
// canonical URL (the realm server maps it to <origin>/base/), the others
// are mounted at their public URL. Must match start-railway-staging-body.sh.
function sharedRealmURL(stem) {
  if (stem === 'base') return 'https://cardstack.com/base/';
  return new URL(`/${stem}/`, process.env.DERIVED_REALM_SERVER_ORIGIN).href;
}

// The same grants lattice-infra's bootstrap-db.mjs gives the Query V2
// stack's shared realms: the realm's own Matrix user owns it, and anyone
// may read it. Owner rows the migrations seeded for another homeserver are
// removed so the realm has one owner. Idempotent.
async function grantSharedRealms() {
  const suffix = process.env.REALM_MATRIX_USERNAME_SUFFIX;
  const server = process.env.MATRIX_SERVER_NAME;
  const client = new pg.Client();
  await client.connect();
  try {
    await client.query('BEGIN');
    for (const stem of REALM_STEMS) {
      const url = sharedRealmURL(stem);
      const owner = `@${stem}${suffix}_realm:${server}`;
      await client.query(
        'DELETE FROM realm_user_permissions WHERE realm_url=$1 AND realm_owner=true AND username<>$2',
        [url, owner],
      );
      for (const [username, read, write, realmOwner] of [
        [owner, true, true, true],
        ['*', true, false, false],
      ]) {
        await client.query(
          `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (realm_url, username)
           DO UPDATE SET read=EXCLUDED.read, write=EXCLUDED.write, realm_owner=EXCLUDED.realm_owner`,
          [url, username, read, write, realmOwner],
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
  console.log(
    `[railway-prestart] shared realms readable: ${REALM_STEMS.map(sharedRealmURL).join(' ')}`,
  );
}

// A database made before the rename has the live-query tables under their
// old names: their migrations were edited in place, so they count as run and
// won't create the new ones. Rename the tables and their indexes once.
// Idempotent, and a no-op on a fresh database.
const RENAMES = [
  ['TABLE', 'lattice_live_queries', 'live_queries'],
  ['TABLE', 'lattice_live_query_holders', 'live_query_holders'],
  ['INDEX', 'lattice_live_queries_realm_hash', 'live_queries_realm_hash'],
  ['INDEX', 'lattice_live_query_holders_expires', 'live_query_holders_expires'],
  // A primary key's index carries the key's name, so this renames both.
  ['INDEX', 'lattice_live_queries_pkey', 'live_queries_pkey'],
  ['INDEX', 'lattice_live_query_holders_pkey', 'live_query_holders_pkey'],
];
async function renameLiveQueryTables() {
  const client = new pg.Client();
  await client.connect();
  try {
    for (const [kind, from, to] of RENAMES) {
      const { rows } = await client.query(
        'SELECT to_regclass($1) AS old, to_regclass($2) AS new',
        [from, to],
      );
      if (rows[0].old && !rows[0].new) {
        await client.query(`ALTER ${kind} ${from} RENAME TO ${to}`);
        console.log(`[railway-prestart] renamed ${from} to ${to}`);
      }
    }
  } finally {
    await client.end();
  }
}

if (role === 'realm') {
  let users = checkSettings();
  await bootstrapMatrix(users);
  await renameLiveQueryTables();
  execFileSync(process.execPath, ['scripts/run-migrations.ts'], {
    stdio: 'inherit',
  });
  console.log('[railway-prestart] migrations applied');
  await grantSharedRealms();
  if (process.env.QV2_HOLD === 'true') hold();
  else process.exit(0);
} else if (role === 'worker') {
  checkSettings();
  if (process.env.QV2_HOLD === 'true') hold();
  else process.exit(0);
} else throw new Error(`unknown role ${role}`);

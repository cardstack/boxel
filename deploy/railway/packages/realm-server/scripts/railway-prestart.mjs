// Railway-only pre-start for the staging-equivalent Query V2 stack.
// Staging gets these from its ops setup; Railway has none, so this does them:
//   1. registers the realm server's and each realm's Matrix user on our own
//      Synapse (staging pre-registers them on matrix-staging), idempotently;
//   2. runs the migrations (staging runs them as a separate boxel-pg-migration
//      ECS task before rolling the realm server);
//   3. QV2_HOLD=true: stops here, without serving, so orb rows can be loaded.
// Usage: node railway-prestart.mjs <role>   (role: realm | worker)
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const role = process.argv[2];
const hold = () => {
  console.log(
    `[railway-prestart] QV2_HOLD=true: ${role} is held (not serving)`,
  );
  setInterval(() => {}, 1 << 30);
};

const REALM_USERS = [
  'realm_server',
  'base_realm',
  'catalog_realm',
  'submission_realm',
  'skills_realm',
  'pretui_realm',
  'boxel_homepage_realm',
  'openrouter_realm',
];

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

async function bootstrapMatrix() {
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

if (role === 'realm') {
  if (process.env.PGDATABASE === 'boxel')
    throw new Error(
      'Refusing PGDATABASE=boxel (the Lattice database); use qv2',
    );
  await bootstrapMatrix();
  execFileSync(process.execPath, ['scripts/run-migrations.ts'], {
    stdio: 'inherit',
  });
  console.log('[railway-prestart] migrations applied');
  if (process.env.QV2_HOLD === 'true') hold();
  else process.exit(0);
} else if (role === 'worker') {
  if (process.env.PGDATABASE === 'boxel')
    throw new Error(
      'Refusing PGDATABASE=boxel (the Lattice database); use qv2',
    );
  if (process.env.QV2_HOLD === 'true') hold();
  else process.exit(0);
} else throw new Error(`unknown role ${role}`);

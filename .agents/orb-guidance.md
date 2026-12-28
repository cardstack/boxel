# boxel in an Amp orb

This orb was prepared by `.agents/setup`: mise's node and pnpm (on PATH through
the shims), `pnpm install`, the mkcert dev cert, Puppeteer's pinned Chrome, the
postgres, synapse and smtp4dev images, and built boxel-icons, boxel-ui and host
dist. Docker runs under systemd; `docker` works without sudo.

## Memory is the constraint

Your commands and orb services share one memory cgroup, 6 GiB on a1.medium
(8 GB), and the kernel kills the largest process in it when it fills. Long
before that, the machine thrashes: Chrome takes over 30 s to open a tab and
tests time out. Docker's containers sit outside the cgroup. Check use with
`grep ^anon /sys/fs/cgroup/amp.slice/amp-workload.slice/memory.stat`.
Measured on a1.medium:

| Running                                         | Memory                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| realm-server test stack, idle                   | 3.9 GB                                                             |
| one realm-server test file, on top of the stack | 1.5 GB more, or up to the cap for files that start several Chromes |
| `pnpm lint:js` in packages/host                 | 4.7 GB, 1 min 40 s                                                 |
| `pnpm lint:types` in packages/host              | 3.8 GB, 45 s                                                       |
| `pnpm lint:js` in packages/realm-server         | 1.5 GB, 35 s                                                       |
| `pnpm lint:types` in packages/realm-server      | 2.6 GB, 30 s                                                       |

## What to run here

- Lint and type check the packages you changed, one package at a time and
  with the test stack stopped (`amp orb service stop realm-server-test-stack`).
  In packages/host run `pnpm lint:js`, `pnpm lint:types` and `pnpm lint:hbs`
  one after another: `pnpm lint` runs them at once and runs out of memory.
  In packages/realm-server `pnpm lint` fits (about 4.1 GB).
- realm-server tests, one file at a time. Start the stack with
  `amp orb services ensure` (the `realm-server-test-stack` service in
  `.amp/services.yaml`; about a minute until it is ready), register the realm
  users once per stack (`pnpm register-realm-users` in packages/matrix), then in
  packages/realm-server run
  `TEST_FILES=server-endpoints/index-responses-test pnpm test:wait-for-servers`.
  Start the stack through the service rather than `mise run
test-services:realm-server`: the service leaves out what the suite doesn't
  use. On a1.medium, files that launch their own prerender servers (such as
  `prerender-server-test`) thrash and time out; run those on an a1.large orb
  or leave them to CI.
- After changing host, base, runtime-common or boxel-ui code that the test
  stack serves, rebuild the host dist
  (`NODE_OPTIONS=--max-old-space-size=4096 pnpm build` in packages/host,
  about 2 minutes, with the stack stopped) and restart the service.
- Package suites that need no stack, such as packages/mcp-server.

## Leave to CI

- The whole realm-server suite (about 2.5 hours in one process; CI runs 8 shards).
- Host (Ember) tests, matrix Playwright tests and the full dev stack
  (`mise run dev`, `dev-all`): they don't fit an a1.medium orb.

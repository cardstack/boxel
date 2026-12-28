import { execFileSync } from 'child_process';
import { join } from 'path';
import {
  synapseStart,
  synapseStop,
  registerUser,
  createRegistrationToken,
} from '../support/synapse/index.ts';
import {
  appURL,
  startServer as startRealmServer,
  startPrerenderServer,
} from '../support/isolated-realm-server.ts';
import type { IsolatedRealmServer } from '../support/isolated-realm-server.ts';
import { registerRealmUsers, REGISTRATION_TOKEN } from '../helpers/index.ts';
import { smtpStart, smtpStop } from '../docker/smtp4dev.ts';
import { mockOauth2Start, mockOauth2Stop } from '../docker/mock-oauth2.ts';
import { synapseTemplateOf } from '../support/shard-spec-files.ts';

export default async function setup() {
  // Every realm server the specs start serves a secure origin, which is
  // served from the secure origin's build, so the build comes first.
  execFileSync('pnpm', ['build'], {
    cwd: join(import.meta.dirname, '..', '..', 'secure-origin'),
    stdio: 'inherit',
  });
  await smtpStart();
  // The mock OIDC provider stands in for Google in the realm server's Google
  // sign-in on the secure origin.
  await mockOauth2Start();
  // The run's specs were chosen for this template (see playwright.config.ts).
  const synapse = await synapseStart({
    template: synapseTemplateOf(process.env.MATRIX_SYNAPSE_TEMPLATE),
    // The invite module asks the realm server the specs start below, which
    // listens on the host at appURL's port.
    realmServerURL: `https://host.docker.internal:${new URL(appURL).port}`,
  });
  await registerRealmUsers(synapse);
  let admin = await registerUser(synapse, 'admin', 'adminpass', true);
  await createRegistrationToken(admin.accessToken, REGISTRATION_TOKEN);
  const prerenderServer = await startPrerenderServer();
  const matrixURL = `http://localhost:${synapse.port}`;
  let realmServer: IsolatedRealmServer;
  try {
    realmServer = await startRealmServer({
      synapse,
      prerenderURL: prerenderServer.url,
    });
  } catch (err) {
    await prerenderServer.stop();
    throw err;
  }
  process.env.MATRIX_TEST_CONTEXT = JSON.stringify({
    adminAccessToken: admin.accessToken,
    synapse,
    realmServerDb: realmServer.db,
    matrixUrl: matrixURL,
    prerenderUrl: prerenderServer.url,
  });
  return async () => {
    // Every service is stopped even when an earlier stop throws, so no run
    // leaves the stack's processes behind. The realm server's stop throws when
    // the stack's realm-historian exited during the run, which fails the run
    // once everything has stopped.
    let failure: unknown;
    for (let stop of [
      () => synapseStop(synapse.synapseId),
      () => realmServer.stop(),
      () => prerenderServer.stop(),
      () => smtpStop(),
      () => mockOauth2Stop(),
    ]) {
      try {
        await stop();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) {
      throw failure;
    }
  };
}

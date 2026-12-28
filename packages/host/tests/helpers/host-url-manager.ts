import { click, waitFor } from '@ember/test-helpers';

import { CardsGrid } from '@cardstack/base/cards-grid';

import { baseRealm } from '@cardstack/runtime-common';

import { FakeHostURLs } from './fake-host-urls';
import { setupFeatureFlag } from './feature-flags';
import { setupMockMatrix } from './mock-matrix';
import { setupApplicationTest } from './setup';

import {
  SYSTEM_CARD_FIXTURE_CONTENTS,
  setupAcceptanceTestRealm,
  setupLocalIndexing,
  setupOnSave,
  setupRealmCacheTeardown,
  testRealmURL,
  visitOperatorMode,
  withCachedRealmSetup,
} from './index';

// Shared setup for the host URL manager's acceptance test modules.

const personCardSource = `
  import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Person extends CardDef {
    static displayName = 'Person';
    @field firstName = contains(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template><p><@fields.firstName /></p></template>
    };
  }
`;

// Sets up a host URL manager module: the app, a test realm with this realm
// config, and a fake of the host URL endpoints. Returns the fake.
export function setupHostURLManager(
  hooks: NestedHooks,
  realmJSON: string,
  extraContents: Record<string, unknown> = {},
) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupRealmCacheTeardown(hooks);
  setupFeatureFlag(hooks, 'hostModeV2');

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
  });

  let state = { fake: undefined as unknown as FakeHostURLs };

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () => {
      await setupAcceptanceTestRealm({
        mockMatrixUtils,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'index.json': new CardsGrid(),
          'realm.json': realmJSON,
          'person.gts': personCardSource,
          'Person/1.json': {
            data: {
              type: 'card',
              attributes: { firstName: 'A' },
              meta: { adoptsFrom: { module: '../person', name: 'Person' } },
            },
          },
          ...extraContents,
        },
      });
    });
    state.fake = new FakeHostURLs();
    state.fake.install();
  });

  hooks.afterEach(function () {
    state.fake.restore();
  });

  return state;
}

export async function openManager() {
  await visitOperatorMode({
    submode: 'host',
    trail: [`${testRealmURL}Person/1.json`],
  });
  await click('[data-test-publish-realm-button]');
  await waitFor('[data-test-host-url-manager]');
  // Each loaded state shows its host URLs or what visitors can see.
  await waitFor('[data-test-mounted-at], [data-test-visibility-note]');
}

import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import {
  click,
  waitFor,
  waitUntil,
  find,
  fillIn,
  settled,
  triggerKeyEvent,
  triggerEvent,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import window from 'ember-window-mock';
import { module, test } from 'qunit';

import { baseRealm, baseRealmRRI } from '@cardstack/runtime-common';

import type ScrollPositionService from '@cardstack/host/services/scroll-position-service';
import WriteTextFileTool from '@cardstack/host/tools/write-text-file';
import {
  CodeModePanelWidths,
  ScrollPositions,
} from '@cardstack/host/utils/local-storage-keys';

import {
  elementIsVisible,
  setupLocalIndexing,
  setupRealmCacheTeardown,
  testModuleRealm,
  testRealmURL,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  setupAuthEndpoints,
  setupUserSubscription,
  withCachedRealmSetup,
  realmConfigCardJSON,
} from '../../helpers';

import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupApplicationTest } from '../../helpers/setup';

import type { TestRealmAdapter } from '../../helpers/adapter';

const indexCardSource = `
  import { CardDef, Component } from "@cardstack/base/card-api";

  export class Index extends CardDef {
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <div data-test-index-card>
          Hello, world!
        </div>
      </template>
    };
  }
`;

const personCardSource = `
  import { contains, containsMany, field, linksToMany, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
import WriteTextFileTool from '../../../app/tools/write-text-file';
  import { Friend } from './friend';
  import { bxl, jq } from '@cardstack/bxl';

  export class Person extends CardDef {
    static displayName = 'Person';
    @field firstName = contains(StringField);
    @field lastName = contains(StringField);
    @field cardTitle = contains(StringField, {
      computeVia: bxl(jq\`js_join([[.firstName, .lastName][] as $item | if js_truthy($item) then $item else empty end]; " ")\`),
    });
    @field friends = linksToMany(Friend);
    @field address = containsMany(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <div data-test-person>
          <p>First name: <@fields.firstName /></p>
          <p>Last name: <@fields.lastName /></p>
          <p>Title: <@fields.cardTitle /></p>
          <p>Address List: <@fields.address /></p>
          <p>Friends: <@fields.friends /></p>
        </div>
        <style scoped>
          div {
            color: green;
            content: '';
          }
        </style>
      </template>
    };
  }
`;

const employeeCardSource = `
  import {
    contains,
    field,
    Component,
  } from '@cardstack/base/card-api';
  import StringField from '@cardstack/base/string';
  import { Person } from './person';

  export class Employee extends Person {
    static displayName = 'Employee';
    @field department = contains(StringField);

    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <@fields.firstName /> <@fields.lastName />

        Department: <@fields.department />
      </template>
    };
  }
`;

const inThisFileSource = `
  import {
    contains,
    field,
    CardDef,
    FieldDef,
  } from '@cardstack/base/card-api';
  import StringField from '@cardstack/base/string';

  export const exportedVar = 'exported var';

  const localVar = 'local var';

  class LocalClass {}
  export class ExportedClass {}

  export class ExportedClassInheritLocalClass extends LocalClass {}

  function localFunction() {}
  export function exportedFunction() {}

  export { LocalClass as AClassWithExportName };

  class LocalCard extends CardDef {
    static displayName = 'local card';
  }

  export class ExportedCard extends CardDef {
    static displayName = 'exported card';
    @field someString = contains(StringField);
  }

  export class ExportedCardInheritLocalCard extends LocalCard {
    static displayName = 'exported card extends local card';
  }

  class LocalField extends FieldDef {
    static displayName = 'local field';
  }
  export class ExportedField extends FieldDef {
    static displayName = 'exported field';
    @field someString = contains(StringField);
  }

  export class ExportedFieldInheritLocalField extends LocalField {
    static displayName = 'exported field extends local field';
  }

  export default class DefaultClass {}
`;

const friendCardSource = `
  import { contains, linksTo, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { bxl, jq } from "@cardstack/bxl";

  export class Friend extends CardDef {
    static displayName = 'Friend';
    @field name = contains(StringField);
    @field friend = linksTo(() => Friend);
    @field cardTitle = contains(StringField, {
      computeVia: bxl(jq\`.name\`),
    });
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <div data-test-person>
          <p>First name: <@fields.firstName /></p>
          <p>Last name: <@fields.lastName /></p>
          <p>Title: <@fields.cardTitle /></p>
        </div>
        <style scoped>
          div {
            color: green;
            content: '';
          }
        </style>
      </template>
    };
  }
`;

// Records, in order, every scroll position the app stores and every scroll and
// scrollend on the file-tree panel, so a failing scroll-position assertion
// shows which step stored the position it restored.
function traceFileTreeScrolling(owner: Owner): string[] {
  let trace: string[] = [];
  let shorten = (key: string) => key.replace(testRealmURL, '');
  let scrollPositionService = owner.lookup(
    'service:scroll-position-service',
  ) as ScrollPositionService;
  let setScrollPosition = scrollPositionService.setScrollPosition;
  scrollPositionService.setScrollPosition = function (
    this: ScrollPositionService,
    container: string,
    key: string,
    position: number,
  ) {
    trace.push(`set ${container} ${shorten(key)} ${position}`);
    return setScrollPosition.call(this, container, key, position);
  };
  let onScroll = (event: Event) => {
    let target = event.target;
    if (
      target instanceof HTMLElement &&
      target.matches('[data-test-togglable-left-panel]')
    ) {
      let entry = `${event.type} ${target.scrollTop}`;
      if (trace[trace.length - 1] !== entry) {
        trace.push(entry);
      }
    }
  };
  document.addEventListener('scroll', onScroll, true);
  document.addEventListener('scrollend', onScroll, true);
  registerDestructor(owner, () => {
    document.removeEventListener('scroll', onScroll, true);
    document.removeEventListener('scrollend', onScroll, true);
  });
  return trace;
}

// Describes the file tree's scroll state, appended to scroll-position
// assertion messages so a failure shows what was stored and what was rendered.
function fileTreeScrollDiagnostics(trace?: string[]) {
  let panel = document.querySelector('[data-test-togglable-left-panel]');
  let selected = document.querySelector('[data-test-file-selected]');
  return JSON.stringify({
    storedScrollPositions: window.localStorage.getItem(ScrollPositions),
    panelScrollTop: panel?.scrollTop,
    panelScrollHeight: panel?.scrollHeight,
    panelClientHeight: panel?.clientHeight,
    selectedFile: selected?.getAttribute('data-test-file'),
    selectedFileOffsetTop: (selected as HTMLElement | null)?.offsetTop,
    testingContainerScrollTop: document.getElementById(
      'ember-testing-container',
    )?.scrollTop,
    trace: trace?.join(' | '),
  });
}

const realmInfo = {
  name: 'Test Workspace B',
  backgroundURL:
    '/test-fixtures/realm-images/pawel-czerwinski-Ly-ZLa-A5jti-Y-unsplash.jpg',
  iconURL: '/test-fixtures/realm-images/boxel-logo.png',
  showAsCatalog: null,
  visibility: 'public' as const,
  publishable: null,
};

module('Acceptance | code submode | file-tree tests', function (hooks) {
  let adapter: TestRealmAdapter;

  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
  });

  let { setRealmPermissions, createAndJoinRoom } = mockMatrixUtils;

  hooks.beforeEach(async function () {
    setRealmPermissions({ [testRealmURL]: ['read', 'write'] });

    createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    setupUserSubscription();
    setupAuthEndpoints();

    const numStubFiles = 100;
    let stubFiles: Record<string, string> = {};
    for (let i = 0; i < numStubFiles; i++) {
      stubFiles[`z${String(i).padStart(2, '0')}.json`] = '{}';
    }

    // this seeds the loader used during index which obtains url mappings
    // from the global loader
    ({ adapter } = await withCachedRealmSetup(async () => {
      return setupAcceptanceTestRealm({
        mockMatrixUtils,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'index.gts': indexCardSource,
          'pet-person.gts': personCardSource,
          'person.gts': personCardSource,
          'friend.gts': friendCardSource,
          'employee.gts': employeeCardSource,
          'in-this-file.gts': inThisFileSource,
          'person-entry.json': {
            data: {
              type: 'card',
              attributes: {
                cardTitle: 'Person',
                cardDescription: 'Spec',
                specType: 'card',
                ref: {
                  module: `./person`,
                  name: 'Person',
                },
              },
              meta: {
                adoptsFrom: {
                  module: `${baseRealmRRI}spec`,
                  name: 'Spec',
                },
              },
            },
          },
          'index.json': {
            data: {
              type: 'card',
              attributes: {},
              meta: {
                adoptsFrom: {
                  module: './index',
                  name: 'Index',
                },
              },
            },
          },
          'not-json.json': 'I am not JSON.',
          'Person/1.json': {
            data: {
              type: 'card',
              attributes: {
                firstName: 'Hassan',
                lastName: 'Abdel-Rahman',
              },
              meta: {
                adoptsFrom: {
                  module: '../person',
                  name: 'Person',
                },
              },
            },
          },
          ...stubFiles,
          'zzz/zzz/file.json': '{}',
          'realm.json': realmConfigCardJSON(realmInfo),
        },
      });
    }));
  });

  test('can navigate file tree, file view mode is persisted in query parameter', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}person.gts`,
    });

    await waitFor('[data-test-realm-name]');
    assert.dom(`[data-test-realm-icon-url="${realmInfo.iconURL}"]`).exists();
    assert.dom('[data-test-realm-name]').hasText(`In ${realmInfo.name}`);

    await waitFor('[data-test-file]');
    assert
      .dom('[data-test-directory="Person/"]')
      .exists('Person/ directory entry is rendered')
      .hasAttribute('title', 'Person/');
    assert.dom('[data-test-directory="Person/"] .icon').hasClass('closed');

    assert
      .dom('[data-test-file="person.gts"]')
      .exists('person.gts file entry is rendered')
      .hasAttribute('title', 'person.gts');

    await click('[data-test-directory="Person/"]');
    assert.dom('[data-test-directory="Person/"] .icon').hasClass('open');

    await waitFor('[data-test-file="Person/1.json"]');
    assert
      .dom('[data-test-file="Person/1.json"]')
      .exists('Person/1.json file entry is rendered');
    await click('[data-test-directory="Person/"]');
    assert
      .dom('[data-test-file="Person/1.json"]')
      .doesNotExist('Person/1.json file entry is not rendered');
  });

  test('file and directory names at the same level start at the same x', async function (assert) {
    await visitOperatorMode({
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}person.gts`,
    });
    await waitFor('[data-test-file="person.gts"]');

    let nameLeft = (selector: string) => {
      let textNode = [...find(selector)!.childNodes].find(
        (n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim(),
      )!;
      let range = document.createRange();
      range.selectNodeContents(textNode);
      return range.getBoundingClientRect().left;
    };

    assert.ok(
      Math.abs(
        nameLeft('[data-test-directory="Person/"]') -
          nameLeft('[data-test-file="person.gts"]'),
      ) < 0.5,
      'the directory name lines up with the file name',
    );
    let directoryRow = find('[data-test-directory="Person/"]')!;
    assert.ok(
      directoryRow.firstElementChild!.getBoundingClientRect().left >
        directoryRow.getBoundingClientRect().left,
      'the chevron is inset from the row edge',
    );
  });

  test('can open files', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
    });

    await waitFor('[data-test-realm-name]');
    assert.dom(`[data-test-realm-icon-url="${realmInfo.iconURL}"]`).exists();
    assert.dom('[data-test-realm-name]').hasText(`In ${realmInfo.name}`);
    assert.dom('[data-test-realm-read-only]').doesNotExist();

    await waitFor('[data-test-file="pet-person.gts"]');

    await click('[data-test-file="pet-person.gts"]');

    await waitFor('[data-test-file="pet-person.gts"]');
    assert.dom('[data-test-file="pet-person.gts"]').hasClass('selected');
    assert.dom('[data-test-file="person.gts"]').doesNotHaveClass('selected');

    await click('[data-test-file="Person/1.json"]');

    assert.dom('[data-test-person]').exists();
  });

  module('when the user lacks write permissions', function (hooks) {
    hooks.beforeEach(function () {
      setRealmPermissions({ [testRealmURL]: ['read'] });
    });

    test('it is reflected in the realm header', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/1`,
              format: 'isolated',
            },
          ],
        ],
        submode: 'code',
        fileView: 'browser',
        codePath: `${testRealmURL}Person/1.json`,
      });

      await waitFor('[data-test-realm-name]');
      assert.dom('[data-test-realm-read-only]').exists();
    });

    test('file tree does not show context menu in read-only realm', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/1`,
              format: 'isolated',
            },
          ],
        ],
        submode: 'code',
        fileView: 'browser',
        codePath: `${testRealmURL}friend.gts`,
      });

      await waitFor('[data-test-file="friend.gts"]');
      assert
        .dom('[data-test-file-row="friend.gts"] .file-menu-trigger')
        .doesNotExist('no context menu trigger shown in read-only realm');
    });
  });

  test('can switch realms', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
    });

    await waitFor('[data-test-realm-name="Test Workspace B"]');
    assert.dom('[data-test-realm-name]').hasText('In Test Workspace B');

    await waitFor('[data-test-realm-dropdown-trigger]');
    await click('[data-test-realm-dropdown-trigger]');

    assert.dom('[data-test-boxel-menu-item-text="Base Workspace"]').exists();
    await click('[data-test-boxel-menu-item-text="Base Workspace"]');

    await waitFor('[data-test-realm-name="Base Workspace"]');
    assert.dom('[data-test-realm-name]').hasText('In Base Workspace READ ONLY');
    assert.dom('[data-test-realm-read-only]').exists();
  });

  test('can filter the realm dropdown by name', async function (assert) {
    await visitOperatorMode({
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
    });

    await waitFor('[data-test-realm-name="Test Workspace B"]');
    await click('[data-test-realm-dropdown-trigger]');

    assert.dom('[data-test-realm-dropdown-search]').isFocused();
    assert.dom('[data-test-boxel-menu-item-text="Base Workspace"]').exists();
    assert.dom('[data-test-boxel-menu-item-text="Test Workspace B"]').exists();

    await fillIn('[data-test-realm-dropdown-search]', 'base');
    assert.dom('[data-test-boxel-menu-item-text="Base Workspace"]').exists();
    assert
      .dom('[data-test-boxel-menu-item-text="Test Workspace B"]')
      .doesNotExist();

    await fillIn('[data-test-realm-dropdown-search]', 'no such workspace');
    assert.dom('[data-test-boxel-menu-item]').doesNotExist();
    assert.dom('[data-test-realm-dropdown-no-results]').exists();

    await fillIn('[data-test-realm-dropdown-search]', 'BASE');
    await triggerKeyEvent(
      '[data-test-realm-dropdown-search]',
      'keydown',
      'Enter',
    );

    await waitFor('[data-test-realm-name="Base Workspace"]');
    assert.dom('[data-test-realm-dropdown-menu]').doesNotExist();

    await click('[data-test-realm-dropdown-trigger]');
    assert
      .dom('[data-test-realm-dropdown-search]')
      .hasValue('', 'the search is cleared when the dropdown reopens');
    assert.dom('[data-test-boxel-menu-item-text="Test Workspace B"]').exists();
  });

  test('switch realm with recent file exists should open the recent file', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
    });

    await waitFor('[data-test-realm-name]');
    assert.dom('[data-test-realm-name]').hasText('In Test Workspace B');

    // go to a file with different realm
    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testModuleRealm}mango.png`,
    );
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );

    await waitFor('[data-test-realm-dropdown-trigger]');
    await click('[data-test-realm-dropdown-trigger]');

    assert.dom('[data-test-boxel-menu-item-text="Test Workspace B"]').exists();
    await click('[data-test-boxel-menu-item-text="Test Workspace B"]');

    await waitFor('[data-test-realm-name="Test Workspace B"]');
    assert.dom('[data-test-realm-name]').hasText('In Test Workspace B');
    assert.dom('[data-test-realm-read-only]').doesNotExist();

    await waitFor('[data-test-file="Person/1.json"]');
    assert.dom('[data-test-file="Person/1.json"]').hasClass('selected');
  });

  test('navigating to a file in a different realm causes it to become active in the file tree', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
      openDirs: { [testRealmURL]: ['Person/'] },
    });

    await waitFor('[data-test-realm-name]');
    assert.dom(`[data-test-realm-icon-url="${realmInfo.iconURL}"]`).exists();
    assert.dom('[data-test-realm-name]').hasText(`In ${realmInfo.name}`);

    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testModuleRealm}mango.png`,
    );
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );
    await waitFor('[data-test-realm-name="Test Workspace A"]');
    assert
      .dom(
        '[data-test-realm-icon-url="https://boxel-images.boxel.ai/icons/cardstack.png"]',
      )
      .exists();
    assert
      .dom('[data-test-realm-name]')
      .hasText('In Test Workspace A READ ONLY');

    await waitFor('[data-test-file="mango.png"]');
    assert.dom('[data-test-file="mango.png"]').hasClass('selected');
  });

  test('open directories are persisted', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
      openDirs: { [testRealmURL]: ['Person/'] },
    });

    await waitFor('[data-test-realm-name]');
    assert.dom(`[data-test-realm-icon-url="${realmInfo.iconURL}"]`).exists();
    assert.dom('[data-test-realm-name]').hasText(`In ${realmInfo.name}`);

    await waitFor('[data-test-file]');

    assert.dom('[data-test-directory="Person/"] .icon').hasClass('open');
  });

  test('open file is within view when the file browser renders', async function (assert) {
    let openFilename = 'z19.json';

    await visitOperatorMode({
      stacks: [
        [
          {
            id: 'http://test-realm/test/index',
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `http://test-realm/test/${openFilename}`,
      fileView: 'browser',
      openDirs: { [testRealmURL]: ['Person/'] },
    });

    await waitFor('[data-test-realm-name]');
    assert.dom(`[data-test-realm-icon-url="${realmInfo.iconURL}"]`).exists();
    assert.dom('[data-test-realm-name]').hasText(`In ${realmInfo.name}`);

    await waitFor('[data-test-file]');
    await waitFor('[data-test-file-tree-mask]', { count: 0 });
    let fileElement = find(`[data-test-file="${openFilename}"]`)!;
    assert.ok(
      await elementIsVisible(fileElement),
      'expected open file to be scrolled into view',
    );
  });

  test('open file is within view even when its parent directory is not stored as open', async function (assert) {
    let openFilename = 'zzz/zzz/file.json';

    await visitOperatorMode({
      stacks: [
        [
          {
            id: 'http://test-realm/test/index',
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `http://test-realm/test/index`,
      openDirs: { [testRealmURL]: ['Person/'] },
    });

    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testRealmURL}${openFilename}`,
    );
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );

    await click('[data-test-file-browser-toggle]');
    await waitFor('[data-test-realm-name]');
    assert.dom(`[data-test-realm-icon-url="${realmInfo.iconURL}"]`).exists();
    assert.dom('[data-test-realm-name]').hasText(`In ${realmInfo.name}`);

    await waitFor(`[data-test-file="${openFilename}"]`);
    await waitFor('[data-test-file-tree-mask]', { count: 0 });
    let fileElement = find(`[data-test-file="${openFilename}"]`)!;

    if (!fileElement) {
      assert.ok(fileElement, 'file element should exist');
    } else {
      let isVisible = false;
      for (let i = 0; i < 20 && !isVisible; i++) {
        isVisible = (await elementIsVisible(fileElement)) as boolean;
        if (!isVisible) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      assert.ok(isVisible, 'expected open file to be scrolled into view');
    }

    await click('[data-test-directory="zzz/"]');
    assert.dom(`[data-test-file="${openFilename}"]`).doesNotExist();
  });

  test('opening another file preserves the scroll position', async function (assert) {
    let openFilename = 'person.gts';
    let filenameToOpen = 'z19.json';

    await visitOperatorMode({
      stacks: [
        [
          {
            id: 'http://test-realm/test/index',
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `http://test-realm/test/${openFilename}`,
      fileView: 'browser',
      openDirs: { [testRealmURL]: ['Person/'] },
    });

    await waitFor('[data-test-realm-name]');
    assert.dom(`[data-test-realm-icon-url="${realmInfo.iconURL}"]`).exists();
    assert.dom('[data-test-realm-name]').hasText(`In ${realmInfo.name}`);

    await waitFor('[data-test-file]');
    await waitFor('[data-test-file-tree-mask]', { count: 0 });
    let openFileSelector = `[data-test-file="${openFilename}"]`;
    let openFileElement = find(openFileSelector)!;
    assert.ok(
      await elementIsVisible(openFileElement),
      'expected near-top file to be visible',
    );

    let fileToOpenSelector = `[data-test-file="${filenameToOpen}"]`;
    let fileToOpenElement = find(fileToOpenSelector)!;
    assert.notOk(
      await elementIsVisible(fileToOpenElement),
      'expected near-bottom file to not be visible',
    );

    fileToOpenElement.scrollIntoView({ block: 'center' });

    assert.notOk(
      await elementIsVisible(openFileElement),
      'expected near-top file to not be visible after scrolling to near bottom',
    );
    assert.ok(
      await elementIsVisible(fileToOpenElement),
      'expected near-bottom file to be visible after scrolling to near bottom',
    );

    await click(fileToOpenElement);
    await waitFor(openFileSelector);
    await waitFor('[data-test-file-tree-mask]', { count: 0 });

    openFileElement = find(openFileSelector)!;
    fileToOpenElement = find(fileToOpenSelector)!;

    assert.notOk(
      await elementIsVisible(openFileElement),
      'expected near-top file to not be visible after opening near-bottom file',
    );
    assert.ok(
      await elementIsVisible(fileToOpenElement),
      'expected near-bottom file to be visible after opening it',
    );
  });

  test('scroll position is restored when returning to file view but only for one file per realm', async function (assert) {
    let scrollTrace = traceFileTreeScrolling(this.owner);
    window.localStorage.setItem(
      'code-mode-panel-widths',
      JSON.stringify({ leftPanel: 200 }),
    ); // make it wide enough for the directory contents to show without wrapping which causes makes height of the folder list to be unpredictable
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
      openDirs: { [testRealmURL]: ['Person/'] },
    });

    let endDirectorySelector = `[data-test-directory="zzz/"]`;

    await waitFor(endDirectorySelector);
    await waitFor('[data-test-file-tree-mask]', { count: 0 });
    let endDirectoryElement = find(endDirectorySelector);

    if (!endDirectoryElement) {
      assert.ok(endDirectoryElement, 'end directory should exist');
    } else {
      assert.notOk(
        await elementIsVisible(endDirectoryElement),
        'expected end directory not to be within view',
      );

      endDirectoryElement.scrollIntoView({ block: 'center' });

      assert.ok(
        await elementIsVisible(endDirectoryElement),
        'expected end directory to now be within view',
      );
    }

    await click('[data-test-inspector-toggle]');
    assert.dom(endDirectorySelector).doesNotExist();

    await click('[data-test-file-browser-toggle]');
    await waitFor(endDirectorySelector);
    await waitFor('[data-test-file-tree-mask]', { count: 0 });

    endDirectoryElement = find(endDirectorySelector);

    // in this test we are trying to assert the scroll position of a nested
    // element, however the scroll position of the testing window itself can
    // interfere with this test. In order to properly test we need to scroll the
    // testing window itself such that the file tree is visible.
    let testingContainer = document.getElementById('ember-testing-container')!;
    let fileTreeHeight = document
      .querySelector('.inner-container.file-browser')!
      .getBoundingClientRect().height;
    try {
      testingContainer.scrollTop = fileTreeHeight;
      if (!endDirectoryElement) {
        assert.ok(endDirectoryElement, 'end directory should exist');
      } else {
        assert.ok(
          await elementIsVisible(endDirectoryElement),
          'expected end directory to be within view after returning to the file tree',
        );
      }
    } finally {
      testingContainer.scrollTop = 0;
    }

    // Change to another file and back, persisted scroll position should be forgotten

    await click('[data-test-file="pet-person.gts"]');
    await click('[data-test-file="Person/1.json"]');

    await click('[data-test-inspector-toggle]');
    assert.dom(endDirectorySelector).doesNotExist();

    await click('[data-test-file-browser-toggle]');
    await waitFor(endDirectorySelector);
    await waitFor('[data-test-file-tree-mask]', { count: 0 });
    // waitFor polls without settling, so settle for the scroll-position
    // debounce before checking.
    await settled();

    endDirectoryElement = find(endDirectorySelector);

    if (!endDirectoryElement) {
      assert.ok(endDirectoryElement, 'end directory should exist');
    } else {
      let diagnostics = fileTreeScrollDiagnostics(scrollTrace);
      assert.notOk(
        await elementIsVisible(endDirectoryElement),
        `expected previously-stored scroll position to have been forgotten after choosing another file; ${diagnostics}`,
      );

      endDirectoryElement.scrollIntoView({ block: 'center' });

      assert.ok(
        await elementIsVisible(endDirectoryElement),
        'expected end directory to again be within view',
      );
    }

    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testModuleRealm}mango.png`,
    );
    scrollTrace.push('mark visit other realm');
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );

    await waitFor('[data-test-realm-name="Test Workspace A"]', {
      timeout: 2000,
    });
    // The realm name changes before the tree does. Wait for the other realm's
    // tree to render so the scroll position under test is the one that realm
    // left behind, not the end-directory position this realm's tree still had.
    await waitFor('[data-test-file="mango.png"]');
    scrollTrace.push('mark other realm rendered');

    await fillIn(
      '[data-test-card-url-bar-input]',
      `http://test-realm/test/Person/1.json`,
    );
    scrollTrace.push('mark return to Person/1.json');
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );
    await waitFor('[data-test-realm-name="Test Workspace B"]');
    await waitFor('[data-test-file-tree-mask]', { count: 0 });
    // Nested directory listings load after the root one.
    await waitFor('[data-test-file="Person/1.json"]');
    // waitFor polls without settling, so settle for the scroll-position
    // debounce before checking.
    await settled();

    endDirectoryElement = find(endDirectorySelector);

    if (!endDirectoryElement) {
      assert.ok(endDirectoryElement, 'end directory should exist');
    } else {
      let diagnostics = fileTreeScrollDiagnostics(scrollTrace);
      assert.notOk(
        await elementIsVisible(endDirectoryElement),
        `expected previously-stored scroll position to have been forgotten after visiting another realm; ${diagnostics}`,
      );
    }
  });

  test('collapsing and reopening a directory restores nested open directories', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
    });

    await waitFor('[data-test-file-tree-mask]', { count: 0 });

    let rootDirectorySelector = '[data-test-directory="zzz/"]';
    let nestedDirectorySelector = '[data-test-directory="zzz/zzz/"]';
    let nestedFileSelector = '[data-test-file="zzz/zzz/file.json"]';

    await waitFor(rootDirectorySelector);
    await click(rootDirectorySelector);
    assert.dom(`${rootDirectorySelector} .icon`).hasClass('open');

    await waitFor(nestedDirectorySelector);
    await click(nestedDirectorySelector);
    assert.dom(`${nestedDirectorySelector} .icon`).hasClass('open');
    await waitFor(nestedFileSelector);

    await click(rootDirectorySelector);
    assert.dom(`${rootDirectorySelector} .icon`).hasClass('closed');
    await waitUntil(() => !document.querySelector(nestedFileSelector));
    assert
      .dom(nestedFileSelector)
      .doesNotExist('nested file disappears when root directory collapses');

    await click(rootDirectorySelector);
    assert.dom(`${rootDirectorySelector} .icon`).hasClass('open');

    await waitFor(nestedDirectorySelector);
    assert
      .dom(`${nestedDirectorySelector} .icon`)
      .hasClass('open', 'nested directory stays open after reopening root');
    await waitFor(nestedFileSelector);
    assert
      .dom(nestedFileSelector)
      .exists('nested file is visible again without toggling nested directory');
  });

  test('scroll position does not change when switching to another file within view', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',

      // this was picked because it's way out in the middle of a long list of
      // files. So it will get scrolled to the middle of the visible window,
      // such that it's following entry (z80) is always on-screen.
      //
      // If instead we picked a file whose neighbor may hang off the bottom of
      // the screen, choosing that neighbor would intentionally cause scroll and
      // fail our test.
      codePath: `${testRealmURL}z79.json`,
    });

    await waitFor('[data-test-file="z80.json"]');

    let scrollablePanel = find('[data-test-togglable-left-panel]');
    let currentScrollTop = scrollablePanel?.scrollTop;

    await click('[data-test-file="z80.json"]');

    let newScrollTop = scrollablePanel?.scrollTop;

    assert.strictEqual(
      currentScrollTop,
      newScrollTop,
      'expected scroll position not to have changed when choosing a neighbouring file',
    );
  });

  async function reloadCollapsedFileTreeAndDoubleClickHandle(assert: Assert) {
    window.localStorage.setItem(
      CodeModePanelWidths,
      JSON.stringify({
        leftPanel: 0,
        codeEditorPanel: 50,
        rightPanel: 50,
        emptyCodeModePanel: 100,
      }),
    );

    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}Person/1`, format: 'isolated' }]],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
    });
    await waitFor('[data-test-togglable-left-panel]');

    let handle = find('[data-test-file-tree-resize-handle]') as HTMLElement;
    let leftPanel = handle.previousElementSibling as HTMLElement;
    let group = leftPanel.parentElement as HTMLElement;
    assert.strictEqual(leftPanel.offsetWidth, 0, 'file tree loads collapsed');

    await triggerEvent(handle, 'dblclick');
    return leftPanel.offsetWidth / group.offsetWidth;
  }

  test('after a reload with the file tree collapsed, double-clicking its handle opens it at its default width', async function (assert) {
    let share = await reloadCollapsedFileTreeAndDoubleClickHandle(assert);
    // Without the minimum, the tree reopens at half the group.
    assert.ok(share > 0, `file tree reopens (${share})`);
    assert.ok(share < 0.4, `file tree reopens below half the group (${share})`);
  });

  test('after a reload with the file tree collapsed in a narrow window, double-clicking its handle still opens it', async function (assert) {
    // A rem a tenth of the window wide makes 14rem wider than the window.
    let root = document.documentElement;
    let originalFontSize = root.style.fontSize;
    root.style.fontSize = `${root.clientWidth / 10}px`;
    try {
      let share = await reloadCollapsedFileTreeAndDoubleClickHandle(assert);
      assert.ok(share > 0.4, `file tree reopens (${share})`);
    } finally {
      root.style.fontSize = originalFontSize;
    }
  });

  test('persisted scroll position is restored on refresh', async function (assert) {
    window.localStorage.setItem(
      ScrollPositions,
      JSON.stringify({
        'file-tree': ['http://test-realm/test/Person/1.json', 300],
      }),
    );

    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
      openDirs: { [testRealmURL]: ['Person/'] },
    });

    await waitFor('[data-test-togglable-left-panel]');
    await settled();

    let scrollablePanel = find('[data-test-togglable-left-panel]');

    assert.strictEqual(scrollablePanel?.scrollTop, 300);
  });

  test('can open files in base realm', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${baseRealm.url}cards-grid.gts`,
    });

    await waitFor('[data-test-file="cards-grid.gts"]');

    await click('[data-test-file="cards-grid.gts"]');
    await waitFor('[data-test-file="cards-grid.gts"].selected');
    assert.dom('[data-test-file="cards-grid.gts"]').hasClass('selected');
  });

  test('can scroll to bottom of the file tree', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${baseRealm.url}cards-grid.gts`,
    });

    await waitFor('[data-test-togglable-left-panel]');
    await settled();
    let scrollablePanel = find('[data-test-togglable-left-panel]');
    let expectedScrollTop;
    if (scrollablePanel) {
      scrollablePanel.scrollTop = scrollablePanel.scrollHeight;
      expectedScrollTop = scrollablePanel.scrollTop;
      // We have to trigger `scrollend` event to make sure
      // event listeners not updating the scroll position
      await triggerEvent('[data-test-togglable-left-panel]', 'scrollend');
    }

    assert.strictEqual(scrollablePanel?.scrollTop, expectedScrollTop);
  });

  test('new directory appears in the file tree when a new file is created within it via dialog', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
    });

    await waitFor('[data-test-file-tree-mask]', { count: 0 });

    let newDirName = 'new-dir';
    let newFileName = 'new-file';

    await click('[data-test-new-file-button]');
    await click('[data-test-boxel-menu-item-text="Card Definition"]');
    await fillIn('[data-test-display-name-field]', 'New File');
    await fillIn('[data-test-file-name-field]', `${newDirName}/${newFileName}`);
    await click('[data-test-create-definition]');

    assert.dom(`[data-test-directory="${newDirName}/"]`).exists();
    assert.dom(`[data-test-directory="${newDirName}/"] .icon`).hasClass('open');
    assert.dom(`[data-test-file="${newDirName}/${newFileName}.gts"]`).exists();
  });

  test('new directory appears in the file tree when a new file is created within it via command', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}Person/1.json`,
    });

    await waitFor('[data-test-file-tree-mask]', { count: 0 });

    let newDirName = 'new-dir';
    let newFileName = 'new-file.gts';

    let toolService = getService('tool-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    await writeTextFileCommand.execute({
      path: `${newDirName}/${newFileName}`,
      content:
        'import { CardDef, Component } from "@cardstack/base/card-api";\n\nexport class NewFile extends CardDef {\n  static isolated = class Isolated extends Component<typeof this> {\n    <template>\n      <div data-test-new-file>New File Content</div>\n    </template>\n  };\n}',
      realm: testRealmURL,
    });
    await settled();
    assert.dom(`[data-test-directory="${newDirName}/"]`).exists();
    assert
      .dom(`[data-test-directory="${newDirName}/"] .icon`)
      .hasClass('closed');
    await click(`[data-test-directory="${newDirName}/"]`);
    assert.dom(`[data-test-directory="${newDirName}/"] .icon`).hasClass('open');
    assert.dom(`[data-test-file="${newDirName}/${newFileName}"]`).exists();
    assert
      .dom(`[data-test-file="${newDirName}/${newFileName}"]`)
      .hasText(newFileName, 'New file is created with the correct name');
  });

  test('can delete a file from file tree context menu', async function (assert) {
    let recentFilesService = getService('recent-files-service');

    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}friend.gts`,
    });

    await waitFor('[data-test-file="friend.gts"]');
    assert.dom('[data-test-file="friend.gts"]').exists('friend.gts is in tree');
    assert.dom('[data-test-delete-modal-container]').doesNotExist();

    // Open the "..." context menu for friend.gts
    // triggerEvent bypasses visibility check (button is hidden until hover)
    await triggerEvent(
      '[data-test-file-row="friend.gts"] .file-menu-trigger',
      'click',
    );

    await waitFor('[data-test-boxel-menu-item-text="Delete"]');
    assert
      .dom('[data-test-boxel-menu-item-text="Delete"]')
      .exists('Delete menu item is present');

    await click('[data-test-boxel-menu-item-text="Delete"]');

    await waitFor(`[data-test-delete-modal="${testRealmURL}friend.gts"]`);
    assert
      .dom(`[data-test-delete-modal="${testRealmURL}friend.gts"]`)
      .exists('Delete confirmation modal appears');

    await click('[data-test-confirm-delete-button]');

    await waitUntil(
      () => !document.querySelector('[data-test-file="friend.gts"]'),
    );
    assert
      .dom('[data-test-file="friend.gts"]')
      .doesNotExist('friend.gts is removed from file tree');
    assert
      .dom('[data-test-delete-modal-container]')
      .doesNotExist('Delete modal is dismissed');

    let notFound = await adapter.openFile('friend.gts');
    assert.strictEqual(notFound, undefined, 'friend.gts file is deleted');

    assert.notOk(
      recentFilesService.recentFiles.some(
        (f) => `${f.realmURL}${f.filePath}` === `${testRealmURL}friend.gts`,
      ),
      'deleted file is removed from recent files',
    );
  });

  test('can cancel delete from file tree context menu', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}friend.gts`,
    });

    await waitFor('[data-test-file="friend.gts"]');

    await triggerEvent(
      '[data-test-file-row="friend.gts"] .file-menu-trigger',
      'click',
    );

    await waitFor('[data-test-boxel-menu-item-text="Delete"]');
    await click('[data-test-boxel-menu-item-text="Delete"]');

    await waitFor(`[data-test-delete-modal="${testRealmURL}friend.gts"]`);
    await click('[data-test-confirm-cancel-button]');

    assert
      .dom('[data-test-delete-modal-container]')
      .doesNotExist('Delete modal is dismissed');
    assert
      .dom('[data-test-file="friend.gts"]')
      .exists('friend.gts is still in the file tree after cancel');

    let fileContent = await adapter.openFile('friend.gts');
    assert.notStrictEqual(
      fileContent,
      undefined,
      'friend.gts still exists in the realm',
    );
  });

  test('can delete a file via right-click in file tree', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/1`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      fileView: 'browser',
      codePath: `${testRealmURL}friend.gts`,
    });

    await waitFor('[data-test-file="friend.gts"]');
    assert.dom('[data-test-delete-modal-container]').doesNotExist();

    // Right-click on the file row opens the context menu
    await triggerEvent('[data-test-file-row="friend.gts"]', 'contextmenu');

    await waitFor('[data-test-boxel-menu-item-text="Delete"]');
    assert
      .dom('[data-test-boxel-menu-item-text="Delete"]')
      .exists('Delete menu item appears on right-click');

    await click('[data-test-boxel-menu-item-text="Delete"]');

    await waitFor(`[data-test-delete-modal="${testRealmURL}friend.gts"]`);
    assert
      .dom(`[data-test-delete-modal="${testRealmURL}friend.gts"]`)
      .exists('Delete confirmation modal appears');
  });
});

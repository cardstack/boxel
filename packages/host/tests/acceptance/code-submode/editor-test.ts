import {
  click,
  waitFor,
  waitUntil,
  fillIn,
  find,
  settled,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';

import window from 'ember-window-mock';
import * as MonacoSDK from 'monaco-editor';
import { module, test } from 'qunit';
import stringify from 'safe-stable-stringify';

import {
  type LooseSingleCardDocument,
  Deferred,
  baseRealm,
  MAX_LINT_SOURCE_BYTES,
  REALM_EVENTS_HEADER,
  SupportedMimeType,
  type Realm,
  rri,
  type SingleCardDocument,
} from '@cardstack/runtime-common';

import type MonacoService from '@cardstack/host/services/monaco-service';
import type NetworkService from '@cardstack/host/services/network';

import { RecentFiles } from '@cardstack/host/utils/local-storage-keys';

import {
  setupLocalIndexing,
  setupOnSave,
  setupRealmCacheTeardown,
  testRealmURL,
  testRRI,
  getMonacoContent,
  setMonacoContent,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  setupAuthEndpoints,
  setupUserSubscription,
  withSlowSave,
  withCachedRealmSetup,
  type TestContextWithSave,
  realmConfigCardJSON,
} from '../../helpers';

import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupApplicationTest } from '../../helpers/setup';

import type { TestRealmAdapter } from '../../helpers/adapter';

module('Acceptance | code submode | editor tests', function (hooks) {
  let monacoService: MonacoService;
  let adapter: TestRealmAdapter;
  let realm: Realm;

  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupRealmCacheTeardown(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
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

    monacoService = getService('monaco-service');

    window.localStorage.setItem(
      RecentFiles,
      JSON.stringify([[testRealmURL, 'Pet/mango.json']]),
    );

    ({ adapter, realm } = await withCachedRealmSetup(async () =>
      setupAcceptanceTestRealm({
        mockMatrixUtils,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'pet.gts': `
        import { contains, field, Component, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { bxl, jq } from "@cardstack/bxl";

        export class Pet extends CardDef {
          static displayName = 'Pet';
          @field name = contains(StringField);
          @field cardTitle = contains(StringField, {
            computeVia: bxl(jq\`.name\`),
          });
          static embedded = class Embedded extends Component<typeof this> {
            <template>
              <h3 data-test-pet={{@model.name}}>
                <@fields.name/>
              </h3>
            </template>
          }
        }
      `,
          'snack.gts': `
        import { contains, field, Component, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class Snack extends CardDef {
          static displayName = 'Snack';
          @field name = contains(StringField);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <div data-test-snack={{@model.name}}><@fields.name/></div>
            </template>
          }
        }
      `,
          'treat.gts': `
        import { contains, field, Component, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class Treat extends CardDef {
          static displayName = 'Treat';
          @field name = contains(StringField);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <div data-test-treat={{@model.name}}><@fields.name/></div>
            </template>
          }
        }
      `,
          'shipping-info.gts': `
        import { contains, field, Component, FieldDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { bxl, jq } from "@cardstack/bxl";
        export class ShippingInfo extends FieldDef {
          static displayName = 'Shipping Info';
          @field preferredCarrier = contains(StringField);
          @field remarks = contains(StringField);
          @field cardTitle = contains(StringField, {
            computeVia: bxl(jq\`.preferredCarrier\`),
          });
          static embedded = class Embedded extends Component<typeof this> {
            <template>
              <span data-test-preferredCarrier={{@model.preferredCarrier}}></span>
              <@fields.preferredCarrier/>
            </template>
          }
        }
      `,
          'address.gts': `
        import { contains, field, Component, FieldDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { ShippingInfo } from "./shipping-info";
        import { FieldContainer } from '@cardstack/boxel-ui/components';

        export class Address extends FieldDef {
          static displayName = 'Address';
          @field city = contains(StringField);
          @field country = contains(StringField);
          @field shippingInfo = contains(ShippingInfo);
          static embedded = class Embedded extends Component<typeof this> {
            <template>
              <h3 data-test-city={{@model.city}}>
                <@fields.city/>
              </h3>
              <h3 data-test-country={{@model.country}}>
                <@fields.country/>
              </h3>
              <div data-test-shippingInfo-field><@fields.shippingInfo/></div>
            </template>
          }

          static edit = class Edit extends Component<typeof this> {
            <template>
              <FieldContainer @label='city' @tag='label' data-test-boxel-input-city>
                <@fields.city />
              </FieldContainer>
              <FieldContainer @label='country' @tag='label' data-test-boxel-input-country>
                <@fields.country />
              </FieldContainer>
              <div data-test-shippingInfo-field><@fields.shippingInfo/></div>
            </template>
          };
        }
      `,
          'person.gts': `
        import { contains, linksTo, field, Component, CardDef, linksToMany } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { Pet } from "./pet";
        import { Address } from "./address";
        import { bxl, jq } from "@cardstack/bxl";

        export class Person extends CardDef {
          static displayName = 'Person';
          @field firstName = contains(StringField);
          @field pet = linksTo(Pet);
          @field friends = linksToMany(Pet);
          @field firstLetterOfTheName = contains(StringField, {
            computeVia: bxl(jq\`js_index(.firstName; 0)\`),
          });
          @field cardTitle = contains(StringField, {
            computeVia: bxl(jq\`.firstName\`),
          });
          @field address = contains(Address);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <h2 data-test-person={{@model.firstName}}>
                <@fields.firstName/>
              </h2>
              <p data-test-first-letter-of-the-name={{@model.firstLetterOfTheName}}>
                <@fields.firstLetterOfTheName/>
              </p>
              Pet: <@fields.pet/>
              Friends: <@fields.friends/>
              Address: <@fields.address/>
            </template>
          }
        }
      `,
          'README.txt': `Hello World`,
          'large-module.ts': largeModuleSource(),
          'Pet/mango.json': {
            data: {
              attributes: {
                name: 'Mango',
              },
              meta: {
                adoptsFrom: {
                  module: `${testRealmURL}pet`,
                  name: 'Pet',
                },
              },
            },
          },
          'Pet/vangogh.json': {
            data: {
              attributes: {
                name: 'Van Gogh',
              },
              meta: {
                adoptsFrom: {
                  module: `${testRealmURL}pet`,
                  name: 'Pet',
                },
              },
            },
          },
          'Snack/cookie.json': {
            data: {
              attributes: {
                name: 'Cookie',
              },
              meta: {
                adoptsFrom: {
                  module: `${testRealmURL}snack`,
                  name: 'Snack',
                },
              },
            },
          },
          'Person/fadhlan.json': {
            data: {
              attributes: {
                firstName: 'Fadhlan',
                address: {
                  city: 'Bandung',
                  country: 'Indonesia',
                  shippingInfo: {
                    preferredCarrier: 'DHL',
                    remarks: `Don't let bob deliver the package--he's always bringing it to the wrong address`,
                  },
                },
              },
              relationships: {
                pet: {
                  links: {
                    self: `${testRealmURL}Pet/mango`,
                  },
                },
              },
              meta: {
                adoptsFrom: {
                  module: `${testRealmURL}person`,
                  name: 'Person',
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
                  module: '@cardstack/base/cards-grid',
                  name: 'CardsGrid',
                },
              },
            },
          },
          'realm.json': realmConfigCardJSON({
            name: 'Test Workspace B',
            backgroundURL:
              '/test-fixtures/realm-images/pawel-czerwinski-Ly-ZLa-A5jti-Y-unsplash.jpg',
            iconURL: '/test-fixtures/realm-images/boxel-logo.png',
          }),
          'Person/john-with-bad-pet-link.json': {
            data: {
              attributes: {
                firstName: 'John',
                address: {
                  city: 'Ljubljana',
                  country: 'Slovenia',
                },
              },
              relationships: {
                pet: {
                  links: {
                    self: `http://badlink.com/nonexisting-pet`,
                  },
                },
              },
              meta: {
                adoptsFrom: {
                  module: `${testRealmURL}person`,
                  name: 'Person',
                },
              },
            },
          },
          'theme-starry-night.json': {
            data: {
              meta: {
                adoptsFrom: {
                  name: 'Theme',
                  module: '@cardstack/base/card-api',
                },
              },
              attributes: {
                cardInfo: { name: 'Theme Starry Night' },
                cssVariables:
                  ':root {\n  --background: #f5f7fa;\n  --foreground: #1a2238;\n  --card: #e3eaf2;\n  --card-foreground: #1a2238;\n  --popover: #fffbe6;\n  --popover-foreground: #1a2238;\n  --primary: #3a5ba0;\n  --primary-foreground: #fffbe6;\n  --secondary: #f7c873;\n  --secondary-foreground: #1a2238;\n  --muted: #e5e5df;\n  --muted-foreground: #3a5ba0;\n  --accent: #6ea3c1;\n  --accent-foreground: #fffbe6;\n  --destructive: #2d1e2f;\n  --destructive-foreground: #fffbe6;\n  --border: #b0b8c1;\n  --input: #6ea3c1;\n  --ring: #f7c873;\n  --chart-1: #3a5ba0;\n  --chart-2: #f7c873;\n  --chart-3: #6ea3c1;\n  --chart-4: #b0b8c1;\n  --chart-5: #2d1e2f;\n  --sidebar: #e3eaf2;\n  --sidebar-foreground: #1a2238;\n  --sidebar-primary: #3a5ba0;\n  --sidebar-primary-foreground: #fffbe6;\n  --sidebar-accent: #f7c873;\n  --sidebar-accent-foreground: #1a2238;\n  --sidebar-border: #b0b8c1;\n  --sidebar-ring: #f7c873;\n  --font-sans: Libre Baskerville, serif;\n  --font-serif: ui-serif, Georgia, Cambria, "Times New Roman", Times, serif;\n  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;\n  --radius: 0.5rem;\n  --shadow-2xs: 0 1px 3px 0px hsl(0 0% 0% / 0.05);\n  --shadow-xs: 0 1px 3px 0px hsl(0 0% 0% / 0.05);\n  --shadow-sm: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 1px 2px -1px hsl(0 0% 0% / 0.10);\n  --shadow: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 1px 2px -1px hsl(0 0% 0% / 0.10);\n  --shadow-md: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 2px 4px -1px hsl(0 0% 0% / 0.10);\n  --shadow-lg: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 4px 6px -1px hsl(0 0% 0% / 0.10);\n  --shadow-xl: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 8px 10px -1px hsl(0 0% 0% / 0.10);\n  --shadow-2xl: 0 1px 3px 0px hsl(0 0% 0% / 0.25);\n  --tracking-normal: 0em;\n  --spacing: 0.25rem;\n}\n\n.dark {\n  --background: #181a24;\n  --foreground: #e6eaf3;\n  --card: #23243a;\n  --card-foreground: #e6eaf3;\n  --popover: #23243a;\n  --popover-foreground: #ffe066;\n  --primary: #3a5ba0;\n  --primary-foreground: #ffe066;\n  --secondary: #ffe066;\n  --secondary-foreground: #23243a;\n  --muted: #23243a;\n  --muted-foreground: #7a88a1;\n  --accent: #bccdf0;\n  --accent-foreground: #181a24;\n  --destructive: #a04a6c;\n  --destructive-foreground: #ffe066;\n  --border: #2d2e3e;\n  --input: #3a5ba0;\n  --ring: #ffe066;\n  --chart-1: #3a5ba0;\n  --chart-2: #ffe066;\n  --chart-3: #6ea3c1;\n  --chart-4: #7a88a1;\n  --chart-5: #a04a6c;\n  --sidebar: #23243a;\n  --sidebar-foreground: #e6eaf3;\n  --sidebar-primary: #3a5ba0;\n  --sidebar-primary-foreground: #ffe066;\n  --sidebar-accent: #ffe066;\n  --sidebar-accent-foreground: #23243a;\n  --sidebar-border: #2d2e3e;\n  --sidebar-ring: #ffe066;\n  --font-sans: Libre Baskerville, serif;\n  --font-serif: ui-serif, Georgia, Cambria, "Times New Roman", Times, serif;\n  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;\n  --radius: 0.5rem;\n  --shadow-2xs: 0 1px 3px 0px hsl(0 0% 0% / 0.05);\n  --shadow-xs: 0 1px 3px 0px hsl(0 0% 0% / 0.05);\n  --shadow-sm: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 1px 2px -1px hsl(0 0% 0% / 0.10);\n  --shadow: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 1px 2px -1px hsl(0 0% 0% / 0.10);\n  --shadow-md: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 2px 4px -1px hsl(0 0% 0% / 0.10);\n  --shadow-lg: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 4px 6px -1px hsl(0 0% 0% / 0.10);\n  --shadow-xl: 0 1px 3px 0px hsl(0 0% 0% / 0.10), 0 8px 10px -1px hsl(0 0% 0% / 0.10);\n  --shadow-2xl: 0 1px 3px 0px hsl(0 0% 0% / 0.25);\n}',
              },
            },
          },
        },
      }),
    ));
  });

  test('card instance JSON displayed in monaco editor', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Pet/mango`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `${testRealmURL}Pet/mango.json`,
    });

    assert.false(
      monacoService?.editor?.getOption(MonacoSDK.editor.EditorOption.readOnly),
      'editor should not be read-only',
    );
    assert.deepEqual(JSON.parse(getMonacoContent()), {
      data: {
        attributes: {
          name: 'Mango',
        },
        meta: {
          adoptsFrom: {
            module: `${testRealmURL}pet`,
            name: 'Pet',
          },
        },
      },
    });

    // TODO we often timeout waiting for syntax highlighting, so i'm commenting
    // out this assertion and creating a ticket to research this: CS-6770

    // await waitForSyntaxHighlighting('"Pet"', 'rgb(4, 81, 165)');
    // await percySnapshot(assert);
  });

  test("a module over the lint size limit says Boxel can't lint it", async function (assert) {
    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}large-module.ts`,
    });
    await waitFor('[data-test-editor]');

    assert
      .dom('[data-test-lint-size-warning]')
      .includesText("Boxel can't lint this file.")
      .includesText(
        `over the ${Math.round(MAX_LINT_SOURCE_BYTES / 1024)} KB limit`,
      );

    setMonacoContent(`export const value = 1;\n`);
    await waitUntil(
      () => !document.querySelector('[data-test-lint-size-warning]'),
    );
    assert
      .dom('[data-test-lint-size-warning]')
      .doesNotExist(
        'an edit that brings it under the limit clears the warning',
      );
  });

  test('a write from outside the editor updates the lint size warning', async function (assert) {
    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}large-module.ts`,
    });
    await waitFor('[data-test-lint-size-warning]');

    setMonacoContent(`export const value = 1;\n`);
    await waitUntil(
      () => !document.querySelector('[data-test-lint-size-warning]'),
    );
    await settled();

    // A write that doesn't come from the editor replaces its content without
    // an edit, as an assistant's write does.
    await realm.write('large-module.ts', largeModuleSource());
    await waitFor('[data-test-lint-size-warning]');
    assert
      .dom('[data-test-lint-size-warning]')
      .includesText("Boxel can't lint this file.");
  });

  test('a module under the lint size limit shows no lint size warning', async function (assert) {
    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}pet.gts`,
    });
    await waitFor('[data-test-editor]');
    assert.dom('[data-test-lint-size-warning]').doesNotExist();
  });

  test('text file in writable realm is not read-only', async function (assert) {
    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}README.txt`,
    });

    await waitFor('[data-test-editor]');
    assert.false(
      monacoService?.editor?.getOption(MonacoSDK.editor.EditorOption.readOnly),
      'editor should not be read-only for a .txt file in a writable realm',
    );
  });

  test('updating the cursor position does not steal focus from a text-entry element', async function (assert) {
    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}pet.gts`,
    });
    await waitFor('[data-test-editor]');
    await waitUntil(() => monacoService.editor);

    let textarea = document.createElement('textarea');
    document.body.appendChild(textarea);
    try {
      textarea.focus();
      assert.strictEqual(
        document.activeElement,
        textarea,
        'textarea has focus before the cursor update',
      );

      monacoService.updateCursorPosition(new MonacoSDK.Position(3, 1));

      assert.strictEqual(
        document.activeElement,
        textarea,
        'textarea keeps focus after the cursor update',
      );
      let cursorPosition = monacoService.getCursorPosition();
      assert.strictEqual(
        cursorPosition?.lineNumber,
        3,
        'editor cursor line is updated',
      );
      assert.strictEqual(
        cursorPosition?.column,
        1,
        'editor cursor column is updated',
      );
    } finally {
      textarea.remove();
    }
  });

  test('updating the cursor position focuses the editor when no text-entry element has focus', async function (assert) {
    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}pet.gts`,
    });
    await waitFor('[data-test-editor]');
    await waitUntil(() => monacoService.editor);

    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    assert.notStrictEqual(
      document.activeElement,
      null,
      'something (e.g. the body) is the active element before the cursor update',
    );

    monacoService.updateCursorPosition(new MonacoSDK.Position(3, 1));

    let editorDom = monacoService.editor!.getDomNode();
    assert.true(
      editorDom!.contains(document.activeElement),
      'editor receives focus when no text-entry element had it',
    );
    let cursorPosition = monacoService.getCursorPosition();
    assert.strictEqual(
      cursorPosition?.lineNumber,
      3,
      'editor cursor line is updated',
    );
  });

  test<TestContextWithSave>('allows fixing broken cards', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/john-with-bad-pet-link.json`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `${testRealmURL}Person/john-with-bad-pet-link.json`,
    });

    let editedCard: LooseSingleCardDocument = {
      data: {
        attributes: {
          firstName: 'John',
          address: {
            city: 'Ljubljana',
            country: 'Slovenia',
          },
        },
        relationships: {
          pet: {
            links: {
              self: `${testRealmURL}Pet/mango`,
            },
          },
        },
        meta: {
          adoptsFrom: {
            module: testRRI('person'),
            name: 'Person',
          },
        },
      },
    };

    setMonacoContent(JSON.stringify(editedCard));
    await settled();

    let fileRef = await adapter.openFile('Person/john-with-bad-pet-link.json');
    if (!fileRef) {
      throw new Error('file not found');
    }
    assert.deepEqual(
      fileRef.content as string,
      JSON.stringify(editedCard),
      'Person/john-with-bad-pet-link.json changes were saved',
    );
  });

  test<TestContextWithSave>('card instance change made in monaco editor is auto-saved', async function (assert) {
    assert.expect(4);

    let expected: LooseSingleCardDocument = {
      data: {
        attributes: {
          name: 'MangoXXX',
        },
        meta: {
          adoptsFrom: {
            module: testRRI('pet'),
            name: 'Pet',
          },
        },
      },
    };
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Pet/mango`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `${testRealmURL}Pet/mango.json`,
    });

    assert
      .dom('[data-test-code-mode-card-renderer-body] [data-test-field="name"]')
      .containsText('Mango');

    this.onSave((url, content) => {
      if (typeof content !== 'string') {
        throw new Error('expected string save data');
      }
      assert.strictEqual(url.href, `${testRealmURL}Pet/mango.json`);
      assert.strictEqual(JSON.parse(content).data.attributes?.name, 'MangoXXX');
    });

    setMonacoContent(JSON.stringify(expected));
    await settled();

    assert
      .dom('[data-test-code-mode-card-renderer-body] [data-test-field="name"]')
      .containsText('MangoXXX');
  });

  test('changing a card instance adoptsFrom in the editor re-renders it as the new type after indexing', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Snack/cookie`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `${testRealmURL}Snack/cookie.json`,
    });

    await waitFor('[data-test-code-mode-card-renderer-body] [data-test-snack]');
    assert
      .dom('[data-test-code-mode-card-renderer-body] [data-test-snack]')
      .containsText('Cookie', 'the preview renders as the original Snack type');
    assert
      .dom('[data-test-code-mode-card-renderer-body] [data-test-treat]')
      .doesNotExist();

    // Re-point the card's meta.adoptsFrom at an unrelated type by editing its
    // JSON in the editor. This exercises the full path through the realm
    // server: save -> reindex -> index event -> store reload -> re-render.
    setMonacoContent(
      JSON.stringify({
        data: {
          attributes: {
            name: 'Cookie',
          },
          meta: {
            adoptsFrom: {
              module: testRRI('treat'),
              name: 'Treat',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    await waitFor(
      '[data-test-code-mode-card-renderer-body] [data-test-treat]',
      { timeout: 10_000 },
    );
    assert
      .dom('[data-test-code-mode-card-renderer-body] [data-test-treat]')
      .containsText(
        'Cookie',
        'the preview re-rendered using the new Treat type',
      );
    assert
      .dom('[data-test-code-mode-card-renderer-body] [data-test-snack]')
      .doesNotExist('the stale Snack render is gone');
  });

  test('card instance changes made in monaco editor are synchronized with store', async function (assert) {
    assert.expect(2);
    let expected: LooseSingleCardDocument = {
      data: {
        attributes: {
          name: 'MangoXXX',
        },
        meta: {
          adoptsFrom: {
            module: testRRI('pet'),
            name: 'Pet',
          },
        },
      },
    };
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Pet/mango`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `${testRealmURL}Pet/mango.json`,
    });

    assert
      .dom('[data-test-code-mode-card-renderer-body] [data-test-field="name"]')
      .containsText('Mango');

    // use a slow save so that we can be sure the synchronization we are seeing
    // is not a result of indexing activity
    await withSlowSave(1000, async () => {
      setMonacoContent(JSON.stringify(expected));
      await settled();
      assert
        .dom(
          '[data-test-code-mode-card-renderer-body] [data-test-field="name"]',
        )
        .containsText('MangoXXX');
    });
  });

  test('card instance JSON that links to a missing card is saved as typed', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      submode: 'code',
      codePath: `${testRealmURL}Person/fadhlan.json`,
    });
    let missing = `${testRealmURL}Pet/missing`;
    setMonacoContent(
      JSON.stringify({
        data: {
          attributes: { firstName: 'FadhlanXXX' },
          relationships: { pet: { links: { self: missing } } },
          meta: {
            adoptsFrom: { module: `${testRealmURL}person`, name: 'Person' },
          },
        },
      }),
    );

    await settled();
    assert
      .dom('[data-test-code-mode-card-renderer-body] [data-test-person]')
      .hasAttribute(
        'data-test-person',
        'FadhlanXXX',
        'the card shows the edit',
      );
    let response = await getService('network').virtualNetwork.fetch(
      `${testRealmURL}Person/fadhlan.json`,
      { headers: { Accept: 'application/vnd.card+source' } },
    );
    let saved = await response.json();
    assert.deepEqual(
      saved.data.relationships.pet,
      { links: { self: missing } },
      'the file keeps the link as typed',
    );
  });

  test<TestContextWithSave>('card instance change made in card editor is auto-saved', async function (assert) {
    assert.expect(2);

    let expected: LooseSingleCardDocument = {
      data: {
        id: `${testRealmURL}Pet/mango`,
        type: 'card',
        attributes: {
          name: 'MangoXXX',
          cardTitle: 'MangoXXX',
          cardDescription: null,
          cardThumbnailURL: null,
          cardInfo: {
            name: null,
            summary: null,
            cardThumbnailURL: null,
            notes: null,
          },
        },
        meta: {
          adoptsFrom: {
            module: rri(`../pet`),
            name: 'Pet',
          },
        },
      },
    };
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Pet/mango`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `${testRealmURL}Pet/mango.json`,
    });

    this.onSave((url, json) => {
      if (typeof json === 'string') {
        throw new Error('expected JSON save data');
      }
      assert.strictEqual(url.href, `${testRealmURL}Pet/mango`);
      delete json.data.links;
      delete json.data.meta.realmInfo;
      delete json.data.meta.realmURL;
      delete json.data.meta.lastModified;
      delete json.data.meta.resourceCreatedAt;
      // `generation` is index metadata the realm stamps on the card+json GET;
      // it rides along in the loaded card the same way lastModified/realmInfo
      // do (and, like them, is stripped from the persisted source), so drop it
      // before comparing against the card's source serialization.
      delete json.data.meta.generation;
      // `version` is the hash of the bytes the write stored, stamped on the
      // write response the same way — and likewise kept out of the persisted
      // source, which is what this comparison is against.
      delete json.data.meta.version;
      assert.strictEqual(
        stringify(json),
        stringify(expected),
        'saved card is correct',
      );
    });

    await click('[data-test-format-chooser="edit"]');
    await fillIn('[data-test-field="name"] input', 'MangoXXX');
    await waitFor('[data-test-save-idle]');
  });

  test<TestContextWithSave>('non-card instance change made in monaco editor is auto-saved', async function (assert) {
    assert.expect(2);
    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}README.txt`,
    });

    this.onSave((url, content) => {
      if (typeof content !== 'string') {
        throw new Error('expected string save data');
      }
      assert.strictEqual(url.href, `${testRealmURL}README.txt`);
      assert.strictEqual(content, 'Hello Mars');
    });

    setMonacoContent('Hello Mars');

    await waitFor('[data-test-save-idle]');
  });

  test<TestContextWithSave>('unsaved changes made in monaco editor are saved when switching out of code submode', async function (assert) {
    assert.expect(2);
    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}README.txt`,
    });

    this.onSave((url, content) => {
      if (typeof content !== 'string') {
        throw new Error('expected string save data');
      }
      assert.strictEqual(url.href, `${testRealmURL}README.txt`);
      assert.strictEqual(content, 'Hello Mars');
    });

    setMonacoContent('Hello Mars');
    await click('[data-test-submode-switcher] button');
    await click('[data-test-boxel-menu-item-text="Interact"]');
  });

  test<TestContextWithSave>('unsaved changes made in monaco editor are saved when opening a different file', async function (assert) {
    let environment = getService('environment-service');
    environment.autoSaveDelayMs = 1000; // slowdown the auto save so it doesn't interfere with this test
    assert.expect(2);
    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}README.txt`,
    });
    let deferred = new Deferred<void>();
    this.onSave((url, content) => {
      if (typeof content !== 'string') {
        throw new Error('expected string save data');
      }
      assert.strictEqual(url.href, `${testRealmURL}README.txt`);
      assert.strictEqual(content, 'Hello Mars');
      deferred.fulfill();
    });

    setMonacoContent('Hello Mars');
    await new Promise((r) => setTimeout(r, 100));
    await click(`[data-test-recent-file="${testRealmURL}Pet/mango.json"]`);

    await deferred.promise;
  });

  test<TestContextWithSave>('unsaved changes made in card editor are saved when switching out of code submode', async function (assert) {
    let environment = getService('environment-service');
    environment.autoSaveDelayMs = 1000; // slowdown the auto save so it doesn't interfere with this test
    let numSaves = 0;
    assert.expect(2);

    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Pet/mango`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `${testRealmURL}Pet/mango.json`,
    });

    this.onSave((url, json) => {
      if (typeof json === 'string') {
        throw new Error('expected JSON save data');
      }
      if (numSaves > 0) {
        // this is the auto-save--we can ignore it
      } else {
        assert.strictEqual(url.href, `${testRealmURL}Pet/mango`);
        assert.strictEqual(json.data.attributes?.name, 'MangoXXX');
        numSaves++;
      }
    });

    await click('[data-test-format-chooser="edit"]');
    await fillIn('[data-test-field="name"] input', 'MangoXXX');
    await click('[data-test-submode-switcher] button');
    await click('[data-test-boxel-menu-item-text="Interact"]');
  });

  test<TestContextWithSave>('invalid JSON card instance change made in monaco editor is NOT auto-saved', async function (assert) {
    assert.expect(1);
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Pet/mango`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `${testRealmURL}Pet/mango.json`,
    });

    this.onSave(() => {
      assert.ok(false, `save should never happen`);
    });
    setMonacoContent(`{ this is not actual JSON }`);

    // autosave happens 500ms after inactivity, so we wait 1s to make sure save
    // doesn't occur
    await new Promise((res) => setTimeout(res, 1000));

    assert.strictEqual(getMonacoContent(), `{ this is not actual JSON }`);
  });

  test<TestContextWithSave>('card definition change made in monaco editor is auto-saved', async function (assert) {
    let expected = `
    import { contains, field, Component, CardDef } from "@cardstack/base/card-api";
    import StringField from "@cardstack/base/string";
    import { bxl, jq } from "@cardstack/bxl";

    export class Pet extends CardDef {
      static displayName = 'PetXXX';  // this is the change
      @field name = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: bxl(jq\`.name\`),
      });
      static embedded = class Embedded extends Component<typeof this> {
        <template>
          <h3 data-test-pet={{@model.name}}>
            <@fields.name/>
          </h3>
        </template>
      }
    }
  `;

    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Pet/mango`,
            format: 'isolated',
          },
        ],
      ],
      submode: 'code',
      codePath: `${testRealmURL}pet.gts`,
    });

    setMonacoContent(expected);
    await settled();

    let fileRef = await adapter.openFile('pet.gts');
    if (!fileRef) {
      throw new Error('file not found');
    }
    assert.deepEqual(
      fileRef.content as string,
      expected,
      'pet.gts changes were saved',
    );
  });

  test<TestContextWithSave>('can select and remove linked theme in default card-info editor', async function (assert) {
    assert.expect(9);

    const themeId = `${testRealmURL}theme-starry-night`;
    const onSave = (
      url: URL,
      json: string | SingleCardDocument,
      currentThemeId: string | null,
    ) => {
      if (typeof json === 'string') {
        throw new Error('expected JSON save data');
      }
      let themeRelationship = json.data.relationships?.['cardInfo.theme'];
      if (Array.isArray(themeRelationship)) {
        throw new Error('expected cardInfo.theme relationship to be singular');
      }
      assert.strictEqual(url.href, `${testRealmURL}Pet/mango`);
      assert.strictEqual(themeRelationship?.links?.self, currentThemeId);
    };

    await visitOperatorMode({
      submode: 'code',
      codePath: `${testRealmURL}Pet/mango.json`,
    });

    this.onSave((url: URL, json: string | SingleCardDocument) =>
      onSave(url, json, '../theme-starry-night'),
    );

    await click('[data-test-edit-button]');
    await click('[data-test-toggle-thumbnail-editor]');
    await click('[data-test-add-new="theme"]');

    assert.dom('[data-test-card-chooser-modal]').exists();
    await click(`[data-test-item-button="${themeId}"]`);
    await click('[data-test-card-chooser-go-button]');

    assert
      .dom(`[data-test-field="cardInfo-theme"] [data-test-card="${themeId}"]`)
      .exists({ count: 1 });
    await click(
      '[data-test-field="cardInfo-theme"] [data-test-boxel-field-label]',
    );

    this.unregisterOnSave();
    this.onSave((url: URL, json: string | SingleCardDocument) =>
      onSave(url, json, null),
    );

    await click(`[data-test-field="cardInfo-theme"] [data-test-remove-card]`);

    assert.dom('[data-test-card-chooser-modal]').doesNotExist();
    assert
      .dom(`[data-test-field="cardInfo-theme"] [data-test-card="${themeId}"]`)
      .doesNotExist();
    assert.dom('[data-test-add-new="theme"]').exists();
  });

  module('when the file changed after the tab loaded it', function (hooks) {
    const FILE = `${testRealmURL}README.txt`;
    const OTHER_FILE = `${testRealmURL}large-module.ts`;

    let network: NetworkService;
    let originalFetch: NetworkService['authedFetch'];

    hooks.beforeEach(async function () {
      network = getService('network');
      originalFetch = network.authedFetch;
      await visitOperatorMode({ submode: 'code', codePath: FILE });
      await waitFor('[data-test-editor]');
      await settled();
    });

    function interceptFetch(fetch: NetworkService['authedFetch']) {
      Object.defineProperty(network, 'authedFetch', {
        configurable: true,
        value: fetch,
      });
    }

    function restoreFetch() {
      delete (network as { authedFetch?: unknown }).authedFetch;
    }

    // A write no open tab hears about, as a platform rewrite makes.
    async function writeSilently(content: string) {
      let response = await originalFetch(FILE, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.CardSource,
          [REALM_EVENTS_HEADER]: 'none',
        },
        body: content,
      });
      if (!response.ok) {
        throw new Error(`silent write failed: ${response.status}`);
      }
    }

    async function storedText() {
      let response = await originalFetch(FILE, {
        headers: { Accept: SupportedMimeType.CardSource },
      });
      return await response.text();
    }

    async function edit(content: string) {
      setMonacoContent(content);
      await settled();
    }

    async function clickToastButton(label: string) {
      let findButton = () =>
        [
          ...document.querySelectorAll(
            '[data-test-action-failure-toaster] button',
          ),
        ].find((button) => button.textContent?.includes(label));
      await waitUntil(findButton);
      await click(findButton()!);
    }

    async function openFile(url: string) {
      await getService('operator-mode-state-service').updateCodePath(
        new URL(url),
      );
      await settled();
    }

    test('a save based on the older version is refused, and later edits are not saved over the newer one', async function (assert) {
      await writeSilently('from elsewhere');
      await edit('my edit');
      await waitFor('[data-test-refused-save]');

      assert.strictEqual(await storedText(), 'from elsewhere');
      assert.strictEqual(getMonacoContent(), 'my edit');
      await waitFor('[data-test-save-error]');
      assert.dom('[data-test-save-error]').hasText('Not saved');

      await edit('my longer edit');
      assert.strictEqual(
        await storedText(),
        'from elsewhere',
        'an autosave after the refusal writes nothing',
      );
      assert.strictEqual(getMonacoContent(), 'my longer edit');
      assert.dom('[data-test-refused-save]').exists();
    });

    test('loading the newer version replaces the edits, and saving works again', async function (assert) {
      await writeSilently('from elsewhere');
      await edit('my edit');
      await waitFor('[data-test-refused-save]');

      await click('[data-test-load-newer-version]');
      assert.dom('[data-test-refused-save]').doesNotExist();
      assert.strictEqual(getMonacoContent(), 'from elsewhere');
      assert.strictEqual(await storedText(), 'from elsewhere');

      await edit('from elsewhere, then me');
      assert.dom('[data-test-refused-save]').doesNotExist();
      assert.strictEqual(await storedText(), 'from elsewhere, then me');
    });

    test('saving over the newer version stores the edits as they are now, and saving works again', async function (assert) {
      await writeSilently('from elsewhere');
      await edit('my edit');
      await waitFor('[data-test-refused-save]');
      await edit('my longer edit');

      await click('[data-test-save-over-newer-version]');
      assert.dom('[data-test-refused-save]').doesNotExist();
      assert.strictEqual(getMonacoContent(), 'my longer edit');
      assert.strictEqual(await storedText(), 'my longer edit');

      await edit('my last edit');
      assert.dom('[data-test-refused-save]').doesNotExist();
      assert.strictEqual(await storedText(), 'my last edit');
    });

    test('edits stay in the editor when the newer version cannot be loaded', async function (assert) {
      await writeSilently('from elsewhere');
      await edit('my edit');
      await waitFor('[data-test-refused-save]');

      interceptFetch(async () => {
        throw new Error('offline');
      });
      try {
        await click('[data-test-load-newer-version]');
        await waitFor('[data-test-refused-save-error]');
      } finally {
        restoreFetch();
      }
      assert.strictEqual(getMonacoContent(), 'my edit');
      assert
        .dom('[data-test-load-newer-version]')
        .isFocused('keyboard focus stays on the button for another try');

      await click('[data-test-load-newer-version]');
      assert.strictEqual(getMonacoContent(), 'from elsewhere');
    });

    for (let namesVersion of [true, false]) {
      test(`a save made while the one before it is in flight names the version that one stored${namesVersion ? '' : ", when the realm's answer doesn't"}`, async function (assert) {
        let release = new Deferred<void>();
        let sentVersions: (string | null)[] = [];
        let firstVersion: string | null = null;
        interceptFetch(async (input, init) => {
          let isSave = init?.method === 'POST' && String(input) === FILE;
          let isFirst = isSave && sentVersions.length === 0;
          if (isSave) {
            sentVersions.push(new Headers(init?.headers).get('If-Match'));
          }
          let response = await originalFetch(input, init);
          if (isFirst) {
            firstVersion = response.headers.get('etag');
            await release.promise;
            if (!namesVersion) {
              let headers = new Headers(response.headers);
              headers.delete('etag');
              return new Response(null, { status: response.status, headers });
            }
          }
          return response;
        });
        try {
          setMonacoContent('first');
          await waitUntil(() => firstVersion);
          setMonacoContent('second');
          // long enough for the second autosave to be asked for
          await new Promise((resolve) => setTimeout(resolve, 500));
          release.fulfill();
          await waitUntil(() => sentVersions.length === 2);
          await settled();
        } finally {
          restoreFetch();
        }
        // A read's ETag names the variant it read after the same fingerprint.
        let fingerprint = (etag: string | null) =>
          etag?.replaceAll('"', '').split(':')[0];
        assert.ok(fingerprint(firstVersion), 'the first save stored a version');
        assert.strictEqual(
          fingerprint(sentVersions[1]),
          fingerprint(firstVersion),
        );
        assert.dom('[data-test-refused-save]').doesNotExist();
        assert.strictEqual(await storedText(), 'second');
        assert.strictEqual(getMonacoContent(), 'second');
      });
    }

    test('the browser asks before the page goes away with refused edits', async function (assert) {
      let asksBeforeUnload = () =>
        !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
      await edit('saved edit');
      assert.false(asksBeforeUnload(), 'saved edits need no prompt');

      await writeSilently('from elsewhere');
      await edit('my edit');
      await waitFor('[data-test-refused-save]');
      assert.true(asksBeforeUnload(), 'refused edits would be lost');

      await openFile(OTHER_FILE);
      assert.true(asksBeforeUnload(), 'so would those of a closed file');

      await openFile(FILE);
      await click('[data-test-save-over-newer-version]');
      assert.dom('[data-test-refused-save]').doesNotExist();
      assert.false(asksBeforeUnload(), 'no refused edits are left');
    });

    test('the editor takes no typing while edits are saved over the newer version', async function (assert) {
      let isReadOnly = () =>
        monacoService.editor!.getOption(MonacoSDK.editor.EditorOption.readOnly);
      await writeSilently('from elsewhere');
      await edit('my edit');
      await waitFor('[data-test-refused-save]');
      assert.false(isReadOnly());

      let release = new Deferred<void>();
      let sent = false;
      interceptFetch(async (input, init) => {
        if (init?.method === 'POST' && String(input) === FILE) {
          sent = true;
          await release.promise;
        }
        return await originalFetch(input, init);
      });
      try {
        let clicked = click('[data-test-save-over-newer-version]');
        await waitUntil(() => sent);
        await waitUntil(isReadOnly);
        assert.true(isReadOnly());
        release.fulfill();
        await clicked;
      } finally {
        release.fulfill();
        restoreFetch();
      }
      assert.false(isReadOnly());
      assert.strictEqual(await storedText(), 'my edit');
    });

    test('discarded edits can be restored', async function (assert) {
      await writeSilently('from elsewhere');
      await edit('my edit');
      await waitFor('[data-test-refused-save]');
      await click('[data-test-load-newer-version]');
      assert.strictEqual(getMonacoContent(), 'from elsewhere');
      await waitFor('[data-test-action-failure-toaster] [role="status"]');
      assert
        .dom('[data-test-action-failure-toaster]')
        .includesText(
          'README.txt changed after you opened the file, and you chose to load the newer version.',
        );

      await clickToastButton('Restore edits');
      await waitFor('[data-test-refused-save]');
      assert.strictEqual(getMonacoContent(), 'my edit');
      assert.strictEqual(await storedText(), 'from elsewhere');

      await click('[data-test-load-newer-version]');
      await writeSilently('from elsewhere again');
      await edit('my newer edit');
      await waitFor('[data-test-refused-save]');
      assert
        .dom('[data-test-action-failure-toaster]')
        .doesNotIncludeText(
          'Restore edits',
          'older edits are not offered over newer refused ones',
        );
    });

    test('edits to a deleted file can be reviewed, discarded, restored and saved', async function (assert) {
      getService('environment-service').autoSaveDelayMs = 60_000;
      let response = await originalFetch(FILE, {
        method: 'DELETE',
        headers: {
          Accept: SupportedMimeType.CardSource,
          [REALM_EVENTS_HEADER]: 'none',
        },
      });
      assert.true(response.ok, 'the file is deleted');
      setMonacoContent('my edit');
      await new Promise((resolve) => setTimeout(resolve, 500));
      await openFile(OTHER_FILE);
      await waitFor('[data-test-action-failure-toaster] [role="alert"]');

      await clickToastButton('Review edits');
      await waitFor('[data-test-refused-save]');
      assert
        .dom('[data-test-refused-save]')
        .includesText('README.txt no longer exists');
      assert.strictEqual(getMonacoContent(), 'my edit');

      await click('[data-test-load-newer-version]');
      await waitUntil(() => !find('[data-test-editor]'));
      assert
        .dom('[data-test-action-failure-toaster]')
        .includesText(
          'README.txt no longer exists, and you chose to discard your edits.',
        );
      await clickToastButton('Restore edits');
      await waitFor('[data-test-refused-save]');
      assert.strictEqual(getMonacoContent(), 'my edit');

      await click('[data-test-save-over-newer-version]');
      assert.dom('[data-test-refused-save]').doesNotExist();
      assert.strictEqual(await storedText(), 'my edit');
    });

    test('an edit waiting to be saved is kept when a realm event loads a newer version', async function (assert) {
      // Only closing the file saves the edits here.
      getService('environment-service').autoSaveDelayMs = 60_000;
      let newerVersionRead = false;
      interceptFetch(async (input, init) => {
        let response = await originalFetch(input, init);
        if (String(input) === FILE && (init?.method ?? 'GET') === 'GET') {
          newerVersionRead ||=
            (await response.clone().text()) === 'from elsewhere';
        }
        return response;
      });
      try {
        setMonacoContent('my edit');
        await new Promise((resolve) => setTimeout(resolve, 500));
        await realm.write('README.txt', 'from elsewhere');
        await waitUntil(() => newerVersionRead, { timeout: 10_000 });
        // long enough for the editor to render what was read
        await new Promise((resolve) => setTimeout(resolve, 500));
      } finally {
        restoreFetch();
      }
      assert.strictEqual(getMonacoContent(), 'my edit');

      setMonacoContent('my longer edit');
      await new Promise((resolve) => setTimeout(resolve, 500));
      await openFile(OTHER_FILE);
      await waitFor('[data-test-action-failure-toaster] [role="alert"]');
      assert.strictEqual(await storedText(), 'from elsewhere');

      await openFile(FILE);
      await waitFor('[data-test-refused-save]');
      assert.strictEqual(getMonacoContent(), 'my longer edit');
    });

    test('a save refused as the file closes keeps the edits, and says so', async function (assert) {
      getService('environment-service').autoSaveDelayMs = 60_000;
      await writeSilently('from elsewhere');
      setMonacoContent('my edit');
      await new Promise((resolve) => setTimeout(resolve, 500));
      await openFile(OTHER_FILE);

      await waitFor('[data-test-action-failure-toaster] [role="alert"]');
      assert
        .dom('[data-test-action-failure-toaster]')
        .includesText("Boxel hasn't saved your edits to README.txt");
      assert.strictEqual(await storedText(), 'from elsewhere');

      await clickToastButton('Review edits');
      await waitFor('[data-test-refused-save]');
      assert.strictEqual(getMonacoContent(), 'my edit');
      assert
        .dom('[data-test-action-failure-toaster]')
        .doesNotIncludeText('README.txt');
    });

    test('a file closed with refused edits still showing keeps them', async function (assert) {
      await writeSilently('from elsewhere');
      await edit('my edit');
      await waitFor('[data-test-refused-save]');
      await openFile(OTHER_FILE);

      assert
        .dom('[data-test-action-failure-toaster]')
        .includesText("Boxel hasn't saved your edits to README.txt");
      await openFile(FILE);
      assert.dom('[data-test-refused-save]').exists();
      assert.strictEqual(getMonacoContent(), 'my edit');
    });
  });

  module('when the user lacks write permissions', function (hooks) {
    hooks.beforeEach(function () {
      setRealmPermissions({ [testRealmURL]: ['read'] });
    });

    test('the editor is read-only', async function (assert) {
      await visitOperatorMode({
        submode: 'code',
        codePath: `${testRealmURL}pet.gts`,
      });

      assert.true(
        monacoService?.editor?.getOption(
          MonacoSDK.editor.EditorOption.readOnly,
        ),
        'editor should be read-only',
      );

      assert.dom('[data-test-realm-indicator-not-writable]').exists();
      assert.strictEqual(
        window
          .getComputedStyle(find('.monaco-editor-background')!)
          .getPropertyValue('background-color')!,
        'rgb(96, 96, 96)', // equivalent to #606060
        'monaco editor is greyed out when read-only',
      );

      assert
        .dom('[data-test-add-field-button]')
        .doesNotExist('add field button does not exist');
      assert
        .dom('[data-test-schema-editor-field-contextual-button]')
        .doesNotExist('field context menu button does not exist');
    });
  });
});

// A module half again over the lint size limit. It is almost all comment, so
// that compiling and indexing it stay cheap; the lint size limit counts bytes,
// not code.
function largeModuleSource(): string {
  let line = `// ${'x'.repeat(97)}\n`;
  let lines = Math.ceil((MAX_LINT_SOURCE_BYTES * 1.5) / line.length);
  return `${line.repeat(lines)}export const value = 1;\n`;
}

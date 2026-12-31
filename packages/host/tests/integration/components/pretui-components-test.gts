import { array, hash } from '@ember/helper';
import { on } from '@ember/modifier';
import { htmlSafe } from '@ember/template';
import { click } from '@ember/test-helpers';

import GlimmerComponent from '@glimmer/component';

import PlusIcon from '@cardstack/boxel-icons/plus';

import { Button } from '@cardstack/pretui/components/button';
import { Checkbox } from '@cardstack/pretui/components/checkbox';
import { Collapsible } from '@cardstack/pretui/components/collapsible';
import { CommandPalette } from '@cardstack/pretui/components/command-palette';
import { DataGrid } from '@cardstack/pretui/components/data-grid';
import { DataTable } from '@cardstack/pretui/components/data-table';
import { EmailInput } from '@cardstack/pretui/components/email-input';
import { Field } from '@cardstack/pretui/components/field';
import { FormField } from '@cardstack/pretui/components/form-field';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { Input as PretuiInput } from '@cardstack/pretui/components/input';
import { LayoutControl } from '@cardstack/pretui/components/layout-control';
import { List } from '@cardstack/pretui/components/list';
import { Menu } from '@cardstack/pretui/components/menu';
import { NativeSelect } from '@cardstack/pretui/components/native-select';
import { RadioCard } from '@cardstack/pretui/components/radio-card';
import { RadioGroup } from '@cardstack/pretui/components/radio-group';
import { Select } from '@cardstack/pretui/components/select';
import { Switch } from '@cardstack/pretui/components/switch';
import { Textarea as PretuiTextarea } from '@cardstack/pretui/components/textarea';
import { TreeSelect } from '@cardstack/pretui/components/tree-select';
import { module, test } from 'qunit';

import { BoxelDropdown } from '@cardstack/boxel-ui/components';

import { renderComponent } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

module('Integration | pretui components', function (hooks) {
  setupRenderingTest(hooks);

  test('Button renders from the workspace package with its axes resolved', async function (assert) {
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <Button
            @tone='danger'
            @appearance='outlined'
            @size='l'
          >Delete</Button>
        </template>
      },
    );

    assert.dom('[data-test-pretui-button]').hasTagName('button');
    assert.dom('[data-test-pretui-button]').hasText('Delete');
    assert.dom('[data-test-pretui-button]').hasClass('pretui-btn');
    assert
      .dom('[data-test-pretui-button]')
      .hasAttribute('data-tone', 'danger')
      .hasAttribute('data-appearance', 'outlined')
      .hasAttribute('data-size', 'l');
  });

  test('an icon passed to Button as a child is centred on the label line, like @icon', async function (assert) {
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{#each (array 'xs' 's' 'm' 'l' 'xl') as |size|}}
            <Button @size={{size}}><PlusIcon
                width='14'
                height='14'
                aria-hidden='true'
              />New ticket</Button>
            <Button @size={{size}}><PlusIcon
                width='16'
                height='16'
                aria-hidden='true'
              />New ticket</Button>
            <Button @size={{size}} @icon={{PlusIcon}}>New ticket</Button>
          {{/each}}
        </template>
      },
    );
    let centre = (el: Element) => {
      let r = el.getBoundingClientRect();
      return r.top + r.height / 2;
    };
    let labels = document.querySelectorAll('[data-test-pretui-button-label]');
    assert.strictEqual(labels.length, 15);
    for (let label of labels) {
      let svg = label.querySelector('svg')!;
      let size = label.closest('[data-size]')!.getAttribute('data-size');
      // measured in layout px; the test container is scaled
      let scale =
        label.getBoundingClientRect().height / label.clientHeight || 1;
      let delta = Math.abs(centre(svg) - centre(label)) / scale;
      assert.true(
        delta <= 0.5,
        `${size} ${svg.getAttribute('width') ?? '@icon'}: icon centre is ${delta}px from the label centre`,
      );
    }
  });

  test("a Select's options take the font size its trigger is given", async function (assert) {
    let small = htmlSafe(
      '--boxel-select-trigger-font-size: 0.625rem; --boxel-select-trigger-line-height: 1;',
    );
    let options = [
      { value: 'green', label: 'Green' },
      { value: 'oolong', label: 'Oolong' },
    ];
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <Select @options={{options}} @label='Tea' style={{small}} />
        </template>
      },
    );

    await click('[data-test-pretui-select-trigger]');

    let option = document.querySelector(
      "[role='listbox'] [data-test-pretui-select-option]",
    )!;
    let rootSize = parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );
    assert.strictEqual(
      getComputedStyle(option).fontSize,
      `${rootSize * 0.625}px`,
    );
  });

  test("a Collapsible's caret is centred on a one-line label, and on the first line of a label that wraps", async function (assert) {
    let wraps = htmlSafe(
      'width: 10rem; --pretui-collapsible-caret-align: baseline',
    );
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <div data-test-one-line>
            <Collapsible>
              <:trigger><span
                  data-test-label
                  style={{htmlSafe
                    'display: flex; align-items: center; gap: 0.5em'
                  }}
                ><PlusIcon
                    width='14'
                    height='14'
                    aria-hidden='true'
                  />Archived</span></:trigger>
            </Collapsible>
          </div>
          <div data-test-wraps style={{wraps}}>
            <Collapsible>
              <:trigger><span
                  data-test-label
                  style={{htmlSafe 'white-space: normal'}}
                >POST /v1/chat/completions · key in the Authorization header</span></:trigger>
            </Collapsible>
          </div>
        </template>
      },
    );
    let caret = (host: string) =>
      document.querySelector(
        `${host} [data-test-pretui-collapsible-trigger] [aria-hidden='true']`,
      )!;
    let label = (host: string) =>
      document.querySelector(`${host} [data-test-label]`)!;
    let centre = (r: DOMRect) => r.top + r.height / 2;

    let one = caret('[data-test-one-line]').getBoundingClientRect();
    let oneLabel = label('[data-test-one-line]');
    let scale =
      oneLabel.getBoundingClientRect().height /
        (oneLabel as HTMLElement).offsetHeight || 1;
    let delta =
      Math.abs(centre(one) - centre(oneLabel.getBoundingClientRect())) / scale;
    assert.true(
      delta <= 0.5,
      `one line: caret centre is ${delta}px from the label centre`,
    );

    let lines = label('[data-test-wraps]').getClientRects();
    assert.true(lines.length > 1, 'the label wraps');
    let first = lines[0]!;
    let mid = centre(caret('[data-test-wraps]').getBoundingClientRect());
    let besideFirstLine = mid > first.top && mid < first.bottom;
    assert.true(
      besideFirstLine,
      'wrapped: the caret sits beside the first line',
    );
  });

  test('an open Collapsible lifts its clip once the expand ends', async function (assert) {
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <div data-test-open-host>
            <Collapsible @label='Open' @defaultOpen={{true}}><p
              >a</p></Collapsible>
          </div>
          <div
            data-test-closed-host
            style={{htmlSafe '--pretui-dur-morph: 60s'}}
          >
            <Collapsible @label='Closed'><p>b</p></Collapsible>
          </div>
        </template>
      },
    );

    let overflow = (host: string) =>
      getComputedStyle(
        document.querySelector(`${host} [data-test-pretui-collapsible-inner]`)!,
      ).overflowY;
    let toggle = (host: string) =>
      click(`${host} [data-test-pretui-collapsible-trigger]`);

    let reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

    assert.strictEqual(overflow('[data-test-open-host]'), 'visible', 'open');
    assert.strictEqual(overflow('[data-test-closed-host]'), 'hidden', 'closed');

    await toggle('[data-test-open-host]');
    assert.strictEqual(
      overflow('[data-test-open-host]'),
      'hidden',
      'the clip returns at once on collapse',
    );

    await toggle('[data-test-closed-host]');
    assert.strictEqual(
      overflow('[data-test-closed-host]'),
      reducedMotion ? 'visible' : 'hidden',
      'the clip holds while the expand runs, unless motion is reduced',
    );

    // Collapsing mid-expand cancels the pending lift, so a reopen with no
    // morph lifts the clip at once instead of waiting on the first expand.
    await toggle('[data-test-closed-host]');
    document
      .querySelector<HTMLElement>('[data-test-closed-host]')!
      .style.setProperty('--pretui-dur-morph', '0s');
    await toggle('[data-test-closed-host]');
    assert.strictEqual(
      overflow('[data-test-closed-host]'),
      'visible',
      'a reopen after an interrupted expand lifts the clip',
    );
  });

  test('Switch toggles and notifies through the workspace package', async function (assert) {
    let seen: boolean[] = [];
    let onCheckedChange = (checked: boolean) => seen.push(checked);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><Switch @onCheckedChange={{onCheckedChange}} /></template>
      },
    );

    assert
      .dom('[data-test-pretui-switch]')
      .hasAttribute('aria-checked', 'false');
    await click('[data-test-pretui-switch]');
    assert
      .dom('[data-test-pretui-switch]')
      .hasAttribute('aria-checked', 'true');
    assert.deepEqual(seen, [true]);
  });

  test('a pressed IconButton is tinted unless @pressedTint is false', async function (assert) {
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <IconButton @label='Pin' @appearance='plain' data-test-unpressed />
          <IconButton
            @label='Pin'
            @appearance='plain'
            @pressed={{true}}
            data-test-tinted
          />
          <IconButton
            @label='Pin'
            @appearance='plain'
            @pressed={{true}}
            @pressedTint={{false}}
            data-test-untinted
          />
        </template>
      },
    );

    let surface = (selector: string) =>
      getComputedStyle(document.querySelector(selector)!)
        .getPropertyValue('--pretui-btn-surface')
        .trim();

    assert.notStrictEqual(
      surface('[data-test-tinted]'),
      surface('[data-test-unpressed]'),
      'pressed takes the tint',
    );
    assert.strictEqual(
      surface('[data-test-untinted]'),
      surface('[data-test-unpressed]'),
      'the opt-out keeps the unpressed surface',
    );
  });

  test('a button keeps a fill while the menu it opens is open, and a disclosure button does not', async function (assert) {
    let noop = () => {};
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{! template-lint-disable no-inline-styles }}
          <div style='--pretui-dur-snap: 0s'>
            <Menu @items={{array (hash label='Open' onSelect=noop)}}>
              <:trigger as |_open toggle|>
                <IconButton
                  @label='Menu'
                  @appearance='plain'
                  {{on 'click' toggle}}
                  data-test-menu-trigger
                />
              </:trigger>
            </Menu>
            <BoxelDropdown>
              <:trigger as |bindings|>
                <Button
                  @tone='neutral'
                  @appearance='outlined'
                  {{bindings}}
                  data-test-dropdown-trigger
                >Sections</Button>
              </:trigger>
              <:content>Content</:content>
            </BoxelDropdown>
            <Button
              @tone='neutral'
              @appearance='plain'
              aria-expanded='true'
              data-test-disclosure
            >Details</Button>
          </div>
        </template>
      },
    );

    let fill = (selector: string) =>
      getComputedStyle(document.querySelector(selector)!).backgroundColor;
    let none = 'rgba(0, 0, 0, 0)';

    for (let trigger of [
      '[data-test-menu-trigger]',
      '[data-test-dropdown-trigger]',
    ]) {
      assert.strictEqual(fill(trigger), none, `${trigger}: no fill at rest`);
      await click(trigger);
      assert.dom(trigger).hasAttribute('aria-expanded', 'true');
      assert.notStrictEqual(fill(trigger), none, `${trigger}: filled open`);
      await click(trigger);
      assert.strictEqual(
        fill(trigger),
        none,
        `${trigger}: no fill once closed`,
      );
    }
    assert.strictEqual(
      fill('[data-test-disclosure]'),
      none,
      'an expanded disclosure button has no fill',
    );
  });

  test('an invalid Field gives every wrapped control the -ink edge and no tint', async function (assert) {
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <Field @error='Required' as |controlId|>
            <PretuiInput @controlId={{controlId}} />
          </Field>
          <Field @error='Required' as |controlId|>
            <PretuiTextarea @controlId={{controlId}} />
          </Field>
          <Field @error='Required' as |controlId|>
            <EmailInput @controlId={{controlId}} />
          </Field>
        </template>
      },
    );

    let token = (selector: string, name: string) =>
      getComputedStyle(document.querySelector(selector)!)
        .getPropertyValue(name)
        .trim();

    let input = '[data-test-pretui-input]';
    assert.notStrictEqual(token(input, '--destructive-ink'), '');
    assert.strictEqual(
      token(input, '--border'),
      token(input, '--destructive-ink'),
      'Input takes the -ink edge',
    );
    assert.strictEqual(
      token(input, '--background'),
      token(input, '--field'),
      'Input is not tinted',
    );

    for (let control of [
      '[data-test-pretui-textarea]',
      '[data-test-pretui-email-input]',
    ]) {
      assert.strictEqual(
        token(control, '--border'),
        token(control, '--destructive-ink'),
        `${control} takes the -ink edge`,
      );
      assert.strictEqual(
        token(control, '--background'),
        token(control, '--field'),
        `${control} is not tinted`,
      );
    }
  });

  test('a disabled control in an invalid Field drops the error edge', async function (assert) {
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <Field @error='Required' as |controlId|>
            <PretuiTextarea @controlId={{controlId}} @disabled={{true}} />
          </Field>
          <Field @error='Required' as |controlId|>
            <EmailInput @controlId={{controlId}} @disabled={{true}} />
          </Field>
        </template>
      },
    );

    for (let control of [
      '[data-test-pretui-textarea]',
      '[data-test-pretui-email-input]',
    ]) {
      let style = getComputedStyle(document.querySelector(control)!);
      assert.strictEqual(
        style.getPropertyValue('--border').trim(),
        style.getPropertyValue('--input').trim(),
        control,
      );
    }
  });

  test("a disabled option inside an enabled control keeps the invalid Field's error edge", async function (assert) {
    let nodes = [
      { id: 'a', label: 'Apples' },
      { id: 'b', label: 'Bananas', disabled: true },
    ];
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <Field @error='Required' data-test-native-field as |controlId|>
            <NativeSelect
              @controlId={{controlId}}
              @placeholder='Pick one'
              @options={{array (hash value='a' label='Apples')}}
            />
          </Field>
          <Field @error='Required' data-test-tree-field>
            <TreeSelect @nodes={{nodes}} />
          </Field>
        </template>
      },
    );
    await click('[data-test-pretui-tree-select-trigger]');
    assert
      .dom('[data-test-pretui-tree-select-node="b"]')
      .hasAttribute('aria-disabled', 'true');

    for (let field of ['[data-test-native-field]', '[data-test-tree-field]']) {
      let style = getComputedStyle(document.querySelector(field)!);
      assert.notStrictEqual(style.getPropertyValue('--destructive-ink'), '');
      assert.strictEqual(
        style.getPropertyValue('--input').trim(),
        style.getPropertyValue('--destructive-ink').trim(),
        field,
      );
    }
  });

  test('an unchosen Checkbox, RadioCard, or DataGrid, DataTable or List checkbox is edged in --muted-foreground, and an invalid or warning field recolors the edge unless it is read-only', async function (assert) {
    let cards = [{ value: 'a', title: 'Apples' }];
    let options = [{ value: 'a', label: 'Apples' }];
    let themed = htmlSafe('--pretui-control-border: var(--primary)');
    let columns = [{ key: 'name', label: 'Name' }];
    let rows = [{ id: 'a', name: 'Apples' }];
    let warning = [
      { targetPath: 'Fruit', severity: 'warning', message: 'Check this' },
    ];
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <div data-test-edge='--muted-foreground' data-test-marks='7'>
            <Checkbox @label='Apples' />
            <RadioCard @label='Fruit' @options={{cards}} />
            <DataGrid
              @columns={{columns}}
              @rows={{rows}}
              @rowKey='id'
              @selectable={{true}}
            />
            <DataTable
              @label='Fruit'
              @columns={{columns}}
              @rows={{rows}}
              @selectionMode='multi'
            />
            <List @label='Fruit' @items={{rows}} @selectionMode='multi'><:item
                as |row|
              >{{row.name}}</:item></List>
          </div>
          <Field
            @error='Required'
            data-test-edge='--destructive-ink'
            data-test-marks='3'
          >
            <Checkbox @label='Apples' />
            <RadioGroup @label='Fruit' @options={{options}} />
            <RadioCard @label='Fruit' @options={{cards}} />
          </Field>
          <FormField
            @invalid={{true}}
            data-test-edge='--destructive-ink'
            data-test-marks='1'
          >
            <:control><Checkbox @label='Apples' /></:control>
          </FormField>
          <FormField
            @issues={{warning}}
            data-test-edge='--warning-ink'
            data-test-marks='1'
          >
            <:control><Checkbox @label='Apples' /></:control>
          </FormField>
          <FormField
            @invalid={{true}}
            @readonly={{true}}
            data-test-edge='--muted-foreground'
            data-test-marks='1'
          >
            <:control><Checkbox @label='Apples' /></:control>
          </FormField>
          <FormField
            @issues={{warning}}
            @readonly={{true}}
            data-test-edge='--muted-foreground'
            data-test-marks='1'
          >
            <:control><Checkbox @label='Apples' /></:control>
          </FormField>
          <div style={{themed}} data-test-edge='--primary' data-test-marks='1'>
            <FormField @invalid={{true}} @readonly={{true}}>
              <:control><Checkbox @label='Apples' /></:control>
            </FormField>
          </div>
        </template>
      },
    );

    let scopes = document.querySelectorAll<HTMLElement>('[data-test-edge]');
    assert.strictEqual(scopes.length, 7);
    for (let scope of scopes) {
      let edge = scope.dataset.testEdge!;
      let probe = document.createElement('span');
      probe.style.boxShadow = `0 0 0 1px var(${edge})`;
      scope.append(probe);
      let expected = getComputedStyle(probe).boxShadow;
      assert.notStrictEqual(expected, 'none', `${edge} resolves`);
      let marks = scope.querySelectorAll(
        'input[type="checkbox"], [data-test-pretui-radio-option] input, [data-test-pretui-choice-card] > [aria-hidden]',
      );
      assert.strictEqual(marks.length, Number(scope.dataset.testMarks));
      for (let mark of marks) {
        assert.strictEqual(getComputedStyle(mark).boxShadow, expected, edge);
      }
    }
  });

  test('a disabled Input drops the error edge', async function (assert) {
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <PretuiInput @invalid={{true}} @disabled={{true}} />
          <Field @error='Required' as |controlId|>
            <PretuiInput @controlId={{controlId}} @disabled={{true}} />
          </Field>
        </template>
      },
    );

    let wrappers = [
      ...document.querySelectorAll('[data-test-pretui-input]'),
    ].map((el) => getComputedStyle(el));
    assert.strictEqual(wrappers.length, 2);
    for (let style of wrappers) {
      assert.strictEqual(
        style.getPropertyValue('--border').trim(),
        style.getPropertyValue('--input').trim(),
      );
    }
  });

  test('Input dims when disabled, not when read-only', async function (assert) {
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <PretuiInput @disabled={{true}} data-test-disabled />
          <PretuiInput @readonly={{true}} data-test-readonly />
          <PretuiInput @disabled={{true}} @readonly={{true}} data-test-both />
        </template>
      },
    );

    let opacity = (selector: string) =>
      getComputedStyle(document.querySelector(selector)!).opacity;

    assert.strictEqual(opacity('[data-test-disabled]'), '0.45');
    assert.strictEqual(opacity('[data-test-readonly]'), '1');
    assert.strictEqual(
      opacity('[data-test-both]'),
      '0.45',
      'disabled wins over read-only',
    );
  });

  test('the field-look CommandPalette trigger is as tall as the Button beside it in a sized LayoutControl row, and keeps its default height outside one', async function (assert) {
    let items: never[] = [];
    let noop = () => {};
    let one = [{ name: 'only', minWidth: 4 }];
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <LayoutControl @label='Shop' @controlHeight='2.5rem' as |lc|>
            <lc.Slot @id='search' @forms={{one}} @pinned={{true}}>
              <span data-test-in-row>
                <CommandPalette
                  @items={{items}}
                  @onOpen={{noop}}
                  @onClose={{noop}}
                  @triggerLabel='Search signs…'
                />
              </span>
            </lc.Slot>
            <lc.Slot @id='account' @forms={{one}} @pinned={{true}}>
              <Button data-test-row-button>My account</Button>
            </lc.Slot>
          </LayoutControl>
          <span data-test-out-of-row>
            <CommandPalette
              @items={{items}}
              @onOpen={{noop}}
              @onClose={{noop}}
              @triggerLabel='Search signs…'
            />
          </span>
        </template>
      },
    );
    let minHeight = (selector: string) =>
      parseFloat(getComputedStyle(document.querySelector(selector)!).minHeight);
    let rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    let inRow = minHeight(
      '[data-test-in-row] [data-test-pretui-palette-trigger]',
    );

    assert.strictEqual(inRow, 2.5 * rem, "the trigger takes the row's height");
    assert.strictEqual(
      inRow,
      minHeight('[data-test-row-button]'),
      'as tall as the Button in that row',
    );
    assert.strictEqual(
      minHeight('[data-test-out-of-row] [data-test-pretui-palette-trigger]'),
      1.75 * rem,
      'a trigger outside a sized row keeps its default height',
    );
  });

  test('a Menu keeps its popover text color where --foreground is reset', async function (assert) {
    let noop = () => {};
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{! template-lint-disable no-inline-styles }}
          <div
            style='--popover: rgb(0, 0, 0); --popover-foreground: rgb(255, 255, 255); --foreground: rgb(0, 0, 0)'
          >
            <Menu
              @open={{true}}
              @items={{array (hash label='Open' onSelect=noop)}}
            >
              <:trigger>
                <Button>Actions</Button>
              </:trigger>
            </Menu>
          </div>
        </template>
      },
    );

    assert
      .dom('[data-test-pretui-menu-panel] [role="menuitem"]')
      .hasStyle({ color: 'rgb(255, 255, 255)' });
  });

  test("a destructive Menu item takes the theme's -ink in light and dark", async function (assert) {
    let noop = () => {};
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{#each (array 'light' 'dark') as |theme|}}
            <div data-theme={{theme}} data-test-menu-scope={{theme}}>
              <Menu
                @open={{true}}
                @items={{array
                  (hash label='Open' onSelect=noop)
                  (hash
                    label='Unpublish'
                    icon='trash-2'
                    destructive=true
                    onSelect=noop
                  )
                }}
              >
                <:trigger>
                  <Button>Actions</Button>
                </:trigger>
              </Menu>
              <span data-test-ink-probe></span>
            </div>
          {{/each}}
        </template>
      },
    );

    for (let theme of ['light', 'dark']) {
      let scope = `[data-test-menu-scope="${theme}"]`;
      let item = document.querySelector(
        `${scope} [data-test-pretui-menu-panel] [data-destructive="true"]`,
      )!;
      // The probe resolves --destructive-ink in the same theme scope, so the
      // comparison holds for whatever value the theme gives it.
      let probe = document.querySelector<HTMLElement>(
        `${scope} [data-test-ink-probe]`,
      )!;
      probe.style.color = 'var(--destructive-ink)';
      assert.strictEqual(
        getComputedStyle(item).color,
        getComputedStyle(probe).color,
        `${theme}: the destructive item is --destructive-ink`,
      );
      assert.strictEqual(
        getComputedStyle(item.querySelector('svg')!).color,
        getComputedStyle(probe).color,
        `${theme}: its icon matches its text`,
      );
    }
  });
});

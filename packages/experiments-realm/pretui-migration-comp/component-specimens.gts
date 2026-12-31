import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import CopyIcon from '@cardstack/boxel-icons/copy';
import DotsVerticalIcon from '@cardstack/boxel-icons/dots-vertical';
import ExternalLinkIcon from '@cardstack/boxel-icons/external-link';
import LayoutGridIcon from '@cardstack/boxel-icons/layout-grid';
import LayoutListIcon from '@cardstack/boxel-icons/layout-list';
import PencilIcon from '@cardstack/boxel-icons/pencil';
import PlusIcon from '@cardstack/boxel-icons/plus';
import TrashIcon from '@cardstack/boxel-icons/trash';
import XIcon from '@cardstack/boxel-icons/x';

// This card draws each boxel-ui component beside its replacement, so it takes
// them from boxel-ui on purpose. Drop the old side when boxel-ui is retired.
import {
  BoxelDropdown,
  BoxelInput,
  BoxelInputGroup,
  BoxelSelect,
  Button as BoxelButton,
  CardContainer as BoxelCardContainer,
  CircleSpinner,
  ContextButton,
  IconButton as BoxelIconButton,
  LoadingIndicator,
  Menu as BoxelMenu,
  Modal,
  ProgressBar as BoxelProgressBar,
  ProgressRadial as BoxelProgressRadial,
  SkeletonPlaceholder,
  Switch as BoxelSwitch,
} from '@cardstack/boxel-ui/components';
/* eslint-disable no-restricted-imports -- the old side of the comparison */
import {
  RadioInput,
  TabbedHeader,
  ViewSelector,
} from '@cardstack/boxel-ui/components';
/* eslint-enable no-restricted-imports */
import { MenuDivider, MenuItem } from '@cardstack/boxel-ui/helpers';

import { Button } from '@cardstack/pretui/components/button';
import { Checkbox } from '@cardstack/pretui/components/checkbox';
import { Dialog } from '@cardstack/pretui/components/dialog';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { Input } from '@cardstack/pretui/components/input';
import { InputGroup } from '@cardstack/pretui/components/input-group';
import { LoadingState } from '@cardstack/pretui/components/loading-state';
import { Menu } from '@cardstack/pretui/components/menu';
import { ProgressBar } from '@cardstack/pretui/components/progress-bar';
import { ProgressRadial } from '@cardstack/pretui/components/progress-radial';
import { RadioCard } from '@cardstack/pretui/components/radio-card';
import { RadioGroup } from '@cardstack/pretui/components/radio-group';
import { SegmentedControl } from '@cardstack/pretui/components/segmented-control';
import { Select } from '@cardstack/pretui/components/select';
import { Skeleton } from '@cardstack/pretui/components/skeleton';
import { Spinner } from '@cardstack/pretui/components/spinner';
import { Switch } from '@cardstack/pretui/components/switch';
import { Tabs } from '@cardstack/pretui/components/tabs';

import { ComponentSpecimen } from './specimens';

interface RoastOption {
  value: string;
  label: string;
}

const ROASTS: RoastOption[] = [
  { value: 'light', label: 'Light roast' },
  { value: 'medium', label: 'Medium roast' },
  { value: 'dark', label: 'Dark roast' },
];
const ROAST_ITEMS = ROASTS.map(({ value, label }) => ({
  id: value,
  text: label,
}));
const ROAST_CARDS = ROASTS.map(({ value, label }) => ({ value, title: label }));

const TABS = [
  { value: 'orders', label: 'Orders' },
  { value: 'suppliers', label: 'Suppliers' },
  { value: 'invoices', label: 'Invoices' },
];
const TABBED_HEADER_TABS = TABS.map(({ value, label }) => ({
  tabId: value,
  displayName: label,
}));

const VIEWS = [
  { value: 'strip', label: 'Strip', icon: LayoutListIcon },
  { value: 'grid', label: 'Grid', icon: LayoutGridIcon },
];
const VIEW_ITEMS = VIEWS.map(({ value, icon }) => ({ id: value, icon }));

const noop = () => {};

const BOXEL_MENU_ITEMS = [
  new MenuItem({ label: 'Rename', action: noop, icon: PencilIcon }),
  new MenuItem({
    label: 'Open in new tab',
    action: noop,
    icon: ExternalLinkIcon,
  }),
  new MenuItem({
    label: 'Duplicate',
    action: noop,
    icon: CopyIcon,
    disabled: true,
  }),
  new MenuDivider(),
  new MenuItem({ label: 'Delete', action: noop, dangerous: true }),
];
const MENU_ITEMS = [
  { label: 'Rename', icon: 'pencil' },
  { label: 'Open in new tab', icon: 'external-link' },
  { label: 'Duplicate', icon: 'copy', disabled: true },
  '---' as const,
  { label: 'Delete', destructive: true },
];

// The main example of each control shares its value across the two sides, so a
// change to one shows on the other. The modal and the dialog open separately.
export class ComponentSpecimens extends GlimmerComponent {
  @tracked private isOn = true;
  @tracked private isChecked = true;
  @tracked private roast = 'medium';
  @tracked private supplier = 'Finca La Esperanza';
  @tracked private price = '18.50';
  @tracked private tab = 'orders';
  @tracked private view = 'grid';
  @tracked private modalOpen = false;
  @tracked private dialogOpen = false;

  private get body() {
    return document.body;
  }

  private get roastOption() {
    return ROASTS.find(({ value }) => value === this.roast);
  }

  private setOn = (isOn: boolean) => {
    this.isOn = isOn;
  };
  private setChecked = (isChecked: boolean) => {
    this.isChecked = isChecked;
  };
  private setCheckedFromEvent = (event: Event) => {
    this.isChecked = (event.target as HTMLInputElement).checked;
  };
  private setRoast = (roast: string) => {
    this.roast = roast;
  };
  private setRoastOption = (option: RoastOption | null) => {
    this.roast = option?.value ?? this.roast;
  };
  private setSupplier = (supplier: string) => {
    this.supplier = supplier;
  };
  private setPrice = (price: string) => {
    this.price = price;
  };
  private setTab = (tab: string) => {
    this.tab = tab;
  };
  private setView = (view: string) => {
    this.view = view;
  };
  private openModal = () => {
    this.modalOpen = true;
  };
  private closeModal = () => {
    this.modalOpen = false;
  };
  private openDialog = () => {
    this.dialogOpen = true;
  };
  private closeDialog = () => {
    this.dialogOpen = false;
  };

  <template>
    <ComponentSpecimen @label='Switch' @from='Switch' @to='Pret UI Switch'>
      <:before>
        <div class='row'>
          <BoxelSwitch
            @label='Reorder automatically'
            @isEnabled={{this.isOn}}
            @onChange={{this.setOn}}
          />
          <BoxelSwitch
            @label='Reorder automatically, disabled'
            @isEnabled={{true}}
            @disabled={{true}}
            @onChange={{noop}}
          />
        </div>
      </:before>
      <:after>
        <div class='row'>
          <Switch
            @label='Reorder automatically'
            @checked={{this.isOn}}
            @onCheckedChange={{this.setOn}}
          />
          <Switch
            @label='Reorder automatically, disabled'
            @checked={{true}}
            @disabled={{true}}
          />
        </div>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='Checkbox'
      @from='BoxelInput, type checkbox'
      @to='Pret UI Checkbox'
    >
      <:before>
        <label class='row'>
          <BoxelInput
            @type='checkbox'
            @value={{this.isChecked}}
            @onChange={{this.setCheckedFromEvent}}
          />
          Organic
        </label>
        <label class='row'>
          <BoxelInput @type='checkbox' @value={{false}} @disabled={{true}} />
          Fair trade (disabled)
        </label>
      </:before>
      <:after>
        <Checkbox
          @label='Organic'
          @checked={{this.isChecked}}
          @onCheckedChange={{this.setChecked}}
        />
        <Checkbox @label='Fair trade (disabled)' @disabled={{true}} />
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='Radio group'
      @from='RadioInput'
      @to='Pret UI RadioGroup and RadioCard'
    >
      <:before>
        <RadioInput
          @groupDescription='Roast'
          @items={{ROAST_ITEMS}}
          @checkedId={{this.roast}}
          as |item|
        >
          <item.component @onChange={{fn this.setRoast item.data.id}}>
            {{item.data.text}}
          </item.component>
        </RadioInput>
      </:before>
      <:after>
        <RadioGroup
          @label='Roast'
          @options={{ROASTS}}
          @value={{this.roast}}
          @onValueChange={{this.setRoast}}
        />
        <RadioCard
          class='full'
          @label='Roast, as cards'
          @orientation='horizontal'
          @options={{ROAST_CARDS}}
          @value={{this.roast}}
          @onValueChange={{this.setRoast}}
        />
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Button' @from='Button' @to='Pret UI Button'>
      <:before>
        <div class='row'>
          <BoxelButton @kind='primary'>Save</BoxelButton>
          <BoxelButton @kind='secondary'>Cancel</BoxelButton>
          <BoxelButton @kind='text-only'>Skip</BoxelButton>
          <BoxelButton @kind='destructive'>Delete</BoxelButton>
        </div>
        <div class='row'>
          <BoxelButton @kind='primary' @loading={{true}}>Saving</BoxelButton>
          <BoxelButton @kind='primary' @disabled={{true}}>Disabled</BoxelButton>
        </div>
        <div class='row'>
          <BoxelButton @kind='secondary' @size='extra-small'>Extra small</BoxelButton>
          <BoxelButton @kind='secondary' @size='small'>Small</BoxelButton>
          <BoxelButton @kind='secondary' @size='base'>Base</BoxelButton>
          <BoxelButton @kind='secondary' @size='tall'>Tall</BoxelButton>
        </div>
      </:before>
      <:after>
        <div class='row'>
          <Button>Save</Button>
          <Button @tone='neutral' @appearance='outlined'>Cancel</Button>
          <Button @tone='neutral' @appearance='plain'>Skip</Button>
          <Button @tone='danger'>Delete</Button>
        </div>
        <div class='row'>
          <Button @busy={{true}}>Saving</Button>
          <Button @disabled={{true}}>Disabled</Button>
        </div>
        <div class='row'>
          <Button @tone='neutral' @appearance='outlined' @size='xs'>Extra small</Button>
          <Button
            @tone='neutral'
            @appearance='outlined'
            @size='s'
          >Small</Button>
          <Button
            @tone='neutral'
            @appearance='outlined'
            @size='m'
          >Medium</Button>
          <Button
            @tone='neutral'
            @appearance='outlined'
            @size='l'
          >Large</Button>
        </div>
        <div class='row'>
          <Button @shape='pill'>Save (pill)</Button>
          <Button
            @tone='neutral'
            @appearance='outlined'
            @shape='pill'
          >Cancel (pill)</Button>
        </div>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Input' @from='BoxelInput' @to='Pret UI Input'>
      <:before>
        <BoxelInput
          @value={{this.supplier}}
          @onInput={{this.setSupplier}}
          @helperText='The name on the invoice'
          aria-label='Supplier'
        />
        <BoxelInput @placeholder='Supplier name' aria-label='Empty supplier' />
        <BoxelInput
          @value='billing@'
          @state='invalid'
          @errorMessage='Enter an email address, such as billing@example.com.'
          aria-label='Billing email'
        />
        <BoxelInput
          @value='PO-2041'
          @disabled={{true}}
          aria-label='Order number'
        />
      </:before>
      <:after>
        <Input
          @value={{this.supplier}}
          @onInput={{this.setSupplier}}
          @helperText='The name on the invoice'
          aria-label='Supplier'
        />
        <Input @placeholder='Supplier name' aria-label='Empty supplier' />
        <Input
          @value='billing@'
          @invalid={{true}}
          @errorMessage='Enter an email address, such as billing@example.com.'
          aria-label='Billing email'
        />
        <Input @value='PO-2041' @disabled={{true}} aria-label='Order number' />
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='Input group'
      @from='BoxelInputGroup'
      @to='Pret UI InputGroup'
    >
      <:before>
        <BoxelInputGroup as |Controls Accessories|>
          <Accessories.Text>$</Accessories.Text>
          <Controls.Input
            @value={{this.price}}
            @onInput={{this.setPrice}}
            aria-label='Price per kilogram'
          />
          <Accessories.Text>per kg</Accessories.Text>
        </BoxelInputGroup>
        <BoxelInputGroup
          @state='invalid'
          @errorMessage='Enter a price above 0.'
          as |Controls Accessories|
        >
          <Accessories.Text>$</Accessories.Text>
          <Controls.Input @value='-4' aria-label='Invalid price' />
        </BoxelInputGroup>
      </:before>
      <:after>
        <InputGroup as |Controls Accessories|>
          <Accessories.Text>$</Accessories.Text>
          <Controls.Input
            @value={{this.price}}
            @onInput={{this.setPrice}}
            aria-label='Price per kilogram'
          />
          <Accessories.Text>per kg</Accessories.Text>
        </InputGroup>
        <InputGroup
          @state='invalid'
          @errorMessage='Enter a price above 0.'
          as |Controls Accessories|
        >
          <Accessories.Text>$</Accessories.Text>
          <Controls.Input @value='-4' aria-label='Invalid price' />
        </InputGroup>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Select' @from='BoxelSelect' @to='Pret UI Select'>
      <:before>
        <BoxelSelect
          class='control'
          @ariaLabel='Roast'
          @options={{ROASTS}}
          @selected={{this.roastOption}}
          @onChange={{this.setRoastOption}}
          as |option|
        >{{option.label}}</BoxelSelect>
        <BoxelSelect
          class='control'
          @ariaLabel='Roast, not chosen'
          @placeholder='Choose a roast'
          @options={{ROASTS}}
          @onChange={{this.setRoastOption}}
          as |option|
        >{{option.label}}</BoxelSelect>
        <BoxelSelect
          class='control'
          @ariaLabel='Roast, disabled'
          @options={{ROASTS}}
          @selected={{this.roastOption}}
          @disabled={{true}}
          @onChange={{this.setRoastOption}}
          as |option|
        >{{option.label}}</BoxelSelect>
      </:before>
      <:after>
        <Select
          class='control'
          @label='Roast'
          @options={{ROASTS}}
          @value={{this.roast}}
          @onValueChange={{this.setRoast}}
        />
        <Select
          class='control'
          @label='Roast, not chosen'
          @placeholder='Choose a roast'
          @options={{ROASTS}}
          @value=''
          @onValueChange={{this.setRoast}}
        />
        <Select
          class='control'
          @label='Roast, disabled'
          @options={{ROASTS}}
          @value={{this.roast}}
          @disabled={{true}}
        />
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='Menu'
      @from='BoxelDropdown and Menu'
      @to='Pret UI Menu'
    >
      <:before>
        <BoxelDropdown>
          <:trigger as |bindings|>
            <BoxelButton @kind='secondary' {{bindings}}>Actions</BoxelButton>
          </:trigger>
          <:content as |dropdown|>
            <BoxelMenu
              @items={{BOXEL_MENU_ITEMS}}
              @closeMenu={{dropdown.close}}
            />
          </:content>
        </BoxelDropdown>
      </:before>
      <:after>
        <Menu @label='Actions' @items={{MENU_ITEMS}}>
          <:trigger as |_open toggle|>
            <Button
              @tone='neutral'
              @appearance='outlined'
              {{on 'click' toggle}}
            >Actions</Button>
          </:trigger>
        </Menu>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Dialog' @from='Modal' @to='Pret UI Dialog'>
      <:before>
        <BoxelButton @kind='secondary' {{on 'click' this.openModal}}>Open modal</BoxelButton>
        {{#if this.modalOpen}}
          {{! The card is a size container, which would hold the modal's fixed
            position inside the card. }}
          {{#in-element this.body insertBefore=null}}
            <Modal
              @size='small'
              @centered={{true}}
              @isOpen={{this.modalOpen}}
              @onClose={{this.closeModal}}
              aria-label='Archive supplier'
            >
              <BoxelCardContainer
                class='modal-panel'
                @displayBoundaries={{true}}
              >
                <h4>Archive this supplier?</h4>
                <p>Its orders stay in your records.</p>
                <div class='row'>
                  <BoxelButton
                    @kind='secondary'
                    {{on 'click' this.closeModal}}
                  >Cancel</BoxelButton>
                  <BoxelButton
                    @kind='primary'
                    {{on 'click' this.closeModal}}
                  >Archive supplier</BoxelButton>
                </div>
              </BoxelCardContainer>
            </Modal>
          {{/in-element}}
        {{/if}}
      </:before>
      <:after>
        <Button
          @tone='neutral'
          @appearance='outlined'
          {{on 'click' this.openDialog}}
        >Open dialog</Button>
        <Dialog @open={{this.dialogOpen}} @onClose={{this.closeDialog}}>
          <:title>Archive this supplier?</:title>
          <:default>Its orders stay in your records.</:default>
          <:footer>
            <Button
              @tone='neutral'
              @appearance='outlined'
              {{on 'click' this.closeDialog}}
            >Cancel</Button>
            <Button {{on 'click' this.closeDialog}}>Archive supplier</Button>
          </:footer>
        </Dialog>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Tabs' @from='TabbedHeader' @to='Pret UI Tabs'>
      <:before>
        <TabbedHeader
          class='full'
          @headerTitle='Harbor Roasters'
          @tabs={{TABBED_HEADER_TABS}}
          @activeTabId={{this.tab}}
          @setActiveTab={{this.setTab}}
        />
      </:before>
      <:after>
        <Tabs
          class='full'
          @label='Harbor Roasters'
          @options={{TABS}}
          @value={{this.tab}}
          @onValueChange={{this.setTab}}
        />
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='View picker'
      @from='ViewSelector'
      @to='Pret UI SegmentedControl'
    >
      <:before>
        <ViewSelector
          @items={{VIEW_ITEMS}}
          @selectedId={{this.view}}
          @onChange={{this.setView}}
        />
      </:before>
      <:after>
        <SegmentedControl
          @label='View as'
          @display='icon'
          @options={{VIEWS}}
          @value={{this.view}}
          @onValueChange={{this.setView}}
        />
        <SegmentedControl
          @label='View as, with text'
          @options={{VIEWS}}
          @value={{this.view}}
          @onValueChange={{this.setView}}
        />
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='Icon button'
      @from='ContextButton and IconButton'
      @to='Pret UI IconButton'
    >
      <:before>
        <div class='row'>
          <ContextButton @label='More options' />
          <ContextButton @label='Add' @icon='add' @variant='highlight' />
          <ContextButton
            @label='Delete'
            @icon='delete'
            @variant='destructive'
          />
          <ContextButton
            @label='Close, disabled'
            @icon='close'
            @disabled={{true}}
          />
          <BoxelIconButton
            @icon={{PencilIcon}}
            @width='16'
            @height='16'
            aria-label='Edit'
          />
        </div>
      </:before>
      <:after>
        <div class='row'>
          <IconButton
            @label='More options'
            @icon={{DotsVerticalIcon}}
            @appearance='plain'
          />
          <IconButton
            @label='Add'
            @icon={{PlusIcon}}
            @tone='primary'
            @appearance='accent'
          />
          <IconButton
            @label='Delete'
            @icon={{TrashIcon}}
            @tone='danger'
            @appearance='accent'
          />
          <IconButton
            @label='Close, disabled'
            @icon={{XIcon}}
            @disabled={{true}}
          />
          <IconButton @label='Edit' @icon={{PencilIcon}} />
        </div>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='Card container'
      @from='CardContainer'
      @to='Host CardContainer'
    >
      <:before>
        <BoxelCardContainer class='container' @displayBoundaries={{true}}>
          Ethiopia Guji, lot 14
        </BoxelCardContainer>
      </:before>
      <:after>
        <p>Looks the same. Card code that imports the boxel-ui name already gets
          host's component.</p>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='Loading'
      @from='LoadingIndicator, CircleSpinner, SkeletonPlaceholder'
      @to='Pret UI Spinner, LoadingState, Skeleton'
    >
      <:before>
        <div class='row'>
          <LoadingIndicator />
          <CircleSpinner class='spinner' />
        </div>
        <SkeletonPlaceholder class='skeleton' />
      </:before>
      <:after>
        <div class='row'>
          <Spinner aria-label='Loading orders' />
          <Spinner @size='l' aria-label='Loading suppliers' />
        </div>
        <LoadingState @label='Loading orders' />
        <Skeleton @height='1.5rem' />
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='Progress'
      @from='ProgressBar and ProgressRadial'
      @to='Pret UI ProgressBar and ProgressRadial'
    >
      <:before>
        <BoxelProgressBar
          class='full'
          @label='65%'
          @value={{65}}
          @max={{100}}
          aria-label='Lots roasted'
        />
        <BoxelProgressBar
          class='full'
          @value={{0}}
          @max={{100}}
          aria-label='Lots roasted, none yet'
        />
        <BoxelProgressRadial
          @value={{65}}
          @max={{100}}
          aria-label='Lots roasted'
        />
      </:before>
      <:after>
        <ProgressBar class='full' @label='Lots roasted' @value={{65}} />
        <ProgressBar class='full' @label='Lots roasted' @value={{0}} />
        <ProgressBar
          class='full'
          @label='Lots roasted'
          @value={{3}}
          @max={{6}}
          @count='3 / 6'
        />
        <ProgressRadial @value={{65}} aria-label='Lots roasted' />
      </:after>
    </ComponentSpecimen>

    <style scoped>
      .row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      .control {
        width: min(16rem, 100%);
      }
      .full {
        width: 100%;
      }
      .container {
        height: auto;
        padding: var(--boxel-sp);
      }
      .spinner {
        width: 1.25rem;
        height: 1.25rem;
      }
      .skeleton {
        width: 100%;
        height: 1.5rem;
      }
      .modal-panel {
        display: grid;
        gap: var(--boxel-sp-sm);
        height: auto;
        padding: var(--boxel-sp-lg);
      }
    </style>
  </template>
}

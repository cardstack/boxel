import { get } from '@ember/helper';
import { on } from '@ember/modifier';
import { guidFor } from '@ember/object/internals';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Accordion } from '@cardstack/pretui/components/accordion';
import { Avatar } from '@cardstack/pretui/components/avatar';
import { Board, type BoardSignature } from '@cardstack/pretui/components/board';
import { Button } from '@cardstack/pretui/components/button';
import { ButtonGroup } from '@cardstack/pretui/components/button-group';
import { Chip } from '@cardstack/pretui/components/chip';
import { CopyButton } from '@cardstack/pretui/components/copy-button';
import { Field } from '@cardstack/pretui/components/field';
import { Grid } from '@cardstack/pretui/components/grid';
import { Input } from '@cardstack/pretui/components/input';
import { Menu } from '@cardstack/pretui/components/menu';
import { MultiSelect } from '@cardstack/pretui/components/multi-select';
import { SplitPanes } from '@cardstack/pretui/components/split-panes';
import { Tooltip } from '@cardstack/pretui/components/tooltip';
import { eq } from '@cardstack/pretui/helpers';

import { ComponentSpecimen } from './specimens';

type BoardColumns = BoardSignature['Args']['columns'];
type BoardPlacements = BoardSignature['Args']['placements'];

const ORIGINS = [
  { value: 'ethiopia', label: 'Ethiopia' },
  { value: 'colombia', label: 'Colombia' },
  { value: 'guatemala', label: 'Guatemala' },
  { value: 'kenya', label: 'Kenya' },
];
const SORTS = ['Newest first', 'Oldest first', 'Name'];
const LOTS = ['Ethiopia Guji', 'Colombia Huila', 'Guatemala Antigua'];

const BOARD_COLUMNS: BoardColumns = [
  {
    key: 'green',
    label: 'Green',
    color: '#0f766e',
    wipLimit: null,
    collapsed: false,
    sortOrder: 1,
  },
  {
    key: 'roasting',
    label: 'Roasting',
    color: '#b45309',
    wipLimit: 1,
    collapsed: false,
    sortOrder: 2,
  },
  {
    key: 'shipped',
    label: 'Shipped',
    color: '#6638ff',
    wipLimit: null,
    collapsed: false,
    sortOrder: 3,
  },
];

export class PretuiOnlySpecimens extends GlimmerComponent {
  @tracked private origins = ['ethiopia', 'kenya'];
  @tracked private noOrigins: string[] = [];
  @tracked private sort = 'Newest first';
  @tracked private openItem: string | null = 'storage';
  @tracked private placements: BoardPlacements = [
    { index: 0, columnId: 'green', sortOrder: 1 },
    { index: 1, columnId: 'green', sortOrder: 2 },
    { index: 2, columnId: 'roasting', sortOrder: 1 },
  ];

  private guid = guidFor(this);

  private get sortItems() {
    return SORTS.map((label) => ({
      kind: 'radio' as const,
      group: 'sort',
      label,
      checked: label === this.sort,
      onSelect: () => {
        this.sort = label;
      },
    }));
  }

  private setOrigins = (origins: string[]) => {
    this.origins = origins;
  };
  private setNoOrigins = (origins: string[]) => {
    this.noOrigins = origins;
  };
  private setPlacements = (placements: BoardPlacements) => {
    this.placements = placements;
  };
  private toggleStorage = () => {
    this.openItem = this.openItem === 'storage' ? null : 'storage';
  };
  private toggleShipping = () => {
    this.openItem = this.openItem === 'shipping' ? null : 'shipping';
  };

  <template>
    <ComponentSpecimen @label='Button group' @to='Pret UI ButtonGroup'>
      <:after>
        <ButtonGroup
          @label='Order actions'
          @tone='neutral'
          @appearance='outlined'
        >
          <Button>Receive</Button>
          <Button>Split</Button>
          <Button>Cancel</Button>
        </ButtonGroup>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Multi-select' @to='Pret UI MultiSelect'>
      <:after>
        <MultiSelect
          class='control'
          @label='Origins'
          @options={{ORIGINS}}
          @value={{this.origins}}
          @onValueChange={{this.setOrigins}}
        />
        <MultiSelect
          class='control'
          @label='Origins, none chosen'
          @placeholder='Choose origins'
          @options={{ORIGINS}}
          @value={{this.noOrigins}}
          @onValueChange={{this.setNoOrigins}}
        />
        <MultiSelect
          class='control'
          @label='Origins, disabled'
          @options={{ORIGINS}}
          @value={{this.origins}}
          @disabled={{true}}
        />
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen
      @label='Sort'
      @to='Pret UI Menu with radio items. Pret UI has no sort component, and Select is the other option.'
    >
      <:after>
        <Menu @label='Sort by' @items={{this.sortItems}}>
          <:trigger as |_open toggle|>
            <Button
              @tone='neutral'
              @appearance='outlined'
              {{on 'click' toggle}}
            >Sort: {{this.sort}}</Button>
          </:trigger>
        </Menu>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Tooltip' @to='Pret UI Tooltip'>
      <:after>
        <div class='row'>
          <Tooltip @content='Adds the lot to the next roast'>
            <Button @tone='neutral' @appearance='outlined'>Above</Button>
          </Tooltip>
          <Tooltip @content='Adds the lot to the next roast' @side='right'>
            <Button @tone='neutral' @appearance='outlined'>Right</Button>
          </Tooltip>
        </div>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Field' @to='Pret UI Field'>
      <:after>
        <Field
          class='control'
          @label='Lot name'
          @hint='Shown on the bag'
          @required={{true}}
          as |controlId describedBy|
        >
          <Input
            id={{controlId}}
            aria-describedby={{describedBy}}
            required
            @value='Ethiopia Guji, lot 14'
          />
        </Field>
        <Field
          class='control'
          @label='Bags'
          @error='Enter a whole number'
          as |controlId describedBy|
        >
          <Input
            id={{controlId}}
            aria-describedby={{describedBy}}
            @value='12.5'
            @invalid={{true}}
          />
        </Field>
        <Field
          class='full'
          @label='Supplier'
          @orientation='horizontal'
          as |controlId|
        >
          <Input id={{controlId}} @value='Finca La Esperanza' />
        </Field>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Accordion' @to='Pret UI Accordion'>
      <:after>
        <Accordion class='full' @displayContainer={{true}} as |A|>
          <A.Item
            @id='{{this.guid}}-storage'
            @isOpen={{eq this.openItem 'storage'}}
            @onClick={{this.toggleStorage}}
          >
            <:title>Storage</:title>
            <:content>Keep green coffee between 15 and 20 °C.</:content>
          </A.Item>
          <A.Item
            @id='{{this.guid}}-shipping'
            @isOpen={{eq this.openItem 'shipping'}}
            @onClick={{this.toggleShipping}}
          >
            <:title>Shipping</:title>
            <:content>Orders leave on Tuesdays and Fridays.</:content>
          </A.Item>
          <A.Item
            @id='{{this.guid}}-returns'
            @isOpen={{false}}
            @disabled={{true}}
          >
            <:title>Returns (disabled)</:title>
            <:content>Not open yet.</:content>
          </A.Item>
        </Accordion>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Split panes' @to='Pret UI SplitPanes'>
      <:after>
        <div class='panes'>
          <SplitPanes as |Panel Handle|>
            <Panel @defaultSize={{35}}>
              <div class='pane'>Lots</div>
            </Panel>
            <Handle />
            <Panel @defaultSize={{65}}>
              <div class='pane'>Lot details</div>
            </Panel>
          </SplitPanes>
        </div>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Grid' @to='Pret UI Grid, as a grid and a list'>
      <:after>
        <Grid class='full' @items={{LOTS}} @size='small-tile' as |lot Cell|>
          <Cell><div class='tile'>{{lot}}</div></Cell>
        </Grid>
        <Grid
          class='full'
          @items={{LOTS}}
          @size='single-strip'
          @viewFormat='list'
          as |lot Cell|
        >
          <Cell><div class='tile'>{{lot}}</div></Cell>
        </Grid>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Chip' @to='Pret UI Chip'>
      <:after>
        <div class='row'>
          <Chip @label='Washed' />
          <Chip @label='In stock' @tone='success' @dot={{true}} />
          <Chip @label='Low stock' @tone='warning' @appearance='soft' />
          <Chip @label='Sold out' @tone='danger' @appearance='plain' />
        </div>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Avatar' @to='Pret UI Avatar'>
      <:after>
        <div class='row'>
          <Avatar @name='Harbor Roasters' />
          <Avatar @name='Harbor Roasters' @size={{40}} />
          <Avatar @name='Harbor Roasters' @size={{40}} @shape='rounded' />
        </div>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Copy button' @to='Pret UI CopyButton'>
      <:after>
        <div class='row'>
          <CopyButton @text='LOT-0014' @label='Copy lot number' />
          <CopyButton
            @text='LOT-0014'
            @label='Copy lot number, disabled'
            @disabled={{true}}
          />
        </div>
      </:after>
    </ComponentSpecimen>

    <ComponentSpecimen @label='Kanban board' @to='Pret UI Board'>
      <:after>
        <div class='board'>
          <Board
            @boardLabel='Roast schedule'
            @cardSize='double-strip'
            @columns={{BOARD_COLUMNS}}
            @placements={{this.placements}}
            @onChange={{this.setPlacements}}
          >
            <:card as |placement|>
              <div class='tile'>{{get LOTS placement.index}}</div>
            </:card>
            <:ghost as |index|>
              <div class='tile'>{{get LOTS index}}</div>
            </:ghost>
          </Board>
        </div>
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
        width: min(20rem, 100%);
      }
      .full {
        width: 100%;
      }
      .panes {
        width: 100%;
        height: 10rem;
        overflow: hidden;
        border: 1px solid var(--border);
        border-radius: var(--radius);
      }
      .pane {
        height: 100%;
        padding: var(--boxel-sp);
      }
      .board {
        width: 100%;
        height: 24rem;
      }
      .tile {
        height: 100%;
        padding: var(--boxel-sp-xs);
        overflow: hidden;
        background-color: var(--card);
        color: var(--card-foreground);
        border: 1px solid var(--border);
        border-radius: var(--radius);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .board .tile {
        border: 0;
      }
    </style>
  </template>
}

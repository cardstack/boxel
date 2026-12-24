import { action } from '@ember/object';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import { tracked } from '@glimmer/tracking';

import { Switch } from '@cardstack/pretui/components/switch';
import { cn, eq, not } from '@cardstack/pretui/helpers';
import { consume } from 'ember-provide-consume-context';

import {
  BoxelDropdown,
  Menu,
  Pill,
  LoadingIndicator,
} from '@cardstack/boxel-ui/components';

import { MenuItem } from '@cardstack/boxel-ui/helpers';

import { type getCard, GetCardContextName } from '@cardstack/runtime-common';

import ContextButton from '@cardstack/host/components/context-button';
import RealmIcon from '@cardstack/host/components/realm-icon';

import RealmURLTooltip from '@cardstack/host/components/realm-url-tooltip';
import consumeContext from '@cardstack/host/helpers/consume-context';
import {
  isMarkdownSkillId,
  skillName,
  skillPath,
  skillReadType,
} from '@cardstack/host/lib/skill-tools';
import type { RoomSkill } from '@cardstack/host/resources/room';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import { UNKNOWN_REALM_NAME } from '@cardstack/host/services/realm';
import type StoreService from '@cardstack/host/services/store';
import type ToolService from '@cardstack/host/services/tool-service';
import ShowCardTool from '@cardstack/host/tools/show-card';

interface SkillToggleSignature {
  Element: HTMLDivElement | HTMLButtonElement;
  Args: {
    cardId: string;
    skills: RoomSkill[];
    urlForRealmLookup: string;
    isAutoAttachedCard?: boolean;
    onToggle: () => void;
    isEnabled?: boolean;
  };
}

export default class SkillToggle extends Component<SkillToggleSignature> {
  @consume(GetCardContextName) declare private getCard: getCard;
  @service declare private realm: RealmService;
  @service declare private store: StoreService;
  @service declare private toolService: ToolService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @tracked private cardResource: ReturnType<getCard> | undefined;

  private get isMarkdownSkill(): boolean {
    return isMarkdownSkillId(this.args.cardId);
  }

  private makeCardResource = () => {
    this.cardResource = this.getCard(this, () => this.args.cardId, {
      type: skillReadType(this.args.cardId),
    });
  };

  private get card() {
    return this.cardResource?.card;
  }

  // True when the skill's source can no longer be loaded — for example a
  // room enabled a skill card that has since been deleted or renamed. The
  // pill still renders so the user can see the reference and turn it off.
  // The error wins over `card`, which keeps returning the last loaded
  // instance after the source goes away.
  private get isUnavailable(): boolean {
    return Boolean(this.cardResource?.cardError);
  }

  private get displayTitle(): string {
    return skillName(this.store, this.args.cardId);
  }

  // Unavailable skills of the same name are told apart by their realm's name,
  // by path when that is unknown or shared too, or else by id.
  private get unavailableName(): string {
    let name = this.displayTitle;
    let { cardId, skills } = this.args;
    let namesakes = skills.filter(
      ({ cardId: id }) =>
        id !== cardId &&
        this.store.peekError(id, { type: skillReadType(id) }) &&
        skillName(this.store, id) === name,
    );
    if (!namesakes.length) {
      return name;
    }
    let realmNames = namesakes.map((s) => this.realm.info(s.cardId).name);
    let realmName = this.realm.info(cardId).name;
    if (realmName !== UNKNOWN_REALM_NAME && !realmNames.includes(realmName)) {
      return `${name} in ${realmName}`;
    }
    let path = skillPath(cardId);
    let isShared = namesakes.some((s) => skillPath(s.cardId) === path);
    return `${name} in ${isShared ? cardId : path}`;
  }

  private get isCreating() {
    return this.card && !this.card.id;
  }

  private get menuItems(): MenuItem[] {
    return [
      new MenuItem({
        label: this.isMarkdownSkill ? 'Open Skill File' : 'Open Skill Card',
        action: this.openSkill,
      }),
    ];
  }

  @action
  private async openSkill() {
    if (this.isMarkdownSkill) {
      await this.openSkillFile();
    } else {
      await this.openSkillCard();
    }
  }

  private async openSkillCard() {
    let showCardCommand = new ShowCardTool(this.toolService.toolContext);
    await showCardCommand.execute({
      cardId: this.args.cardId,
    });
  }

  // A skill markdown file is not a card, so `ShowCardTool` can't open it.
  // Open it the way any file opens: a file stack item in interact mode, or by
  // pointing the code editor at it in code mode.
  private async openSkillFile() {
    let { operatorModeStateService: om } = this;
    if (om.state?.submode === 'code') {
      await om.updateCodePath(new URL(this.args.cardId));
      return;
    }
    let newStackIndex = Math.min(om.numberOfStacks(), 1);
    let newStackItem = om.createStackItem(
      this.args.cardId,
      newStackIndex,
      'isolated',
      undefined,
      'file',
    );
    om.addItemToStack(newStackItem);
  }

  <template>
    {{consumeContext this.makeCardResource}}
    {{#if this.isUnavailable}}
      <div class='toggle-and-realm-icon'>
        <Pill
          class='skill-toggle skill-toggle--unavailable'
          data-test-skill-unavailable={{@cardId}}
          ...attributes
        >
          <:default>
            <div class='pill-content'>
              <div
                class={{cn
                  'card-content'
                  wraps=(not (eq this.unavailableName this.displayTitle))
                }}
                title={{@cardId}}
              >
                <span class='unavailable-name'>{{this.unavailableName}}</span>
                <span class='unavailable-note'>(unavailable)</span>
              </div>
            </div>
          </:default>
        </Pill>
        <Switch
          class='toggle'
          @checked={{Boolean @isEnabled}}
          @onCheckedChange={{@onToggle}}
          @label='{{this.unavailableName}} (unavailable)'
          data-test-skill-toggle='{{@cardId}}-{{if @isEnabled "on" "off"}}'
        />
      </div>
    {{else if this.card}}
      {{#if this.isCreating}}
        <LoadingIndicator />
      {{else}}
        <div class='toggle-and-realm-icon'>
          <RealmURLTooltip @urlInRealm={{@urlForRealmLookup}}>
            <RealmIcon @realmInfo={{this.realm.info @urlForRealmLookup}} />
          </RealmURLTooltip>
          <Pill
            class='skill-toggle'
            data-test-attached-card={{@cardId}}
            data-test-autoattached-card={{@isAutoAttachedCard}}
            ...attributes
          >
            <:default>
              <div class='pill-content'>
                <div class='card-content' title={{this.displayTitle}}>
                  {{this.displayTitle}}
                </div>
              </div>
            </:default>
            <:iconRight>
              <BoxelDropdown class='skill-dropdown'>
                <:trigger as |bindings|>
                  <ContextButton
                    class='skill-dropdown__trigger'
                    @size='extra-small'
                    @label='Skill options'
                    @icon='context-menu-vertical'
                    data-test-skill-options-button={{@cardId}}
                    {{bindings}}
                  />
                </:trigger>
                <:content as |dd|>
                  <Menu
                    class='skill-dropdown__menu'
                    @items={{this.menuItems}}
                    @closeMenu={{dd.close}}
                  />
                </:content>
              </BoxelDropdown>
            </:iconRight>
          </Pill>
          <Switch
            class='toggle'
            @checked={{Boolean @isEnabled}}
            @onCheckedChange={{@onToggle}}
            @label={{this.displayTitle}}
            data-test-skill-toggle='{{@cardId}}-{{if @isEnabled "on" "off"}}'
          />
        </div>
      {{/if}}
    {{/if}}
    <style scoped>
      .toggle-and-realm-icon {
        width: 100%;
        display: inline-grid;
        grid-template-columns: auto minmax(0, 1fr) auto;
        align-items: center;
        gap: var(--boxel-sp-4xs);
      }

      .skill-toggle {
        --pill-padding: 0 var(--boxel-sp-xxxs) 0 var(--boxel-sp-xs);
        --pill-gap: var(--boxel-sp-xxxs);
        --pill-icon-size: 18px;
        --boxel-realm-icon-size: var(--pill-icon-size);
        display: inline-grid;
        grid-template-columns: minmax(0, 1fr) auto;
        border: 1px solid var(--boxel-400);
        --boxel-pill-border-radius: var(--round-row, 8px);
        height: var(--pill-height, 1.875rem);
        overflow: hidden;
      }
      .skill-toggle--unavailable {
        /* no realm icon in this row: the pill takes that column too */
        grid-column: 1 / 3;
        grid-template-columns: minmax(0, 1fr);
        height: auto;
        min-height: var(--pill-height, 1.875rem);
        border-style: dashed;
        color: var(--boxel-500);
        font-style: italic;
      }
      .is-autoattached {
        border-style: dashed;
      }
      .card-content {
        max-width: 100%;
        min-width: 0;
        max-height: 100%;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      /* only the name truncates, so "(unavailable)" always shows */
      .skill-toggle--unavailable .card-content {
        display: flex;
        gap: 0.5ch;
      }
      .unavailable-name {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      /* what tells namesakes apart comes last, so it can't be cut off */
      .skill-toggle--unavailable .wraps {
        display: block;
        white-space: normal;
        overflow-wrap: anywhere;
      }
      .unavailable-note {
        flex: none;
      }
      .toggle {
        margin-left: var(--boxel-sp-xxxs);
      }
    </style>
  </template>
}

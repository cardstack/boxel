import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import Component from '@glimmer/component';

import { tracked } from '@glimmer/tracking';

import PuzzleIcon from '@cardstack/boxel-icons/puzzle';
import { restartableTask } from 'ember-concurrency';

import pluralize from 'pluralize';

import { Button } from '@cardstack/boxel-ui/components';

import { baseRRI, skillCardRef } from '@cardstack/runtime-common';
import { chooseCard, chooseFile } from '@cardstack/runtime-common';

import SkillToggle from '@cardstack/host/components/ai-assistant/skill-menu/skill-toggle';
import PillMenu from '@cardstack/host/components/pill-menu';

import type { RoomSkill } from '@cardstack/host/resources/room';

import type { FileDef } from '@cardstack/base/file-api';

// A skill expressed as a markdown file is a `MarkdownDef` whose frontmatter
// declares `boxel.kind: skill`. The file chooser is scoped to exactly those.
const markdownDefRef = {
  module: baseRRI('markdown-file-def'),
  name: 'MarkdownDef',
};

interface Signature {
  Element: HTMLDivElement | HTMLButtonElement;
  Args: {
    /** see PillMenu's `anchorY` */
    anchorY?: 'top' | 'bottom';
    skills: RoomSkill[];
    onExpand?: () => void;
    onCollapse?: () => void;
    onChooseCard?: (cardId: string) => Promise<unknown>;
    // Parallel to onChooseCard: attaches a skill expressed as a markdown file.
    onChooseSkillMarkdown?: (skillId: string) => Promise<unknown>;
    onUpdateSkillIsActive?: (isActive: boolean, skillCardId: string) => void;
  };
}

export default class AiAssistantSkillMenu extends Component<Signature> {
  <template>
    <PillMenu
      class='skill-menu'
      @anchorY={{@anchorY}}
      @onExpand={{fn this.setExpanded true}}
      @onCollapse={{fn this.setExpanded false}}
      title={{if this.isExpanded undefined this.headerText}}
      data-collapsed={{unless this.isExpanded 'true'}}
      ...attributes
    >
      <:headerIcon>
        {{! Skills load as the assistant needs them, so the count is no
            longer worth a label: closed, the menu is an icon, and the count
            is its name and tooltip. }}
        {{#unless this.isExpanded}}
          <PuzzleIcon class='skills-icon' width='14' height='14' />
          {{! the count beside the icon; its name is the hidden text below }}
          <span class='skills-count' aria-hidden='true'>
            {{this.activeSkills.length}}
          </span>
        {{/unless}}
      </:headerIcon>
      <:headerDetail>
        <span
          class='skills-length boxel-ellipsize
            {{unless this.isExpanded "skills-length--hidden"}}'
          data-test-active-skills-count
        >{{this.headerText}}</span>
      </:headerDetail>
      <:content>
        <ul class='skill-list'>
          {{#each @skills key='cardId' as |skill|}}
            <li>
              <SkillToggle
                @cardId={{skill.cardId}}
                @skills={{@skills}}
                @onToggle={{fn this.toggleSkill skill}}
                @isEnabled={{skill.isActive}}
                @urlForRealmLookup={{this.urlForRealmLookup skill}}
                data-test-pill-menu-item={{skill.cardId}}
              />
            </li>
          {{/each}}
        </ul>
      </:content>
      <:contentActions>
        <Button
          class='attach-button'
          @kind='secondary'
          @size='extra-small'
          @pill={{true}}
          {{on 'click' this.attachSkillCard}}
          @disabled={{this.doAttachSkillCard.isRunning}}
          @loading={{this.isAttachingSkill}}
          data-test-pill-menu-add-button
        >
          {{#if this.isAttachingSkill}}
            Adding Skill
          {{else}}
            Choose a Skill to Add
          {{/if}}
        </Button>
        <Button
          class='attach-button'
          @kind='secondary'
          @size='extra-small'
          @pill={{true}}
          {{on 'click' this.attachSkillMarkdown}}
          @disabled={{this.doAttachSkillMarkdown.isRunning}}
          @loading={{this.isAttachingSkillMarkdown}}
          data-test-pill-menu-add-markdown-button
        >
          {{#if this.isAttachingSkillMarkdown}}
            Adding Skill
          {{else}}
            Choose a Skill File to Add
          {{/if}}
        </Button>
      </:contentActions>
    </PillMenu>
    <style scoped>
      .skill-menu {
        background-color: transparent;
        box-shadow: none;
      }
      .skills-length {
        min-width: 0;
      }
      /* closed, the count stays the button's accessible name, unseen */
      .skills-count {
        font-size: var(--type-ui, 12.5px);
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        color: var(--boxel-dark);
      }
      .skills-length--hidden {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
      }
      .skills-icon {
        flex: none;
      }
      .skill-menu[data-collapsed] :deep(.minimized-arrow) {
        display: none;
      }
      .skill-list {
        display: grid;
        gap: var(--step-4, 4px);
        list-style-type: none;
        padding: 0;
        margin: 0;
      }

      .skill-list :deep(.card-content) {
        max-width: initial;
        font-family: var(--boxel-font-family);
        font-size: var(--type-ui, 12.5px);
        line-height: var(--leading-ui, 18px);
        font-weight: 600;
      }
      .attach-button {
        --boxel-button-font: 600 var(--type-ui, 12.5px) /
          var(--leading-ui, 18px) var(--boxel-font-family);
        --boxel-button-padding: var(--boxel-sp-5xs) var(--boxel-sp-sm);
        --boxel-button-disabled-background: none;
        --boxel-button-disabled-opacity: 1;

        justify-content: flex-start;
        text-wrap: balance;
      }
      .attach-button > :deep(svg > path) {
        stroke: none;
      }
    </style>
  </template>

  @tracked private isExpanded = false;
  @tracked private isAttachingSkill = false;
  @tracked private isAttachingSkillMarkdown = false;

  private urlForRealmLookup(skill: RoomSkill) {
    return skill.fileDef.sourceUrl;
  }

  @action
  private setExpanded(isExpanded: boolean) {
    this.isExpanded = isExpanded;
    if (isExpanded) {
      this.args.onExpand?.();
    } else {
      this.args.onCollapse?.();
    }
  }

  private get headerText() {
    if (this.isExpanded) {
      return `Skills: ${this.activeSkills.length} of ${this.args.skills.length} active`;
    }
    return `${this.activeSkills.length} ${pluralize(
      'Skills',
      this.activeSkills.length,
    )}`;
  }

  private get activeSkills() {
    return this.args.skills?.filter((skill) => skill.isActive) ?? [];
  }

  @action
  private attachSkillCard() {
    this.doAttachSkillCard.perform();
  }

  private doAttachSkillCard = restartableTask(async () => {
    let selectedCardIds =
      this.args.skills?.map((skill: RoomSkill) => ({
        not: { eq: { id: skill.cardId } },
      })) ?? [];
    // query for only displaying skill cards that are not already selected
    let query = {
      filter: {
        every: [{ type: skillCardRef }, ...selectedCardIds],
      },
    };
    let cardId = await chooseCard(query);
    if (cardId) {
      try {
        this.isAttachingSkill = true;
        await this.args.onChooseCard?.(cardId);
      } finally {
        this.isAttachingSkill = false;
      }
    }
  });

  @action
  private attachSkillMarkdown() {
    this.doAttachSkillMarkdown.perform();
  }

  // Parallel to doAttachSkillCard: pick a skill markdown file (a MarkdownDef
  // with `boxel.kind: skill`) rather than a Skill card. The file chooser is
  // scoped to skill markdown via the indexed `kind` field.
  private doAttachSkillMarkdown = restartableTask(async () => {
    let file = await chooseFile<FileDef>({
      fileType: markdownDefRef,
      fileTypeName: 'Skill',
      fileFieldFilter: { kind: 'skill' },
    });
    if (file?.sourceUrl) {
      try {
        this.isAttachingSkillMarkdown = true;
        await this.args.onChooseSkillMarkdown?.(file.sourceUrl);
      } finally {
        this.isAttachingSkillMarkdown = false;
      }
    }
  });

  @action
  private toggleSkill(skill: RoomSkill) {
    this.args.onUpdateSkillIsActive?.(!skill.isActive, skill.fileDef.sourceUrl);
  }
}

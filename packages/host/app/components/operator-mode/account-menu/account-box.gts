import { service } from '@ember/service';
import Component from '@glimmer/component';

import { Avatar } from '@cardstack/pretui/components/avatar';
import { CopyButton } from '@cardstack/pretui/components/copy-button';

import type MatrixService from '@cardstack/host/services/matrix-service';

// The signed-in account at the top of the account menu: its avatar, display
// name and Boxel id, which a copy button beside it, shown on hover or focus,
// copies. Whatever belongs to the account, such as its plan and credit, goes
// in the box beneath.

interface Signature {
  Blocks: { default: [] };
}

export default class AccountBox extends Component<Signature> {
  <template>
    <section
      class='account-box'
      aria-label='Signed in as {{this.name}}'
      data-test-account-box
    >
      <div class='identity'>
        <Avatar @name={{this.name}} @size={{48}} />
        <div class='names'>
          <div class='name' data-test-account-box-name>{{this.name}}</div>
          <div class='id-line'>
            <span class='id' data-test-account-box-id>{{this.userId}}</span>
            <CopyButton
              class='copy'
              @text={{this.userId}}
              @label='Copy Boxel ID'
              @appearance='plain'
              @size='xs'
              data-test-account-box-copy
            />
          </div>
        </div>
      </div>
      {{yield}}
    </section>

    <style scoped>
      .account-box {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-sm);
        padding: var(--boxel-sp-sm);
        border-radius: var(--boxel-border-radius-lg);
        background-color: color-mix(
          in oklch,
          var(--boxel-light) 4%,
          transparent
        );
      }
      .identity {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-sm);
        min-width: 0;
      }
      .names {
        display: flex;
        flex-direction: column;
        min-width: 0;
      }
      .name {
        font-size: var(--boxel-font-size);
        font-weight: 700;
        overflow-wrap: break-word;
      }
      .id-line {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-5xs);
        min-width: 0;
      }
      .id {
        min-width: 0;
        font-size: var(--boxel-font-size-xs);
        color: var(--muted-foreground);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      /* Shown while the id is hovered or focused, and while it says the id
         was copied. Any focus shows it, since opening the menu with a click
         focuses it first. */
      .copy {
        flex: none;
        margin-block: -0.25rem;
        color: var(--muted-foreground);
        opacity: 0;
      }
      .id-line:hover .copy,
      .copy:focus,
      .copy[data-state] {
        opacity: 1;
      }
      /* A touch screen has no hover to reveal it. */
      @media (hover: none) {
        .copy {
          opacity: 1;
        }
      }
    </style>
  </template>

  @service declare private matrixService: MatrixService;

  private get userId() {
    return this.matrixService.userId ?? '';
  }

  private get name() {
    return this.matrixService.profile.displayName || this.userId;
  }
}

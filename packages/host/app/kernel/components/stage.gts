import { service } from '@ember/service';
import Component from '@glimmer/component';

import { eq } from '@cardstack/pretui/helpers';

import KernelCardView from './card-view';

import type KernelStack from '../services/kernel-stack';

interface Signature {
  Element: HTMLElement;
}

// The kernel's one root, mounted once: a view per screen on the stack. Every
// screen stays rendered and only the top one shows, so Back is instant and a
// card under the top keeps its state.
export default class KernelStage extends Component<Signature> {
  @service('kernel-stack') declare private stack: KernelStack;

  <template>
    <div class='kernel-stage' data-test-kernel-stage ...attributes>
      {{#each this.stack.screens as |screen index|}}
        <KernelCardView @screen={{screen}} @isTop={{eq index this.topIndex}} />
      {{/each}}
    </div>

    <style scoped>
      .kernel-stage {
        box-sizing: border-box;
        height: 100%;
        padding: var(--boxel-sp);
        background-color: var(--background);
        color: var(--foreground);
      }
    </style>
  </template>

  private get topIndex() {
    return this.stack.depth - 1;
  }
}

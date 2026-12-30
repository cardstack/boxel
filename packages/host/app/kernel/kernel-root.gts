import { service } from '@ember/service';
import Component from '@glimmer/component';

import KernelStage from './components/stage';
import { isKernelFormat, kernelFormats, type KernelFormat } from './formats';

import type KernelStack from './services/kernel-stack';

interface Signature {
  Args: {
    cardURL: string | undefined;
    format: string | undefined;
  };
}

// The kernel's root: opens the one card the page names on the kernel's
// screen stack, in the format the page names, and renders the stack.
export default class KernelRoot extends Component<Signature> {
  @service('kernel-stack') declare private stack: KernelStack;

  constructor(owner: unknown, args: Signature['Args']) {
    super(owner as any, args);
    if (this.args.cardURL && !this.formatError) {
      this.stack.open(this.args.cardURL, this.format);
    }
  }

  private get format(): KernelFormat {
    let { format } = this.args;
    return isKernelFormat(format) ? format : 'isolated';
  }

  private get formatError(): string | undefined {
    let { format } = this.args;
    if (format === undefined || isKernelFormat(format)) {
      return undefined;
    }
    return `Unknown format "${format}". Use one of: ${kernelFormats.join(', ')}.`;
  }

  <template>
    <main class='kernel' data-test-kernel>
      {{#if this.formatError}}
        <p class='kernel-message' role='alert' data-test-kernel-error>
          {{this.formatError}}
        </p>
      {{else if @cardURL}}
        <KernelStage />
      {{else}}
        <p class='kernel-message' data-test-kernel-no-card>
          Name a card to show: kernel.html?card=&lt;card
          URL&gt;&amp;format=&lt;format&gt;
        </p>
      {{/if}}
    </main>
    <style scoped>
      .kernel {
        height: 100%;
      }
      /* The kernel's root sits outside any CardContainer, so nothing else
         zeroes a paragraph's margins. */
      .kernel-message {
        margin: 0;
        padding: var(--boxel-sp);
        color: var(--muted-foreground);
        font: var(--boxel-font-sm);
      }
    </style>
  </template>
}

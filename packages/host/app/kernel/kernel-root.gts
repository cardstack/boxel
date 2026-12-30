import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { eq } from '@cardstack/pretui/helpers';

import { rri } from '@cardstack/runtime-common';

import CardRenderer from '@cardstack/host/components/card-renderer';
import type CardService from '@cardstack/host/services/card-service';

import type { CardDef, Format } from '@cardstack/base/card-api';

// The formats the kernel renders a card in. `isolated` is the default when
// the page names none.
export const kernelFormats = [
  'fitted',
  'embedded',
  'isolated',
  'edit',
] as const;
export type KernelFormat = (typeof kernelFormats)[number] & Format;

export function isKernelFormat(value: unknown): value is KernelFormat {
  return (kernelFormats as readonly unknown[]).includes(value);
}

// A failed read's message carries the server's whole response body, so the
// page names the cause from the status instead.
function loadErrorMessage(e: unknown): string {
  let status = (e as { status?: unknown } | undefined)?.status;
  if (status === 404) {
    return 'There is no card at this URL. Check that the card URL is right.';
  }
  if (status === 401 || status === 403) {
    return "This card's realm is not public, so the kernel cannot read it. Use a card from a public realm.";
  }
  if (typeof status === 'number') {
    return `The realm server answered ${status}. Try again, or check the card URL.`;
  }
  return 'Check that the card URL is right and that its realm server is running.';
}

interface Signature {
  Args: {
    cardURL: string | undefined;
    format: string | undefined;
  };
}

// The kernel's root: loads the one card the page names and renders it with
// the Boxel app's own CardRenderer, in the format the page names.
export default class KernelRoot extends Component<Signature> {
  @service declare private cardService: CardService;

  @tracked private card: CardDef | undefined;
  @tracked private error: string | undefined;

  constructor(owner: unknown, args: Signature['Args']) {
    super(owner as any, args);
    if (this.args.cardURL && !this.formatError) {
      this.load(this.args.cardURL);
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

  private async load(cardURL: string) {
    try {
      let doc = await this.cardService.fetchJSON(cardURL);
      if (!doc || !('data' in doc) || Array.isArray(doc.data)) {
        throw new Error(`${cardURL} did not return a card`);
      }
      let api = await this.cardService.getAPI();
      this.card = (await api.createFromSerialized(
        doc.data,
        doc,
        rri(doc.data.id ?? cardURL),
      )) as CardDef;
    } catch (e: unknown) {
      this.error = loadErrorMessage(e);
    }
  }

  <template>
    <main class='kernel' data-test-kernel>
      {{#if this.formatError}}
        <p class='kernel-message' role='alert' data-test-kernel-error>
          {{this.formatError}}
        </p>
      {{else if this.card}}
        {{#if (eq this.format 'fitted')}}
          <div class='kernel-fitted' data-test-kernel-fitted>
            <CardRenderer @card={{this.card}} @format={{this.format}} />
          </div>
        {{else}}
          <CardRenderer @card={{this.card}} @format={{this.format}} />
        {{/if}}
      {{else if this.error}}
        <p class='kernel-message' role='alert' data-test-kernel-error>
          The card could not be loaded.
          {{this.error}}
        </p>
      {{else if @cardURL}}
        <p class='kernel-message' role='status' data-test-kernel-loading>
          Loading the card…
        </p>
      {{else}}
        <p class='kernel-message' data-test-kernel-no-card>
          Name a card to show: kernel.html?card=&lt;card
          URL&gt;&amp;format=&lt;format&gt;
        </p>
      {{/if}}
    </main>
    <style scoped>
      .kernel {
        /* A fitted card fills the box it is given, so the kernel gives it the
           size of a typical fitted tile. */
        --_kernel-fitted-w: 15.625rem;
        --_kernel-fitted-h: 10.625rem;
        padding: var(--boxel-sp);
      }
      /* The kernel's root sits outside any CardContainer, so nothing else
         zeroes a paragraph's margins. */
      .kernel-message {
        margin: 0;
        color: var(--muted-foreground);
        font: var(--boxel-font-sm);
      }
      .kernel-fitted {
        width: var(--_kernel-fitted-w);
        height: var(--_kernel-fitted-h);
      }
    </style>
  </template>
}

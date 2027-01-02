import Helper from '@ember/component/helper';
import { cancel, scheduleOnce } from '@ember/runloop';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { gt } from '@cardstack/pretui/helpers';
import { modifier } from 'ember-modifier';
import { provide } from 'ember-provide-consume-context';

import { CardCrudFunctionsContextName } from '@cardstack/runtime-common';

import HostModeBreadcrumbs from './breadcrumbs';
import HostModeCard from './card';
import HostModeStack from './stack';

import type { ViewCardFn, CardCrudFunctions } from '@cardstack/base/card-api';

interface Signature {
  Element: HTMLElement;
  Args: {
    primaryCardId: string | null;
    stackItemCardIds: string[];
    removeCardFromStack: (cardId: string) => void;
    viewCard: ViewCardFn;
  };
}

// Same width as the operator-mode phone breakpoint.
const NARROW_WIDTH_REM = 30;

export default class HostModeContent extends Component<Signature> {
  // Measured on this element rather than the viewport, so a narrow
  // host-submode panel gets the phone layout too. A CSS container would do
  // the same, but its containment would trap cards' position: fixed overlays.
  @tracked private isNarrow = false;

  private observeWidth = modifier((element: HTMLElement) => {
    // Layout width, not the bounding rect: a scaled ancestor (the test
    // harness is one) would otherwise move the breakpoint.
    let measure = () => {
      let rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      let isNarrow = element.offsetWidth <= NARROW_WIDTH_REM * rem;
      if (isNarrow !== this.isNarrow) {
        this.isNarrow = isNarrow;
      }
    };
    // Measured once right after the first render too, so a phone doesn't
    // briefly get the desktop stack before the first resize notification.
    let initial = scheduleOnce('afterRender', this, measure);
    let observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(element);
    return () => {
      cancel(initial);
      observer?.disconnect();
    };
  });

  get cardIds() {
    return [this.args.primaryCardId, ...this.args.stackItemCardIds].filter(
      (cardId): cardId is string => Boolean(cardId),
    );
  }

  get displayBreadcrumbs() {
    return this.args.stackItemCardIds.length > 0;
  }

  // An open stack item covers the primary card, behind the scrim. The card
  // stays rendered, and `inert` keeps focus, the find bar and assistive tech
  // out of it, and tells the card itself that nobody is working with it, so a
  // card that animates can rest until the stack closes.
  get isPrimaryCovered() {
    return this.args.stackItemCardIds.length > 0;
  }

  @provide(CardCrudFunctionsContextName)
  // @ts-ignore "cardCrudFunctions" is declared but not used
  private get cardCrudFunctions(): Optional<CardCrudFunctions> {
    return {
      viewCard: this.args.viewCard,
    };
  }

  <template>
    {{bodyClass 'boxel-ready'}}

    <div
      class='host-mode-content {{if this.isNarrow "is-narrow"}}'
      {{this.observeWidth}}
      data-test-host-mode-content
      data-test-host-mode-narrow={{this.isNarrow}}
      ...attributes
    >
      {{#if this.displayBreadcrumbs}}
        <div class='breadcrumb-container'>
          <HostModeBreadcrumbs
            @cardIds={{this.cardIds}}
            @close={{@removeCardFromStack}}
          />
        </div>
      {{/if}}
      <HostModeCard
        @cardId={{@primaryCardId}}
        @isPrimary={{true}}
        class='current-card'
        inert={{this.isPrimaryCovered}}
        data-host-mode-primary-card
        data-test-host-mode-primary-card
      />
      {{#if (gt @stackItemCardIds.length 0)}}
        <HostModeStack
          @stackItemCardIds={{@stackItemCardIds}}
          @isNarrow={{this.isNarrow}}
          @close={{@removeCardFromStack}}
        />
      {{/if}}
    </div>

    <style scoped>
      .host-mode-content {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        width: 100%;
        overflow: hidden;
        position: relative;
        background-color: #686283;
        /* The primary card is drawn full width, with no border, whatever
           its type sets for `prefersWideFormat`, so the page matches its
           stored HTML, which is the card alone. Cards opened on top of it
           keep their own format. */
        --host-mode-card-width: 100%;
        --host-mode-card-padding: 0;
        --host-mode-card-border-radius: 0;
      }

      /* The app draws a page served with its stored HTML here, out of sight
         and out of the stored page's flow, until it replaces the stored page
         (replaceStoredPage in the index template). Opacity also hides a
         descendant that sets visibility. */
      .host-mode-content[data-boxel-drawing-behind-stored-page] {
        visibility: hidden;
        opacity: 0;
        position: absolute;
        /* at the top and as tall as it will be, not stretched over the screen:
           a page taller than that would be centered, most of it above the top,
           and what the page measures while it draws would be wrong */
        inset: 0 0 auto;
      }

      @media screen {
        .host-mode-content {
          height: 100%;
          overscroll-behavior: none;
        }
      }

      @media print {
        .host-mode-content {
          min-height: 100vh;
        }
      }

      .breadcrumb-container {
        position: absolute;
        top: var(--boxel-sp-lg);
        left: var(--boxel-sp-lg);
        z-index: 2;
        max-width: calc(100% - 2 * var(--boxel-sp-lg));
      }

      .current-card {
        flex: 1;
        max-height: 100%;
        display: flex;
        justify-content: center;
        align-items: stretch;
      }

      /* When narrow, only the top stack card shows, so there is no trail to
         navigate; its close button steps back. */
      .host-mode-content.is-narrow .breadcrumb-container {
        display: none;
      }
    </style>
  </template>
}

interface BodyClassSignature {
  Args: {
    Positional: [string];
  };
  Return: void;
}

class bodyClass extends Helper<BodyClassSignature> {
  compute([className]: [string]) {
    document.body.classList.add(className);
  }
}

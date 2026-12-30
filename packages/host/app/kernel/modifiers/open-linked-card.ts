import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import { service } from '@ember/service';

import Modifier, { type ArgsFor } from 'ember-modifier';

import type KernelStack from '../services/kernel-stack';

import type { CardDef, FieldType, Format } from '@cardstack/base/card-api';

// No `Element`: the card context types its modifier without one.
interface Signature {
  Args: {
    Named: {
      card?: CardDef;
      cardId?: string;
      format: Format | 'data';
      fieldType: FieldType | undefined;
      fieldName: string | undefined;
    };
  };
}

const CONTROLS = 'a, button, input, select, textarea, label, [role="button"]';

// The kernel's `cardComponentModifier`: a click on a linked card opens it on a
// new screen. Operator mode does the same through its overlays, which the
// kernel doesn't have. A click on a control inside the card stays the card's,
// and a click inside a linked card nested in this one opens that one.
export default class OpenLinkedCard extends Modifier<Signature> {
  @service('kernel-stack') declare private stack: KernelStack;

  #element: HTMLElement | undefined;
  #cardId: string | undefined;

  constructor(owner: Owner, args: ArgsFor<Signature>) {
    super(owner, args);
    registerDestructor(this, () => this.#detach());
  }

  modify(
    element: Element,
    _positional: [],
    { card, cardId, fieldType }: Signature['Args']['Named'],
  ) {
    let id = card?.id ?? cardId;
    let linked = fieldType === 'linksTo' || fieldType === 'linksToMany';
    this.#cardId = linked ? id : undefined;
    if (this.#element !== element) {
      this.#detach();
      this.#element = element as HTMLElement;
      this.#element.addEventListener('click', this.#onClick);
    }
    this.#element.style.cursor = this.#cardId ? 'pointer' : '';
  }

  #onClick = (event: MouseEvent) => {
    let element = this.#element;
    let target = event.target as Element | null;
    if (!this.#cardId || !element || !target) {
      return;
    }
    let nearestCard = target.closest('[data-boxel-card-id]');
    let control = target.closest(CONTROLS);
    if (nearestCard !== element || (control && element.contains(control))) {
      return;
    }
    this.stack.push(this.#cardId, 'isolated');
  };

  #detach() {
    if (this.#element) {
      this.#element.removeEventListener('click', this.#onClick);
      this.#element.style.cursor = '';
    }
    this.#element = undefined;
  }
}

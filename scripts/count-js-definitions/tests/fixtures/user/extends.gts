import * as base from '@cardstack/base/card-api';
import {
  CardDef,
  contains,
  field,
  StringField,
} from '@cardstack/base/card-api';
import { Timestamped } from './mixins';

declare const useAlternate: boolean;

export class WithMixin extends Timestamped(CardDef) {
  @field note = contains(StringField);
}

export class Conditional extends (useAlternate ? CardDef : base.CardDef) {
  @field note = contains(StringField);
}

// ns.Name and a TypeScript cast are both static references.
export class Namespaced extends base.CardDef {}
export class Cast extends (Namespaced as typeof CardDef) {}

export class ChildOfMixin extends WithMixin {}

// A specifier relative to the server's origin is a realm module.
export { Namespaced as RootRelative };

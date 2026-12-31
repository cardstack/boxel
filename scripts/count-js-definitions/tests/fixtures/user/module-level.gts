import { CardDef, contains, field } from '@cardstack/base/card-api';

// A platform function passed along outside any class taints every class in
// the module: the parser can't tell which depends on it.
const make = contains;

export class Tainted extends CardDef {
  @field title = make;
}

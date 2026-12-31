import { CardDef } from '@cardstack/base/card-api';

// Local bindings that share platform names aren't platform names.
function field(..._args: unknown[]) {}
function contains(type: unknown) {
  return type;
}

export class Lookalike extends CardDef {
  @field title = contains(String);
}

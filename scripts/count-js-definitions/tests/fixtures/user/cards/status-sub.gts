import { CardDef, contains, field } from '@cardstack/base/card-api';
import { statusField } from '@cardstack/catalog/fields/status';

// A subclass of a factory's result needs no fields of its own to count.
const LocalStatus = statusField({ options: ['x'] });
export class SubStatus extends LocalStatus {}

export class InlineStatus extends statusField({ options: ['y'] }) {}

export class UsesSub extends CardDef {
  @field status = contains(SubStatus);
}

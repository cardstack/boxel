import {
  CardDef,
  contains,
  field,
  StringField,
} from '@cardstack/base/card-api';
import enumField from '@cardstack/base/enum';
import { markDefinition } from '@cardstack/base/mark-definition';

function makeCard(title: string) {
  return class extends CardDef {
    static displayName = title;
  };
}

export const Made = markDefinition(makeCard('Made'));

// Not a definition: nothing uses it as one and markDefinition doesn't wrap it.
export const notADefinition = makeCard('Unused');

export const Kind = markDefinition(
  enumField(StringField, { options: ['a', 'b'] }),
);

const LocalKind = enumField(StringField, { options: ['c'] });

export class UsesKinds extends CardDef {
  @field kind = contains(Kind);
  @field localKind = contains(LocalKind);
}

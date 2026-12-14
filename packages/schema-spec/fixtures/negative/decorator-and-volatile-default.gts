import { CardDef } from '@cardstack/base/card-api';
import DateTimeField from '@cardstack/base/datetime';
import StringField from '@cardstack/base/string';

export class BadDefaultsAndDecoratorCard extends CardDef {
  <schema>
    sku: contains<StringField> @searchable;
    createdAt: contains<DateTimeField> = NOW();
  </schema>
}

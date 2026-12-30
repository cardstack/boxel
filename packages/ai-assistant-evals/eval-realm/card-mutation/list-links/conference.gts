import {
  CardDef,
  FieldDef,
  contains,
  containsMany,
  field,
  linksTo,
} from '@cardstack/base/card-api';
import DateField from '@cardstack/base/date';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class Speaker extends CardDef {
  static displayName = 'Speaker';
  @field fullName = contains(StringField);
  @field company = contains(StringField);
  @field cardTitle = contains(StringField, {
    computeVia: bxl(
      jq`if .fullName == null then "Unnamed speaker" else .fullName end`,
    ),
  });
}

export class Session extends FieldDef {
  static displayName = 'Session';
  // 24-hour HH:MM
  @field time = contains(StringField);
  @field title = contains(StringField);
  @field speaker = linksTo(() => Speaker);
}

export class Conference extends CardDef {
  static displayName = 'Conference';
  @field name = contains(StringField);
  @field date = contains(DateField);
  @field venue = contains(StringField);
  @field sessions = containsMany(Session);
  @field sessionCount = contains(NumberField, {
    computeVia: bxl(
      jq`((js_length(.sessions)) as $value | if $value == null then 0 else $value end)`,
    ),
  });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(
      jq`if .name == null then "Untitled conference" else .name end`,
    ),
  });
}

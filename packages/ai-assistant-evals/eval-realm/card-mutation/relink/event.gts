import {
  CardDef,
  contains,
  field,
  linksTo,
  linksToMany,
} from '@cardstack/base/card-api';
import DateTimeField from '@cardstack/base/datetime';
import EmailField from '@cardstack/base/email';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class Attendee extends CardDef {
  static displayName = 'Attendee';
  @field fullName = contains(StringField);
  @field email = contains(EmailField);
  @field cardTitle = contains(StringField, {
    computeVia: bxl(
      jq`if .fullName == null then "Unnamed attendee" else .fullName end`,
    ),
  });
}

export class Event extends CardDef {
  static displayName = 'Event';
  @field name = contains(StringField);
  @field startsAt = contains(DateTimeField);
  @field venue = contains(StringField);
  @field capacity = contains(NumberField);
  @field host = linksTo(() => Attendee);
  @field confirmed = linksToMany(() => Attendee);
  // In sign-up order: the first entry is next in line.
  @field waitlist = linksToMany(() => Attendee);
  @field spotsLeft = contains(NumberField, {
    computeVia: bxl(
      jq`js_sub(if .capacity == null then 0 else .capacity end; ((js_length(.confirmed)) as $value | if $value == null then 0 else $value end))`,
    ),
  });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`if .name == null then "Untitled event" else .name end`),
  });
}

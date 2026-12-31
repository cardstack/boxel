import { markDefinition } from '@cardstack/base/mark-definition';
import {
  CardDef,
  FieldDef,
  contains,
  containsMany,
  field,
} from '@cardstack/base/card-api';
import EmailField from '@cardstack/base/email';
import enumField from '@cardstack/base/enum';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import TextAreaField from '@cardstack/base/text-area';
import { bxl, jq } from '@cardstack/bxl';

export class TravelerField extends FieldDef {
  static displayName = 'Traveler';
  @field name = contains(StringField);
  @field email = contains(EmailField);
}

export const StopKindField = markDefinition(
  enumField(StringField, {
    options: ['meal', 'sight', 'transit', 'stay'],
  }),
);

export class ItineraryStop extends FieldDef {
  static displayName = 'Itinerary Stop';
  @field day = contains(NumberField);
  // 24-hour HH:MM
  @field time = contains(StringField);
  @field place = contains(StringField);
  @field kind = contains(StopKindField);
  @field notes = contains(TextAreaField);
}

export class Trip extends CardDef {
  static displayName = 'Trip';
  @field title = contains(StringField);
  @field travelers = containsMany(TravelerField);
  @field stops = containsMany(ItineraryStop);
  @field stopCount = contains(NumberField, {
    computeVia: bxl(
      jq`((js_length(.stops)) as $value | if $value == null then 0 else $value end)`,
    ),
  });
  @field days = contains(NumberField, {
    computeVia: bxl(
      jq`reduce (if .stops == null then [] else .stops end)[] as $stop (0; . as $max | js_max($max; if $stop.day == null then 0 else $stop.day end))`,
    ),
  });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`if .title == null then "Untitled trip" else .title end`),
  });
}

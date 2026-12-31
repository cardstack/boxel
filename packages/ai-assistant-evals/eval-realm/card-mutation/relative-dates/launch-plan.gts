import { CardDef, contains, field } from '@cardstack/base/card-api';
import DateField from '@cardstack/base/date';
import DateTimeField from '@cardstack/base/datetime';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class LaunchPlan extends CardDef {
  static displayName = 'Launch Plan';
  @field product = contains(StringField);
  @field owner = contains(StringField);
  @field budget = contains(NumberField);
  @field kickoff = contains(DateField);
  @field designFreeze = contains(DateField);
  @field betaStart = contains(DateField);
  @field launchDate = contains(DateField);
  @field launchEvent = contains(DateTimeField);
  @field retro = contains(DateField);
  @field daysToLaunch = contains(NumberField, {
    computeVia: bxl(
      jq`if ((js_truthy(.kickoff) | not) or (js_truthy(.launchDate) | not)) then null else js_round(js_div(js_sub(js_get_time(.launchDate); js_get_time(.kickoff)); 86400000)) end`,
    ),
  });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(
      jq`"\(js_string(if .product == null then "Untitled" else .product end)) launch"`,
    ),
  });
}

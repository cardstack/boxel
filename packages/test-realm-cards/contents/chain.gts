import { contains, field, CardDef } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class Chain extends CardDef {
  @field name = contains(StringField);
  @field chainId = contains(NumberField, {
    computeVia: bxl(
      jq`{"Ethereum Mainnet": 1, "Gnosis Chain": 100, "Polygon": 137} as $CHAIN_IDS | js_index($CHAIN_IDS; .name)`,
    ),
  });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`.name`),
  });
  @field cardDescription = contains(StringField, {
    computeVia: bxl(jq`"Chain \(js_string(.chainId))"`),
  });
  @field cardThumbnailURL = contains(StringField, {
    computeVia: bxl(jq`"\(js_string(.name))-icon.png"`),
  });
}

import {
  contains,
  containsMany,
  field,
  Component,
  CardDef,
} from '@cardstack/base/card-api';
import DateTimeField from '@cardstack/base/datetime';
import StringField from '@cardstack/base/string';

import { PersonField } from './person';
import { PostField } from './post';
import { bxl, jq } from '@cardstack/bxl';

export class Booking extends CardDef {
  @field cardTitle = contains(StringField);
  @field venue = contains(StringField);
  @field startTime = contains(DateTimeField);
  @field endTime = contains(DateTimeField);
  @field hosts = containsMany(PersonField);
  @field sponsors = containsMany(StringField);
  @field posts = containsMany(PostField);
  @field cardDescription = contains(StringField, {
    computeVia: bxl(jq`.venue`),
  });
  @field cardThumbnailURL = contains(StringField, {
    computeVia: bxl(jq`null`),
  });

  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <h2><@fields.cardTitle /></h2>
      <div><@fields.startTime /> to <@fields.endTime /></div>
      <div>Hosted by: <@fields.hosts /></div>
    </template>
  };

  static fitted = class Fitted extends Component<typeof this> {
    <template>
      <h2><@fields.cardTitle /></h2>
      <div><@fields.startTime /> to <@fields.endTime /></div>
      <div>Hosted by: <@fields.hosts /></div>
    </template>
  };
}

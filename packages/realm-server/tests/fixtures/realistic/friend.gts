import {
  contains,
  linksTo,
  linksToMany,
  field,
  CardDef,
  Component,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class Friend extends CardDef {
  @field firstName = contains(StringField);
  @field friend = linksTo(() => Friend);
  @field friends = linksToMany(() => Friend);
  @field cardTitle = contains(StringField, {
    computeVia: bxl(jq`.firstName`),
  });
  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <@fields.firstName />
    </template>
  };
  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <div class='friend'>
        <@fields.firstName />
        has a friend
        <@fields.friend />
      </div>
      <style scoped>
        .friend {
          color: red;
        }
      </style>
    </template>
  };
}

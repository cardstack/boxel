import { RootRelative } from '/user/extends';
import * as api from '@cardstack/base/card-api';
import {
  CardDef,
  contains,
  field,
  linksTo,
  StringField,
} from '@cardstack/base/card-api';
import { Made } from './factories';

function withDefault<T>(value: T) {
  return value;
}

export class Fields extends CardDef {
  @field title = contains(StringField);
  @field viaNamespace = api.contains(StringField);
  @field cycle = linksTo(() => Fields);
  @field wrapped = withDefault(contains(StringField));
}

export class LinksToMade extends CardDef {
  @field made = linksTo(Made);
}

export class SearchesMade extends CardDef {
  @field made = linksTo(Made, { searchable: true });
}

export class QuotedSearch extends CardDef {
  // prettier-ignore
  @field made = linksTo(Made, { 'searchable': true });
}

export class FromRoot extends RootRelative {}

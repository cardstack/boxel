import * as api from '@cardstack/base/card-api';
import {
  CardDef,
  contains,
  field,
  linksToMany,
  StringField,
} from '@cardstack/base/card-api';
import enumField from '@cardstack/base/enum';
import { operation, params } from '@cardstack/base/operations';
import { journal } from './journal';

const LABEL = 'Forms';
const opts = { description: 'shared' };
const inPeriod = { eq: { year: 2026 } };
const { CardDef: Destructured } = api;
const Aliased = CardDef;

export class Options extends CardDef {
  static displayName = LABEL;
  @field spread = contains(StringField, { ...opts });
  @field shared = contains(StringField, opts);
  @field odd = contains(StringField, { size: 3 });
  @field q = linksToMany(() => Options, { query: inPeriod });
  @field inlineEnum = contains(enumField(StringField, { options: ['a'] }));
  // read: literal values, configuration, and computeVia left to its own survey
  @field fine = contains(StringField, {
    description: 'ok',
    searchable: ['a'],
    eager: true,
    configuration: { anything: () => 1 },
  });
}

export class Operations extends CardDef {
  @operation static ok = { base: 'update', params: params('x') };
  @operation static viaHelper = journal(this);
  @operation static spread = { ...Operations.ok };
}

export const Expressed = class extends CardDef {};
export class FromAlias extends Aliased {}
export class FromDestructured extends Destructured {
  @field title = contains(StringField);
}

// A parameter that shadows the import isn't the platform function.
function label(field: string) {
  return field;
}

export class Passed extends CardDef {
  @field title = contains(StringField);
  static helper = [contains, label];
}

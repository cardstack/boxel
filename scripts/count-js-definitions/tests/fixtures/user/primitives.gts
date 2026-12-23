import { FieldDef, primitive } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';

const NAME = 'number';

export class Rating extends FieldDef {
  static [primitive]: number;
  static [fieldSerializer] = 'number';
}

export class Bare extends FieldDef {
  static [primitive]: string;
}

export class Computed extends FieldDef {
  static [primitive]: number;
  static [fieldSerializer] = NAME;
}

export class Stars extends FieldDef {
  static [primitive]: number;
  static [fieldSerializer] = 'stars';
}

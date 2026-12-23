import {
  FieldDef,
  queryableValue,
  serialize,
} from 'https://cardstack.com/base/card-api';

export class Money extends FieldDef {
  static [serialize](value: unknown) {
    return value;
  }
  static [queryableValue](value: unknown) {
    return value;
  }
}

// A key spelled as the symbol it stands for is the same hook.
export class Legacy extends FieldDef {
  static [Symbol.for('cardstack-deserialize')](value: unknown) {
    return value;
  }
}

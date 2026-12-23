import { StringField } from '@cardstack/base/card-api';
import enumField from 'https://cardstack.com/base/enum';

// A catalog factory: the class it returns is user JavaScript.
export function statusField(config: { options: string[] }) {
  let Base = enumField(StringField, { options: config.options });
  return class Status extends Base {};
}

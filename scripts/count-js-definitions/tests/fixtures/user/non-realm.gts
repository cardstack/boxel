import { CardDef, Component, contains, field } from '@cardstack/base/card-api';
import { Command } from '@cardstack/runtime-common';
import { Thing } from 'some-npm-package/thing';

export class Holder extends CardDef {
  @field thing = contains(Thing);
}

// A command isn't a definition, so it isn't counted.
export class DoIt extends Command<undefined, undefined> {
  static displayName = 'Do it';
}

// Nor is a component, even with a display name.
export class Fitted extends Component<typeof CardDef> {
  static displayName = 'Fitted';
}

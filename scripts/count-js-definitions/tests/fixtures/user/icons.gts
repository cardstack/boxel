import Component from '@glimmer/component';
import CardIcon from '@cardstack/boxel-icons/card';
import { CardDef } from '@cardstack/base/card-api';
import PhosphorIcon from 'ember-phosphor-icons/cat';
import { LibIcon } from './icon-lib';

const LocalIcon = <template>
  <svg ...attributes></svg>
</template>;
const Aliased = LocalIcon;
class DrawnIcon extends Component {
  <template>
    <svg></svg>
  </template>
}
const ICONS: Record<string, unknown> = { a: LocalIcon };

export class LocalIconCard extends CardDef {
  static icon = LocalIcon;
}
export class AliasedIconCard extends CardDef {
  static icon = Aliased;
}
export class InlineIconCard extends CardDef {
  static icon = <template>
    <svg></svg>
  </template>;
}
export class PlatformIconCard extends CardDef {
  static icon = CardIcon;
}
export class ImportedIconCard extends CardDef {
  static icon = LibIcon;
}
export class ComputedIconCard extends CardDef {
  static icon = ICONS['a'];
}
export class ComponentIconCard extends CardDef {
  static icon = DrawnIcon;
}
export class NpmIconCard extends CardDef {
  static icon = PhosphorIcon;
}

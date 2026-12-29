import {
  CardDef,
  Component,
} from 'https://cardstack.com/base/card-api';
import CardContainer from '@cardstack/boxel-host/components/card-container';
import RealmIcon, {
  type RealmDisplayInfo,
} from '@cardstack/boxel-host/components/realm-icon';

export class WorkspaceBadge extends CardDef {
  static displayName = 'Workspace Badge';
  static isolated = class extends Component<typeof WorkspaceBadge> {
    get realmInfo(): RealmDisplayInfo {
      return { name: 'Workspace', iconURL: null };
    }
    <template>
      <CardContainer @displayBoundaries={{true}} @tag='section'>
        <RealmIcon @realmInfo={{this.realmInfo}} />
      </CardContainer>
    </template>
  };
}

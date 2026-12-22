import {
  CardDef,
  Component,
} from 'https://cardstack.com/base/card-api';
import CardContainer from '@cardstack/boxel-host/components/card-container';

// `@displayBoundaries` takes a boolean, so CardContainer's signature has to
// reach the card for parse to reject this.
export class BadCardContainer extends CardDef {
  static displayName = 'Bad Card Container';
  static isolated = class extends Component<typeof BadCardContainer> {
    <template>
      <CardContainer @displayBoundaries='yes'>
        {{@model.title}}
      </CardContainer>
    </template>
  };
}

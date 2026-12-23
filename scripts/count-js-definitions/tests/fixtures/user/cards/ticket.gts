import { CardDef, contains, field } from '@cardstack/base/card-api';
import { markDefinition } from '@cardstack/base/mark-definition';
import { statusField } from '@cardstack/catalog/fields/status';

export const TicketStatus = markDefinition(statusField({ options: ['open'] }));

export class Ticket extends CardDef {
  static displayName = 'Ticket';
  @field status = contains(TicketStatus);
}

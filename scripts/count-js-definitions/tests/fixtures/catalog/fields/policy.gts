import { FieldDef, primitive } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';

// A realm primitive naming a registered serializer: allowed (ADR 065).
export class PolicyField extends FieldDef {
  static [primitive]: unknown;
  static [fieldSerializer] = 'policy-predicate';
}

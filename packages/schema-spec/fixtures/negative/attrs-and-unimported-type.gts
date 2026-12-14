import { CardDef } from '@cardstack/base/card-api';

export class BadMagicGlobalCard extends CardDef {
  <schema target="evm">
    // MUST FAIL: E_SCHEMA_ATTRIBUTES_FORBIDDEN + E_SCHEMA_UNRESOLVED_IDENTIFIER
    title: contains<String>;
  </schema>
}

import { ContractDef } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import Bytes32Field from '@cardstack/base/bytes32';
import CryptoAddressField from '@cardstack/base/crypto-address';
import PartyField from '@cardstack/base/party';
import StringField from '@cardstack/base/string';
import WholeNumberField from '@cardstack/base/whole-number';

export class BoxelCredit extends ContractDef {
  static displayName = 'BoxelCredit (BXC)';

  <schema>
    target evm    { maxBytecodeBytes: 24576; packing: "tight"; }
    target walEvm { maxS3PutsPerBlock: 1; }

    security {
      deadlineGuard(actions: ["permit"]);
      replayGuard(domainName: "Boxel Credit", version: "1", actions: ["permit"], signerParam: "owner");
    }

    const ROLE_MINTER: Bytes32Field = "0xf0887ba65ee2024ea881d91b74c2450ef19e1557f03bed3ea9f16b037cbe2dc9";

    event RoleUpdated(indexed role: Bytes32Field, indexed member: CryptoAddressField, active: BooleanField);

    admin:       contains<PartyField> seat(handoff: "twoStep");
    isMinter:    containsMap<CryptoAddressField, BooleanField> = false;
    totalSupply: contains<WholeNumberField> = 0;
    totalMinted: contains<WholeNumberField> = 0;
    totalBurned: contains<WholeNumberField> = 0;
    balanceOf:   containsMap<CryptoAddressField, WholeNumberField> = 0;
    allowance:   containsMap<CryptoAddressField, containsMap<CryptoAddressField, WholeNumberField>> = 0;

    name:        contains<StringField> computeVia "Boxel Credit";
    symbol:      contains<StringField> computeVia "BXC";
    decimals:    contains<WholeNumberField> bits(8) computeVia 3;

    invariant supplyConservation => totalSupply == totalMinted - totalBurned;

    op setMinter(member: CryptoAddressField, active: BooleanField) as transact {
      authorize: { Unauthorized: actor() == admin };
      set: { "isMinter[member]": active };
      emit: { RoleUpdated: { role: ROLE_MINTER, member: member, active: active } };
    }
  </schema>
}

import NumberField from '@cardstack/base/number';
import WholeNumberField from '@cardstack/base/whole-number';

<schema>
  fn roundCurrency(amount: NumberField): NumberField =>
    ROUND(amount, 2);

  export fn netDiscount(price: NumberField, discountPct: NumberField): NumberField =>
    roundCurrency(price * (1 - discountPct / 100));

  export fn priceVendorUsdMicros(
    vendorUsdMicros: WholeNumberField,
    marginBps: WholeNumberField bits(32)
  ): WholeNumberField =>
    MUL_DIV_CEIL(vendorUsdMicros, marginBps, 10_000);
</schema>

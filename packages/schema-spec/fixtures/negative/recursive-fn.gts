import NumberField from '@cardstack/base/number';

<schema>
  // MUST FAIL: E_SCHEMA_CYCLIC_FN (mutual recursion)
  export fn evenSteps(n: NumberField): NumberField => oddSteps(n - 1);
  export fn oddSteps(n: NumberField): NumberField => evenSteps(n - 1);
</schema>

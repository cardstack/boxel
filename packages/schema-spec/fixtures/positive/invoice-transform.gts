import { CardDef, FieldDef } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';

export class LineItemField extends FieldDef {
  <schema>
    sku:         contains<StringField>;
    category:    contains<StringField>;
    qty:         contains<NumberField> = 1;
    unitPrice:   contains<NumberField> = 0;
    discountPct: contains<NumberField> = 0;
    taxable:     contains<BooleanField> = true;
    lineTotal:   contains<NumberField> = 0;
  </schema>
}

export class CategorySummaryField extends FieldDef {
  <schema>
    category:  contains<StringField>;
    itemCount: contains<NumberField>;
    total:     contains<NumberField>;
  </schema>
}

export class SavingsSummaryField extends FieldDef {
  <schema>
    gross:   contains<NumberField>;
    net:     contains<NumberField>;
    savings: contains<NumberField>;
  </schema>
}

export class AuditEntryField extends FieldDef {
  <schema>
    action:   contains<StringField>;
    promoPct: contains<NumberField>;
    by:       contains<StringField>;
  </schema>
}

export class Invoice extends CardDef {
  static displayName = 'Invoice';

  <schema>
    status:     contains<StringField> searchable = "draft";
    taxRate:    contains<NumberField> = 0.08;
    subtotal:   contains<NumberField> = 0;
    taxAmount:  contains<NumberField> = 0;
    grandTotal: contains<NumberField> = 0;
    tags:       containsMany<StringField> = [];
    lineItems:  containsMany<LineItemField> = [];
    auditTrail: containsMany<AuditEntryField> = [];

    categoryBreakdown: containsMany<CategorySummaryField> computeVia
      lineItems
        | group_by(.category)
        | map({ category: .[0].category, itemCount: length, total: ROUND(map(.lineTotal) | add, 2) })
        | sort_by(-.total);

    savingsSummary: contains<SavingsSummaryField> computeVia
      reduce lineItems[] as $item (
        { gross: 0, net: 0 };
        .gross += ($item.qty * $item.unitPrice) | .net += $item.lineTotal
      )
      | . + { savings: ROUND(.gross - .net, 2) };

    op applyPromoAndReprice(promoPct: NumberField) {
      assert(status = "draft", "Only draft invoices can be repriced");
      assert(AND(params("promoPct") >= 0, params("promoPct") <= 25), "Promo must be 0-25%");
      del(lineItems[* qty <= 0]);
      assert(LEN(lineItems) > 0, "Invoice must keep at least one active line item");
      lineItems[* taxable].discountPct += params("promoPct");
      lineItems |= map(. + { discountPct: MIN(.discountPct, 50) });
      lineItems |= map(. + { lineTotal: ROUND(.qty * .unitPrice - .qty * .unitPrice * .discountPct / 100, 2) });
      tags |= (map(LOWER(TRIM(.))) | map(select(. != "")) | unique);
      subtotal   = ROUND((lineItems | map(.lineTotal) | add) // 0, 2);
      taxAmount  = ROUND(SUM(lineItems[* .taxable].lineTotal) * taxRate, 2);
      grandTotal = ROUND(subtotal + taxAmount, 2);
      append(auditTrail, { action: "applyPromo", promoPct: params("promoPct"), by: actor() });
    }

    op reorderLines(order: containsMany<StringField>) {
      assert(status = "draft", "Cannot reorder a finalized invoice");
      reorder_by(lineItems, .sku, params("order"));
    }
  </schema>
}

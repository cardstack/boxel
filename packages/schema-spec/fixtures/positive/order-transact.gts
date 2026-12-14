import { CardDef } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { Invoice } from './invoice-transform';
import { Product } from './product-card';

export class Order extends CardDef {
  static displayName = 'Order';

  <schema>
    status:  contains<StringField> searchable = "draft";
    product: linksTo<Product> searchable;
    qty:     contains<NumberField> = 1;
    invoice: linksTo<Invoice>;

    totalAmount: contains<NumberField> computeVia
      IF(ISBLANK(product.finalPrice), 0, product.finalPrice * qty);

    op updateQty(qty: NumberField) {
      assert(status = "draft", "Only draft orders can change quantity");
      assert(params("qty") > 0, "Quantity must be positive");
      qty = params("qty");
    }

    op checkout(product: linksTo<Product>, qty: NumberField) as transact {
      let: {
        unitPrice: product.finalPrice,
        lineTotal: unitPrice * params("qty"),
      };
      assert: {
        AlreadyPaid: status == "draft",
        InvalidQty:  params("qty") > 0,
        OutOfStock:  product.stock >= params("qty"),
      };
      create: {
        inv: Invoice {
          buyer:   actor(),
          product: params("product"),
          amount:  lineTotal,
        },
      };
      set: {
        "product.stock": product.stock - params("qty"),
        status:          "paid",
        product:         params("product"),
        qty:             params("qty"),
        invoice:         inv,
      };
      output: {
        invoice: inv,
        charged: lineTotal,
      };
    }
  </schema>
}

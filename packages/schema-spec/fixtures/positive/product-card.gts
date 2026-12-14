import { CardDef, Component } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import DateTimeField from '@cardstack/base/datetime';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { Seller } from './seller';
import { netDiscount } from './pricing';

export class Product extends CardDef {
  static displayName = 'Product';

  <schema>
    sku:         contains<StringField> searchable;
    price:       contains<NumberField>;
    stock:       contains<NumberField> = 0;
    discountPct: contains<NumberField> = 0;
    saleEndsAt:  contains<DateTimeField>;
    seller:      linksTo<Seller> searchable;

    finalPrice:  contains<NumberField> computeVia netDiscount(price, discountPct);
    sellerName:  contains<StringField> computeVia IF(ISBLANK(seller.cardTitle), "Unknown Seller", seller.cardTitle);
    isOnSale:    contains<BooleanField> computeVia(asOf: DateTimeField) => asOf < saleEndsAt;

    op create(sku: StringField, price: NumberField) as create {
      assert(NOT(ISBLANK(TRIM(params("sku")))), "SKU is required");
      assert(params("price") >= 0, "Price must be non-negative");
      sku = UPPER(TRIM(params("sku")));
      price = params("price");
    }

    op applyDiscount(pct: NumberField) {
      assert(AND(params("pct") >= 0, params("pct") <= 50), "Discount must be 0-50%");
      discountPct = params("pct");
    }

    op syncToShopify() as callApi {
      method: "POST";
      url: "https://api.shopify.com/admin/products.json";
      headers: { Authorization: "Bearer {{apiKey:shopify}}" };
    }
  </schema>

  formatForLocale(): string {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(0);
  }

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <h1>{{@model.sku}} — {{@model.sellerName}}</h1>
    </template>
  };
}

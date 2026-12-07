import {
  CardDef,
  Component,
  contains,
  field,
  linksTo,
  linksToMany,
} from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';

export class Category extends CardDef {
  static displayName = 'Category';
  @field name = contains(StringField);
  @field blurb = contains(StringField);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Category) {
      return this.name ?? 'Unnamed category';
    },
  });

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <article>
        <h1><@fields.name /></h1>
        <p><@fields.blurb /></p>
      </article>
    </template>
  };
}

export class Product extends CardDef {
  static displayName = 'Product';
  @field name = contains(StringField);
  @field price = contains(NumberField);
  @field description = contains(StringField);
  @field category = linksTo(() => Category);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Product) {
      return this.name ?? 'Unnamed product';
    },
  });

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <article>
        <h1><@fields.name /></h1>
        <p>{{@model.category.name}} · $<@fields.price /></p>
        <p><@fields.description /></p>
      </article>
    </template>
  };
}

export class Shop extends CardDef {
  static displayName = 'Shop';
  @field name = contains(StringField);
  @field products = linksToMany(() => Product);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Shop) {
      return this.name ?? 'Unnamed shop';
    },
  });

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <main>
        <h1><@fields.name /></h1>
        <ul>
          {{#each @model.products as |product|}}
            <li>{{product.name}} — ${{product.price}}</li>
          {{/each}}
        </ul>
      </main>
    </template>
  };
}

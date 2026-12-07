import {
  CardDef,
  Component,
  contains,
  containsMany,
  field,
} from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';

export class Recipe extends CardDef {
  static displayName = 'Recipe';
  @field dish = contains(StringField);
  @field cuisine = contains(StringField);
  @field servings = contains(NumberField);
  @field minutes = contains(NumberField);
  @field ingredients = containsMany(StringField);
  @field method = contains(StringField);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Recipe) {
      return this.dish ?? 'Untitled recipe';
    },
  });

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <article>
        <h1><@fields.dish /></h1>
        <p><@fields.cuisine />
          · serves
          <@fields.servings />
          ·
          <@fields.minutes />
          minutes</p>
        <h2>Ingredients</h2>
        <ul>
          {{#each @model.ingredients as |ingredient|}}
            <li>{{ingredient}}</li>
          {{/each}}
        </ul>
        <h2>Method</h2>
        <p><@fields.method /></p>
      </article>
    </template>
  };

  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <p><strong><@fields.dish /></strong> — <@fields.cuisine /></p>
    </template>
  };
}

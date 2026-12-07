import {
  CardDef,
  Component,
  contains,
  field,
  linksTo,
  linksToMany,
} from '@cardstack/base/card-api';
import DateField from '@cardstack/base/date';
import StringField from '@cardstack/base/string';

export class Author extends CardDef {
  static displayName = 'Author';
  @field name = contains(StringField);
  @field bio = contains(StringField);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Author) {
      return this.name ?? 'Unnamed author';
    },
  });

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <article>
        <h1><@fields.name /></h1>
        <p><@fields.bio /></p>
      </article>
    </template>
  };
}

export class Post extends CardDef {
  static displayName = 'Post';
  @field title = contains(StringField);
  // The short form of the title, lower case with hyphens.
  @field slug = contains(StringField);
  @field publishedOn = contains(DateField);
  @field body = contains(StringField);
  @field author = linksTo(() => Author);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Post) {
      return this.title ?? 'Untitled post';
    },
  });

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <article>
        <h1><@fields.title /></h1>
        <p>By {{@model.author.name}} on <@fields.publishedOn /></p>
        <p><@fields.body /></p>
      </article>
    </template>
  };
}

export class Blog extends CardDef {
  static displayName = 'Blog';
  @field name = contains(StringField);
  @field tagline = contains(StringField);
  @field posts = linksToMany(() => Post);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Blog) {
      return this.name ?? 'Untitled blog';
    },
  });

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <main>
        <h1><@fields.name /></h1>
        <p><@fields.tagline /></p>
        <ul>
          {{#each @model.posts as |post|}}
            <li>{{post.title}} — {{post.author.name}}</li>
          {{/each}}
        </ul>
      </main>
    </template>
  };
}

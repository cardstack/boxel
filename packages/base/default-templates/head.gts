import GlimmerComponent from '@glimmer/component';
import type { BaseDef, CardDef } from '../card-api';
import { cardAddress } from '../href-to';
import type BrandGuide from '@cardstack/base/brand-guide';

export default class DefaultHeadTemplate extends GlimmerComponent<{
  Args: {
    cardOrField: typeof BaseDef;
    model: CardDef;
  };
}> {
  get title() {
    return (
      this.args.model?.cardTitle ?? this.args.cardOrField.displayName ?? 'Card'
    );
  }

  get description(): string | undefined {
    return this.args.model?.cardDescription;
  }

  // cardThumbnailURL carries the whole thumbnail fallback chain (explicit
  // URL, then ImageDef link, then useAsThumbnail capture), so the social
  // preview shows the same image as every other consumer — except a base64
  // value (MaybeBase64Field allows one): no scraper accepts a data: URI for
  // og:image, and the payload would inline into every prerendered head.
  get image(): string | undefined {
    let url = this.args.model?.cardThumbnailURL;
    return url && !url.startsWith('data:') ? url : undefined;
  }

  get themeIcon(): string | undefined {
    let theme = this.args.model?.cardTheme;
    return (
      (theme as BrandGuide | undefined)?.markUsage?.socialMediaProfileIcon ??
      theme?.cardThumbnailURL
    );
  }

  <template>
    {{! template-lint-disable no-forbidden-elements }}
    <title data-test-card-head-title>{{this.title}}</title>

    <meta property='og:title' content={{this.title}} />
    <meta name='twitter:title' content={{this.title}} />
    {{! The card's address on the realm's URL: its routed address where the
        realm's routes serve it, else the card's own URL. Where a host URL
        serves the realm, the server gives og:url the canonical host URL in
        the realm URL's place when the head leaves it. }}
    <meta property='og:url' content={{cardAddress @model}} />

    {{#if this.description}}
      <meta name='description' content={{this.description}} />
      <meta property='og:description' content={{this.description}} />
      <meta name='twitter:description' content={{this.description}} />
    {{/if}}

    {{#if this.image}}
      <meta property='og:image' content={{this.image}} />
      <meta name='twitter:image' content={{this.image}} />
      <meta name='twitter:card' content='summary_large_image' />
    {{else}}
      <meta name='twitter:card' content='summary' />
    {{/if}}

    {{#if this.themeIcon}}
      <link rel='icon' href={{this.themeIcon}} />
      <link rel='apple-touch-icon' href={{this.themeIcon}} />
    {{/if}}

    <meta property='og:type' content='website' />
  </template>
}

import WorldWwwIcon from '@cardstack/boxel-icons/world-www';
import UrlField from './url';
import { Component } from './card-api';
import { markdownEscape } from '@cardstack/boxel-ui/helpers';
import { markdownLink } from './markdown-helpers';

const domainWithPath = (urlString: string | null) => {
  if (!urlString) {
    return '';
  }

  const url = new URL(urlString);
  return `${url.hostname}${url.pathname === '/' ? '' : url.pathname}`;
};

export default class WebsiteField extends UrlField {
  static icon = WorldWwwIcon;
  static displayName = 'Website';

  static atom = class Atom extends Component<typeof WebsiteField> {
    <template>
      <span class='website-atom'>
        <WorldWwwIcon width='20' height='20' class='icon' aria-hidden='true' />
        {{! Display only domain and path, unlike URLField's full URL representation }}
        {{#if @model}}
          {{#if (isValidUrl @model)}}
            <a href={{@model}} target='_blank' rel='noopener noreferrer'>
              {{domainWithPath @model}}
            </a>
          {{else}}
            Invalid URL
          {{/if}}
        {{/if}}
      </span>
      <style scoped>
        .website-atom {
          display: flex;
          align-items: center;
          gap: var(--boxel-sp-3xs);
          min-width: 0;
        }
        .icon {
          flex: none;
          width: var(--entity-display-icon-size, var(--boxel-icon-sm));
          height: var(--entity-display-icon-size, var(--boxel-icon-sm));
        }
        a {
          min-width: 0;
          overflow-wrap: break-word;
        }
        a:hover {
          text-decoration: underline;
          color: inherit;
        }
      </style>
    </template>
  };

  static embedded = class Embedded extends Component<typeof WebsiteField> {
    <template>
      {{#if @model}}
        {{#if (isValidUrl @model)}}
          <a href={{@model}} target='_blank' rel='noopener noreferrer'>
            {{domainWithPath @model}}
          </a>
        {{else}}
          Invalid URL
        {{/if}}
      {{/if}}
      <style scoped>
        a:hover {
          text-decoration: underline;
          color: inherit;
        }
      </style>
    </template>
  };

  // CS-10786: show `[domain/path](full-url)` for valid URLs — the atom/
  // embedded templates hide the scheme for readability, and we preserve that
  // choice for markdown output too. Invalid URLs fall back to escaped text.
  static markdown = class Markdown extends Component<typeof WebsiteField> {
    get text() {
      let value = this.args.model;
      if (value == null || value === '') {
        return '';
      }
      if (isValidUrl(value)) {
        return markdownLink(domainWithPath(value), value);
      }
      return markdownEscape(value);
    }
    <template>{{this.text}}</template>
  };
}

function isValidUrl(urlString: string): boolean {
  try {
    new URL(urlString);
    return true;
  } catch (err) {
    return false;
  }
}

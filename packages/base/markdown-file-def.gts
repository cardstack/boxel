import {
  extractCardReferenceUrls,
  extractFileReferenceUrls,
  identifyCard,
  type ToolContext,
} from '@cardstack/runtime-common';
import {
  extractMarkdownAttributes,
  type FrontmatterMapping,
} from '@cardstack/runtime-common/file-extract/markdown';
import MarkdownIcon from '@cardstack/boxel-icons/align-box-left-middle';
import type { BaseDefComponent } from './card-api';
import {
  CardDef,
  Component,
  NumberField,
  StringField,
  contains,
  containsMany,
  field,
  linksToMany,
} from './card-api';
import { FileDef, type ByteStream, type SerializedFile } from './file-api';
import { MarkdownPreview } from './file-formats/markdown-preview';
import {
  FrontmatterField,
  type FromFrontmatterContext,
} from './frontmatter-field';
import {
  frontmatterFieldForKind,
  isKnownFrontmatterKind,
} from './frontmatter-kinds';

// Maps the parsed frontmatter through the FrontmatterField subclass its
// `boxel.kind` names, which only it knows the schema of.
async function mapFrontmatter(
  frontmatter: Record<string, unknown>,
  kind: string | undefined,
  context: FromFrontmatterContext,
): Promise<FrontmatterMapping> {
  let frontmatterFieldClass = frontmatterFieldForKind(kind);
  let result = await frontmatterFieldClass.fromFrontmatter(
    frontmatter,
    context,
  );
  if (!isKnownFrontmatterKind(kind)) {
    return result;
  }
  let adoptsFrom = identifyCard(frontmatterFieldClass);
  return adoptsFrom ? { ...result, adoptsFrom } : result;
}

function markdownTitle(
  model: { title?: string | null; name?: string | null } | null | undefined,
): string {
  return model?.title ?? model?.name ?? 'Untitled markdown';
}

class Head extends Component<typeof MarkdownDef> {
  get title() {
    return markdownTitle(this.args.model);
  }

  get description() {
    return this.args.model?.excerpt;
  }

  <template>
    {{! template-lint-disable no-forbidden-elements }}
    <title data-test-card-head-title>{{this.title}}</title>

    <meta property='og:title' content={{this.title}} />
    <meta name='twitter:title' content={{this.title}} />
    <meta property='og:url' content={{@model.id}} />

    {{#if this.description}}
      <meta name='description' content={{this.description}} />
      <meta property='og:description' content={{this.description}} />
      <meta name='twitter:description' content={{this.description}} />
    {{/if}}

    <meta name='twitter:card' content='summary' />
    <meta property='og:type' content='article' />
  </template>
}

export class MarkdownDef extends FileDef {
  static displayName = 'Markdown';
  static icon = MarkdownIcon;
  static acceptTypes = '.md,.markdown';

  // A `.md` served without (or with an uninformative) content type would route
  // to a generic profile by extension alone, so pin the document axes the four
  // shells present — the family, the labeled kind, and the text renderer — off
  // the class rather than depending on every instance carrying `text/markdown`.
  static fileFamily = 'document';
  static fileKind = 'Markdown';
  static previewKind = 'markdown';
  static previewAdapter = 'text';
  static previewSource = 'extracted';

  @field title = contains(StringField);
  @field excerpt = contains(StringField);
  @field content = contains(StringField);
  // Surfaced by the shells as an isolated inspector row; the hero fact for a
  // markdown file is its word count, computed by the shared projection.
  @field lineCount = contains(NumberField);

  // The frontmatter's `boxel.kind`, surfaced as a direct, indexed field so
  // skills are findable via `searchFiles({ filter: { eq: { kind: 'skill' } } })`.
  // Empty for plain markdown.
  @field kind = contains(StringField);

  // The file's parsed YAML frontmatter. `rawContent` holds the whole thing as
  // JSON; when `boxel.kind` names a recognized kind (e.g. `skill`) this
  // rehydrates as the matching `FrontmatterField` subclass (e.g.
  // `SkillFrontmatterField`) via `meta.fields.frontmatter.adoptsFrom`, set in
  // `extractAttributes`.
  @field frontmatter = contains(FrontmatterField);

  @field cardReferenceUrls = containsMany(StringField, {
    computeVia: function (this: MarkdownDef) {
      if (!this.content) {
        return [];
      }
      return extractCardReferenceUrls(this.content, this.id ?? '');
    },
  });

  @field linkedCards = linksToMany(CardDef, {
    query: {
      filter: {
        in: { id: '$this.cardReferenceUrls' },
      },
    },
  });

  @field fileReferenceUrls = containsMany(StringField, {
    computeVia: function (this: MarkdownDef) {
      if (!this.content) {
        return [];
      }
      return extractFileReferenceUrls(this.content, this.id ?? '');
    },
  });

  // Resolve by `url` rather than `id`: a FileDef's search doc is its
  // extractAttributes output ({ url, name, contentType, ... }) and carries no
  // queryable `id` (unlike CardDef instances), so `in: { id }` never matches.
  @field linkedFiles = linksToMany(FileDef, {
    query: {
      filter: {
        in: { url: '$this.fileReferenceUrls' },
      },
    },
  });

  // The bespoke isolated/embedded/fitted/atom are gone: MarkdownDef now inherits
  // the four shared shells from FileDef and supplies only the renderer they
  // mount, so identity, facts, budgets, and state handling stay in one place
  // across every file family.
  static previewComponent = MarkdownPreview;
  static head: BaseDefComponent = Head;

  // CS-10787: markdown files already are markdown, so pass the content
  // through verbatim rather than wrapping in a fenced block that would
  // double-render when consumed.
  static markdown: BaseDefComponent = class Markdown extends Component<
    typeof MarkdownDef
  > {
    get text() {
      return this.args.model?.content ?? '';
    }
    <template>{{this.text}}</template>
  };

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    // `toolContext` is the owner-carrying context index-time tool schema
    // generation constructs tool classes with; only the indexing path
    // provides one (see `FromFrontmatterContext`).
    options: { contentHash?: string; toolContext?: ToolContext } = {},
  ): Promise<
    SerializedFile<{
      title: string;
      excerpt: string;
      content: string;
      lineCount: number;
      cardReferenceUrls: string[];
      fileReferenceUrls: string[];
      // The frontmatter's `boxel.kind`, as a direct searchable field (e.g.
      // `searchFiles({ filter: { eq: { kind: 'skill' } } })`).
      kind?: string;
      // The `frontmatter` field value: `{ rawContent, … }`, typed by
      // `boxel.kind` via the registry.
      frontmatter?: Record<string, unknown>;
    }>
  > {
    return extractMarkdownAttributes(url, getStream, options, mapFrontmatter);
  }
}

export default MarkdownDef;

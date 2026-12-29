import { extractHtmlFileAttributes } from '@cardstack/runtime-common/file-extract/text';
import FileCodeIcon from '@cardstack/boxel-icons/file-code';
import { StringField, contains, field } from './card-api';
import { FileDef, type ByteStream, type SerializedFile } from './file-api';
import { HtmlMetadataField } from './file-formats/metadata-fields';
import { HtmlPreview } from './file-formats/html-preview';
import type { HtmlDocumentMetadata } from './html-meta-extractor';

// A browser document, not a code file or a prose file: it has a rendered form
// (safe inside a sandboxed frame) and an inspectable source form, and its
// metadata describes DOM shape rather than syntax. The four formats come from
// FileDef's shared shells; this class supplies only its renderer and the
// structural facts the extract persists — never a second copy of the source,
// which the preview fetches at view time.
export class HtmlDef extends FileDef {
  static displayName = 'HTML File';
  static icon = FileCodeIcon;
  static acceptTypes = '.html,.htm,text/html';

  @field title = contains(StringField);
  @field excerpt = contains(StringField);
  @field htmlMetadata = contains(HtmlMetadataField);

  static previewComponent = HtmlPreview;

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string } = {},
  ): Promise<
    SerializedFile<{
      title: string;
      excerpt: string;
      htmlMetadata: HtmlDocumentMetadata;
    }>
  > {
    return extractHtmlFileAttributes(url, getStream, options);
  }
}

export default HtmlDef;

import FileTypePdfIcon from '@cardstack/boxel-icons/file-type-pdf';
import { FileDef, contains, field } from './card-api';
import type { ByteStream, SerializedFile } from './file-api';
import { DocumentInfoField } from './file-formats/metadata-fields';
import { PDF_FAMILY_CAPTURES } from './file-formats/pdf-captures';
import { PdfViewer } from './file-formats/pdf-viewer';
import { extractPdfAttributes } from '@cardstack/runtime-common/file-extract/document';
import type { DocumentInfo } from './pdf-meta-extractor';
import type { FilePreviewComponent } from './file-formats/file-preview-stage';

// The PDF family. The four shared shells mount a native page viewer (embedded
// and isolated) and a placeholder page in the budgeted fitted cell; the family
// supplies that renderer and the document metadata read from the file's Info
// dictionary and page tree.
//
// The metadata field and the icon live here rather than in `card-api` so only
// realms that actually hold PDFs pay for the modules, matching how
// `ImageDef`/`AudioDef` keep their own fields off every card's dependency graph.

export class PdfDef extends FileDef {
  static displayName = 'PDF Document';
  static icon = FileTypePdfIcon;
  static acceptTypes = '.pdf,application/pdf';
  // A PDF served without a useful content type would otherwise route to a
  // generic profile by extension alone, so pin the axes the four shells present
  // rather than depending on every instance carrying `application/pdf`.
  static fileFamily = 'document';
  static fileKind = 'PDF document';
  static previewKind = 'pdf';
  static previewAdapter = 'document';
  static previewSource = 'native';

  // How long the document is, what it calls itself, and who made it — read from
  // the Info dictionary and page tree during the extract pass. Surfaced by the
  // shells as the "N pages" hero fact and the isolated inspector's Document
  // group. Empty for an encrypted PDF, whose Info strings are ciphertext.
  @field documentInfo = contains(DocumentInfoField);

  // The four formats come from FileDef's shared shells; the family supplies only
  // the renderer that draws the pages — a native `<object>` viewer.
  static previewComponent: FilePreviewComponent = PdfViewer;

  // The fitted first-page poster: a capture-only render of page 1, keyed on
  // the file's bytes and flagged useAsThumbnail, so the fitted cell and the
  // thumbnail chain show the real page while the viewer stays engine-free.
  static captures = PDF_FAMILY_CAPTURES;

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<{ documentInfo?: DocumentInfo }>> {
    return extractPdfAttributes(url, getStream, options);
  }
}

export default PdfDef;

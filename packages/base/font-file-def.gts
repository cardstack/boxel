import TypeIcon from '@cardstack/boxel-icons/type';
import { FileDef, contains, field } from './card-api';
import type { ByteStream, SerializedFile } from './file-api';
import { FontMetadataField } from './file-formats/metadata-fields';
import { FontSpecimen } from './file-formats/font-specimen';
import { extractFontAttributes } from '@cardstack/runtime-common/file-extract/font';
import type { FontMetadata } from './font-meta-extractor';
import type { FilePreviewComponent } from './file-formats/file-preview-stage';

// The font family. Web fonts (WOFF2/WOFF) and desktop fonts (TTF/OTF) share one
// renderer and one metadata shape because, once the container is unwrapped, they
// are the same sfnt tables — so the four shared shells mount a single live
// specimen for every subclass, and only the labeled kind differs per extension.
//
// The metadata field and the specimen icon live here rather than in `card-api`
// so only realms that actually hold fonts pay for the font modules, matching how
// `ImageDef`/`AudioDef` keep their own fields off every card's dependency graph.

export class FontDef extends FileDef {
  static displayName = 'Font';
  static icon = TypeIcon;
  static acceptTypes = 'font/*';
  // A font served without a useful content type would otherwise route to a
  // generic profile by extension alone, so pin the family the four shells
  // present rather than depending on every instance carrying a `font/*` type.
  static fileFamily = 'font';

  // What the face says about itself, read from its own sfnt tables during the
  // extract pass. Empty for a WOFF2, whose tables are Brotli-compressed and
  // can't be read in the browser extract environment; the specimen renders
  // regardless. Surfaced by the shells as hero facts and the isolated
  // inspector's font-metadata group.
  @field fontMetadata = contains(FontMetadataField);

  // The four formats come from FileDef's shared shells; the family supplies only
  // the renderer that draws the type — a live FontFace specimen.
  static previewComponent: FilePreviewComponent = FontSpecimen;

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<{ fontMetadata?: FontMetadata }>> {
    return extractFontAttributes(url, getStream, options);
  }
}

export default FontDef;

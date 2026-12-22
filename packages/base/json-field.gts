import { fieldSerializer, primitive } from '@cardstack/runtime-common';
import { FieldDef } from './card-api';

// A field whose value is an arbitrary JSON object, round-tripped as-is. The
// `json` serializer keeps it out of the search index: it backs loosely-typed
// blobs (command payloads, raw frontmatter) that shouldn't bloat the index,
// and the typed query engine can't filter arbitrary nested JSON paths anyway.
// Callers that need to filter project the searchable parts into their own
// typed fields.
export class JsonField extends FieldDef {
  static displayName = 'JSON';
  static [primitive]: Record<string, any>;
  static [fieldSerializer] = 'json';
}

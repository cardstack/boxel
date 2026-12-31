import type { RealmResourceIdentifier } from '@cardstack/runtime-common';

import {
  contains,
  linksToMany,
  field,
  CardDef,
} from '@cardstack/base/card-api';
import { FileDef } from '@cardstack/base/file-api';
import StringField from '@cardstack/base/string';

export class FileQueryCard extends CardDef {
  @field nameFilter = contains(StringField);
  @field matchingFiles = linksToMany(FileDef, {
    query: {
      filter: {
        type: {
          module: '@cardstack/base/card-api' as RealmResourceIdentifier,
          name: 'FileDef',
        },
      },
      realm: '$REALM',
    },
  });
}

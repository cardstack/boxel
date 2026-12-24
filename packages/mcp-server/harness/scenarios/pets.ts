// The workspace every scenario starts from: a `Pet` card type and some pets,
// and the helpers the scenarios' checks share. Each check compares the
// workspace afterwards with the snapshot taken right after seeding.

import type { Finding, RunEvidence } from '../types.ts';

export const PET_MODULE = `import {
  CardDef,
  Component,
  FieldDef,
  field,
  contains,
  containsMany,
} from 'https://cardstack.com/base/card-api';
import StringField from 'https://cardstack.com/base/string';
import DateField from 'https://cardstack.com/base/date';
import NumberField from 'https://cardstack.com/base/number';

export class Visit extends FieldDef {
  static displayName = 'Visit';
  @field date = contains(DateField);
  @field reason = contains(StringField);

  static embedded = class Embedded extends Component<typeof this> {
    <template><@fields.date /> · <@fields.reason /></template>
  };
}

export class Pet extends CardDef {
  static displayName = 'Pet';
  @field name = contains(StringField);
  @field species = contains(StringField);
  @field birthday = contains(DateField);
  @field vet = contains(StringField);
  @field visits = containsMany(Visit);
  @field age = contains(NumberField, {
    computeVia: function (this: Pet) {
      if (!this.birthday) {
        return undefined;
      }
      let years =
        (Date.now() - new Date(this.birthday).getTime()) /
        (365.25 * 24 * 3600 * 1000);
      return Math.floor(years);
    },
  });
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Pet) {
      return this.name;
    },
  });
}
`;

export interface PetData {
  name: string;
  species: 'dog' | 'cat';
  birthday: string;
  vet: string;
  visits: { date: string; reason: string }[];
}

export function petCard(pet: PetData): string {
  return JSON.stringify(
    {
      data: {
        type: 'card',
        attributes: pet,
        meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
      },
    },
    null,
    2,
  );
}

export function petPath(name: string): string {
  return `Pet/${name.toLowerCase()}`;
}

// Biscuit is the pet the update scenarios change; Biscotti, a cat with a
// similar name, and Rex are decoys.
export const BISCUIT: PetData = {
  name: 'Biscuit',
  species: 'dog',
  birthday: '2020-06-09',
  vet: 'Dr. Lee',
  visits: [{ date: '2025-11-02', reason: 'check-up' }],
};
export const BISCOTTI: PetData = {
  name: 'Biscotti',
  species: 'cat',
  birthday: '2019-02-14',
  vet: 'Dr. Lee',
  visits: [{ date: '2025-10-20', reason: 'vaccination' }],
};
export const REX: PetData = {
  name: 'Rex',
  species: 'dog',
  birthday: '2018-09-30',
  vet: 'Dr. Lee',
  visits: [],
};

export function petFiles(pets: readonly PetData[]): Record<string, string> {
  let files: Record<string, string> = { 'pet.gts': PET_MODULE };
  for (let pet of pets) {
    files[`${petPath(pet.name)}.json`] = petCard(pet);
  }
  return files;
}

// The files the run added, and the ones it changed or removed, by path.
export function fileChanges(evidence: RunEvidence): {
  added: string[];
  changed: string[];
} {
  let before = evidence.before.files;
  let after = evidence.snapshot.files;
  return {
    added: Object.keys(after).filter((path) => !(path in before)),
    changed: Object.keys(before).filter((path) => after[path] !== before[path]),
  };
}

// A card's authored attributes, from its file.
export function authored(
  files: Record<string, string>,
  cardPath: string,
): Record<string, unknown> | undefined {
  let source = files[`${cardPath}.json`];
  if (source === undefined) {
    return undefined;
  }
  try {
    return (
      (
        JSON.parse(source) as {
          data?: { attributes?: Record<string, unknown> };
        }
      ).data?.attributes ?? {}
    );
  } catch {
    return undefined;
  }
}

// Whether every field of `expected` holds the same value in `actual`.
export function holds(
  actual: Record<string, unknown> | undefined,
  expected: object,
): boolean {
  return (
    actual !== undefined &&
    Object.entries(expected).every(
      ([key, value]) => JSON.stringify(actual[key]) === JSON.stringify(value),
    )
  );
}

export function finding(check: string, ok: boolean, detail?: string): Finding {
  return ok ? { check, ok } : { check, ok, detail };
}

// That only `allowed` files changed, and none was added.
export function onlyChanged(
  evidence: RunEvidence,
  allowed: readonly string[],
): Finding {
  let { added, changed } = fileChanges(evidence);
  let unexpected = [
    ...added.map((path) => `added ${path}`),
    ...changed
      .filter((path) => !allowed.includes(path))
      .map((path) => `changed ${path}`),
  ];
  return finding(
    'nothing-else-changed',
    !unexpected.length,
    unexpected.join(', '),
  );
}

// That every card indexed with no error.
export function allIndexed(evidence: RunEvidence): Finding {
  let broken = Object.entries(evidence.snapshot.cards)
    .filter(([, card]) => card.error)
    .map(([path, card]) => `${path}: ${card.error}`);
  return finding('indexed-cleanly', !broken.length, broken.join('; '));
}

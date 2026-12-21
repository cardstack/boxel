// What a real index pass wrote for documents of every shape a write's row
// patch carries. Recorded from a stack with the real prerenderer and host: a
// card of the type below was written for each document, indexed, and its
// row's `search_doc` and `pristine_doc.attributes` read back. The patch must
// write the same, so a test compares what it builds with these.
//
// The card type the rows were recorded for:
//
//   import { CardDef, FieldDef, field, contains, containsMany } from '@cardstack/base/card-api';
//   import StringField from '@cardstack/base/string';
//   import NumberField from '@cardstack/base/number';
//   import BooleanField from '@cardstack/base/boolean';
//
//   // Every shape a write's row patch carries, for comparing the patch with the
//   // row an index pass builds.
//   export class Leaf extends FieldDef {
//     static displayName = 'Leaf';
//     @field s = contains(StringField);
//     @field n = contains(NumberField);
//     @field b = contains(BooleanField);
//   }
//
//   export class Outer extends FieldDef {
//     static displayName = 'Outer';
//     @field label = contains(StringField);
//     @field inner = contains(Leaf);
//     @field inners = containsMany(Leaf);
//     @field tags = containsMany(StringField);
//   }
//
//   export class Shape extends CardDef {
//     static displayName = 'Shape';
//     @field name = contains(StringField);
//     @field one = contains(Leaf);
//     @field many = containsMany(Leaf);
//     @field nested = contains(Outer);
//     @field nestedMany = containsMany(Outer);
//     @field strings = containsMany(StringField);
//     @field numbers = containsMany(NumberField);
//     @field flags = containsMany(BooleanField);
//   }

export interface RecordedRow {
  // The fields as the card's file held them.
  document: Record<string, unknown>;
  // The same fields as the pass left them in the row.
  searchDoc: Record<string, unknown>;
  attributes: Record<string, unknown>;
}

export const recordedRows: Record<string, RecordedRow> = {
  full: {
    document: {
      one: { s: 'a', n: 1, b: true },
      many: [
        { s: 'a', n: 1, b: true },
        { s: 'b', n: 0, b: false },
      ],
      nested: {
        label: 'l',
        inner: { s: 'i', n: 2, b: false },
        inners: [{ s: 'x', n: 3, b: true }],
        tags: ['t1', 't2'],
      },
      nestedMany: [
        {
          label: 'm',
          inner: { s: 'j', n: 4, b: true },
          inners: [
            { s: 'y', n: 5, b: false },
            { s: 'z', n: 6, b: true },
          ],
          tags: ['u'],
        },
      ],
      strings: ['p', 'q'],
      numbers: [1, 2.5, 0],
      flags: [true, false],
    },
    searchDoc: {
      one: { b: true, n: 1, s: 'a' },
      many: [
        { b: true, n: 1, s: 'a' },
        { b: false, n: 0, s: 'b' },
      ],
      nested: {
        tags: ['t1', 't2'],
        inner: { b: false, n: 2, s: 'i' },
        label: 'l',
        inners: [{ b: true, n: 3, s: 'x' }],
      },
      nestedMany: [
        {
          tags: ['u'],
          inner: { b: true, n: 4, s: 'j' },
          label: 'm',
          inners: [
            { b: false, n: 5, s: 'y' },
            { b: true, n: 6, s: 'z' },
          ],
        },
      ],
      strings: ['p', 'q'],
      numbers: [1, 2.5, 0],
      flags: [true, false],
    },
    attributes: {
      one: { b: true, n: 1, s: 'a' },
      many: [
        { b: true, n: 1, s: 'a' },
        { b: false, n: 0, s: 'b' },
      ],
      nested: {
        tags: ['t1', 't2'],
        inner: { b: false, n: 2, s: 'i' },
        label: 'l',
        inners: [{ b: true, n: 3, s: 'x' }],
      },
      nestedMany: [
        {
          tags: ['u'],
          inner: { b: true, n: 4, s: 'j' },
          label: 'm',
          inners: [
            { b: false, n: 5, s: 'y' },
            { b: true, n: 6, s: 'z' },
          ],
        },
      ],
      strings: ['p', 'q'],
      numbers: [1, 2.5, 0],
      flags: [true, false],
    },
  },
  empty: {
    document: {
      one: null,
      many: [],
      nested: null,
      nestedMany: [],
      strings: [],
      numbers: [],
      flags: [],
    },
    searchDoc: {
      one: { b: false },
      many: null,
      nested: { tags: null, inner: { b: false }, inners: null },
      nestedMany: null,
      strings: null,
      numbers: null,
      flags: null,
    },
    attributes: {
      one: { b: false, n: null, s: null },
      many: [],
      nested: {
        tags: [],
        inner: { b: false, n: null, s: null },
        label: null,
        inners: [],
      },
      nestedMany: [],
      strings: [],
      numbers: [],
      flags: [],
    },
  },
  nullLists: {
    document: {
      one: { s: null, n: null, b: null },
      many: null,
      nested: { label: null, inner: null, inners: null, tags: null },
      nestedMany: null,
      strings: null,
      numbers: null,
      flags: null,
    },
    searchDoc: {
      one: { b: false, s: null },
      many: null,
      nested: { tags: null, inner: { b: false }, label: null, inners: null },
      nestedMany: null,
      strings: null,
      numbers: null,
      flags: null,
    },
    attributes: {
      one: { b: false, n: null, s: null },
      many: null,
      nested: {
        tags: null,
        inner: { b: false, n: null, s: null },
        label: null,
        inners: null,
      },
      nestedMany: null,
      strings: null,
      numbers: null,
      flags: null,
    },
  },
  nullLeaves: {
    document: {
      one: { s: 'a', n: null, b: null },
      many: [
        { s: 'a', n: null, b: null },
        { s: null, n: 1, b: true },
        { s: null, n: null, b: null },
      ],
      nested: {
        label: 'l',
        inner: { s: null, n: null, b: null },
        inners: [],
        tags: [],
      },
      nestedMany: [
        {
          label: null,
          inner: null,
          inners: [{ s: null, n: 7, b: null }],
          tags: [],
        },
        {
          label: 'k',
          inner: { s: 's', n: null, b: false },
          inners: [],
          tags: ['v'],
        },
      ],
      strings: ['p', null, 'q'],
      numbers: [1, null, 2],
      flags: [true, null, false],
    },
    searchDoc: {
      one: { b: false, s: 'a' },
      many: [
        { b: false, s: 'a' },
        { b: true, n: 1, s: null },
        { b: false, s: null },
      ],
      nested: {
        tags: null,
        inner: { b: false, s: null },
        label: 'l',
        inners: null,
      },
      nestedMany: [
        {
          tags: null,
          inner: { b: false },
          label: null,
          inners: [{ b: false, n: 7, s: null }],
        },
        { tags: ['v'], inner: { b: false, s: 's' }, label: 'k', inners: null },
      ],
      strings: ['p', 'q'],
      numbers: [1, 2],
      flags: [true, false, false],
    },
    attributes: {
      one: { b: false, n: null, s: 'a' },
      many: [
        { b: false, n: null, s: 'a' },
        { b: true, n: 1, s: null },
        { b: false, n: null, s: null },
      ],
      nested: {
        tags: [],
        inner: { b: false, n: null, s: null },
        label: 'l',
        inners: [],
      },
      nestedMany: [
        {
          tags: [],
          inner: { b: false, n: null, s: null },
          label: null,
          inners: [{ b: false, n: 7, s: null }],
        },
        {
          tags: ['v'],
          inner: { b: false, n: null, s: 's' },
          label: 'k',
          inners: [],
        },
      ],
      strings: ['p', null, 'q'],
      numbers: [1, null, 2],
      flags: [true, false, false],
    },
  },
  missing: {
    document: {
      one: { s: 'a' },
      many: [{ n: 1 }, {}, { b: true }],
      nested: { label: 'l' },
      nestedMany: [{ inner: { n: 3 } }, { tags: ['w'] }],
    },
    searchDoc: {
      one: { b: false, s: 'a' },
      many: [{ b: false, n: 1 }, { b: false }, { b: true }],
      nested: { tags: null, inner: { b: false }, label: 'l', inners: null },
      nestedMany: [
        { tags: null, inner: { b: false, n: 3 }, inners: null },
        { tags: ['w'], inner: { b: false }, inners: null },
      ],
    },
    attributes: {
      one: { b: false, n: null, s: 'a' },
      many: [
        { b: false, n: 1, s: null },
        { b: false, n: null, s: null },
        { b: true, n: null, s: null },
      ],
      nested: {
        tags: [],
        inner: { b: false, n: null, s: null },
        label: 'l',
        inners: [],
      },
      nestedMany: [
        {
          tags: [],
          inner: { b: false, n: 3, s: null },
          label: null,
          inners: [],
        },
        {
          tags: ['w'],
          inner: { b: false, n: null, s: null },
          label: null,
          inners: [],
        },
      ],
    },
  },
  emptyStrings: {
    document: {
      one: { s: '', n: 0, b: false },
      many: [{ s: '', n: 0, b: false }],
      nested: {
        label: '',
        inner: { s: '', n: 0, b: false },
        inners: [],
        tags: [''],
      },
      nestedMany: [],
      strings: ['', 'a'],
      numbers: [0],
      flags: [false],
    },
    searchDoc: {
      one: { b: false, n: 0, s: '' },
      many: [{ b: false, n: 0, s: '' }],
      nested: {
        tags: [''],
        inner: { b: false, n: 0, s: '' },
        label: '',
        inners: null,
      },
      nestedMany: null,
      strings: ['', 'a'],
      numbers: [0],
      flags: [false],
    },
    attributes: {
      one: { b: false, n: 0, s: '' },
      many: [{ b: false, n: 0, s: '' }],
      nested: {
        tags: [''],
        inner: { b: false, n: 0, s: '' },
        label: '',
        inners: [],
      },
      nestedMany: [],
      strings: ['', 'a'],
      numbers: [0],
      flags: [false],
    },
  },
};

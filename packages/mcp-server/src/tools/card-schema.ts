// `boxel_card_schema`: the fields of one card, field or file type, as the
// realm that holds its module records them. A thin wrapper over
// `RealmAccess.readDefinition` (ADR 057 §1.1): the realm decides who may read
// the definition, reads it from its cache or builds it, and refuses a read it
// can't make in time as `unavailable`, and the tool passes its answer, or its
// refusal, on (ADR 057 §1.2).
//
// A definition records no field descriptions, so the answer names the module
// and the description tells the model to read its source for what a field
// means. The operations the type declares are listed with their base and
// params, for `boxel_invoke_operation` to run.

import type { McpTool } from '../types.ts';
import { isRealmRefusal, type RealmRefusal } from '../realm-access.ts';
import { boundedResult } from '../limits.ts';
import { refusedResult } from '../tool-results.ts';

export const CARD_SCHEMA_TOOL_NAME = 'boxel_card_schema';

const TITLE = 'Card schema';

// One field of the type, as its definition records it.
export interface SchemaField {
  name: string;
  type: string;
  fieldOrCard: unknown;
  isPrimitive: boolean;
  isComputed: boolean;
}

export const cardSchemaTool: McpTool = {
  scope: 'boxel:read',
  differs:
    "No script call reads a type's fields; a script reads the `.gts`. This answers each field's name, kind and type from the definition the realm built, with no descriptions: read the `.gts` for what a field means.",
  definition: {
    name: CARD_SCHEMA_TOOL_NAME,
    title: TITLE,
    description: [
      "Lists the fields of a card type, or of a field or file type: each field's name and kind. Call it before reading or writing a card whose fields you don't know.",
      'Rules:',
      "- `module` and `name` are the type's, as a card's `type` gives them in `boxel_search_cards`: the module's URL (with or without `.gts`) or its short form such as `@cardstack/base/string`, and the name the module exports the type under.",
      "- `kind` is `card-def`, `field-def` or `file-def`. The type's own fields and the ones it inherits are listed.",
      "- A field's `type` is `contains` (one value), `containsMany` (a list of values), `linksTo` (a link to one card) or `linksToMany` (links to several cards).",
      "- `fieldOrCard` is the field's own type, or for a link the card type it links to, as `{ module, name }`: pass it here to see that type's fields. `isPrimitive` is true for a value with no fields of its own, such as a string or a number.",
      '- `isComputed: true` marks a field the card computes from its other fields: it is read, never written.',
      '- `operations` lists the operations the type declares, each with its `base` (the built-in behavior it runs, such as `query` or `transform`) and its `params`. Run one with `boxel_invoke_operation`. Every card also has the built-in ones (`read`, `update`, `delete`, …), which are not listed.',
      "- Fields have no descriptions. For what a field means, read the module's source: a module at a URL is the file at that URL followed by `.gts`, in the same folder (`<workspace>/pet` is `pet.gts`).",
      "- Refused `forbidden`: you may not read the workspace's code. A workspace that shares only some of its cards with you keeps its definitions to itself.",
      "- Refused `unavailable`: the definition couldn't be read just now; `next` says when to call again. A definition the realm has to build first is rate-limited.",
      "- `truncated` is true when the fields were cut short to fit the result's size limit, and `cut` names the fields left out.",
      '- Safe to call again: it changes nothing.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        module: {
          type: 'string',
          description:
            "The type's module: its URL, or a short form such as `@cardstack/base/string`.",
        },
        name: {
          type: 'string',
          description: 'The name the module exports the type under.',
        },
      },
      required: ['module', 'name'],
      additionalProperties: false,
    },
    annotations: {
      title: TITLE,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, { realmAccess, limits }) {
    let { module, name } = args;
    if (typeof module !== 'string' || module.trim() === '') {
      return refusedResult(
        invalid("`module` must be the type's module, as a URL or short form"),
        report,
      );
    }
    if (typeof name !== 'string' || name.trim() === '') {
      return refusedResult(
        invalid('`name` must be the name the module exports the type under'),
        report,
      );
    }
    let outcome = await realmAccess.readDefinition(
      { module: module.trim(), name: name.trim() },
      caller,
    );
    if (isRealmRefusal(outcome)) {
      return refusedResult(outcome, report);
    }
    let { data } = outcome;
    let attributes =
      (data && !Array.isArray(data) ? data.attributes : undefined) ?? {};
    return boundedResult<'fields', SchemaField>(
      {
        module:
          typeof attributes.module === 'string'
            ? attributes.module
            : module.trim(),
        name:
          typeof attributes.name === 'string' ? attributes.name : name.trim(),
        kind: attributes.kind,
        displayName: attributes.displayName ?? null,
        operations: operationsOf(attributes.operations),
        fields: fieldsOf(attributes.fields),
      },
      'fields',
      report,
      limits,
      { cutAs: (field) => field.name },
    );
  },
};

// Each field as the definition records it, with only what the tool answers.
function fieldsOf(fields: unknown): SchemaField[] {
  if (!Array.isArray(fields)) {
    return [];
  }
  return fields.flatMap((field) => {
    if (typeof field !== 'object' || field === null) {
      return [];
    }
    let { name, type, fieldOrCard, isPrimitive, isComputed } = field as Record<
      string,
      unknown
    >;
    if (typeof name !== 'string' || typeof type !== 'string') {
      return [];
    }
    return [
      {
        name,
        type,
        fieldOrCard,
        isPrimitive: isPrimitive === true,
        isComputed: isComputed === true,
      },
    ];
  });
}

// One operation the type declares, as its definition records it.
export interface SchemaOperation {
  name: string;
  base: string;
  params?: Record<string, unknown>;
}

function operationsOf(operations: unknown): SchemaOperation[] {
  if (!Array.isArray(operations)) {
    return [];
  }
  return operations.flatMap((operation) => {
    let { name, base, params } = (operation ?? {}) as Record<string, unknown>;
    if (typeof name !== 'string' || typeof base !== 'string') {
      return [];
    }
    return [
      {
        name,
        base,
        ...(typeof params === 'object' && params !== null
          ? { params: params as Record<string, unknown> }
          : {}),
      },
    ];
  });
}

function invalid(message: string): RealmRefusal {
  return { refused: 'invalid-input', message };
}

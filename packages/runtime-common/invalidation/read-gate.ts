// Whether a card read has to wait for the index passes its requester's
// writes are behind.
//
// Without derived fields, a writer's next read waits for the pass that indexes the
// write, because until then the index row holds what the card held before.
// With derived fields, the stored fields a write changed are put into the row as
// soon as the write is durable, and the owners whose rules read the card are
// refreshed from there. So once that patch has committed the rows already
// hold what was written, and the pass has only the card's computed fields
// and its HTML left to bring. A read does not wait for those.
//
// A write the refresher could not patch in full still holds the reads of the cards
// it wrote for the pass: one a later write overtook, one whose row records a
// failed pass or could not be built, and one that changed a field the patch
// leaves to the pass. It holds no read of any other card.

import type { CardWriteOutcome } from './write.ts';

// The passes a read of one card might wait for. A pass behind a write
// the refresher took holds nothing but the cards that write changed: an owner
// whose derived field reads the written card is refreshed from the patched
// row, not by that pass, so its read has nothing to wait for there. A pass
// that is not the refresher's holds every read, as it does with derived fields off.
export function passesHolding<Pass extends PendingPass & { urls: string[] }>(
  passes: Pass[],
  cardURL: string,
): Pass[] {
  let card = cardURL.replace(/\.json$/, '');
  return passes.filter(
    (pass) =>
      !pass.rowsRight ||
      pass.urls.some((url) => url.replace(/\.json$/, '') === card),
  );
}

// One index pass a read might wait for.
export interface PendingPass {
  // Resolves when the pass has landed or failed.
  landed: Promise<void>;
  // Given for a pass whose every change is a card its write handed to
  // the refresher. Resolves once the write's patch has committed or failed: true
  // when every card's row holds what the write stored.
  rowsRight?: Promise<boolean>;
}

// Whether one written card's index row holds everything the write stored.
// A field the patch left to the pass counts against it, unless the write
// left that field empty (or without it) and the document it replaced held it
// empty too (or not at all): the pass then builds the row's form of it from
// nothing, as before, and brings nothing new. A client that sends every field of the card, including ones
// it never set, writes such fields on every save (the `cardInfo` every card
// has, with its markdown notes, is one).
export function rowIsRight(
  card: Pick<CardWriteOutcome, 'row' | 'leftOut'> & {
    // The fields of the document the write replaced, and of the one it
    // left. Without them every left-out field counts.
    before?: FieldsOf;
    after?: FieldsOf;
  },
): boolean {
  return (
    card.leftOut.every(
      ({ field }) =>
        card.after !== undefined &&
        // Only a field one of the two documents names: a computed one is in
        // neither, and the pass decides its form however it was before.
        (names(card.after, field) || names(card.before, field)) &&
        emptyIn(card.before, field) &&
        emptyIn(card.after, field),
    ) &&
    (card.row === 'patched' ||
      card.row === 'unchanged' ||
      card.row === 'created' ||
      card.row === 'removed')
  );
}

// The parts of a card document the read gate looks at.
export interface FieldsOf {
  attributes?: Record<string, unknown>;
  relationships?: Record<string, unknown>;
}

// Whether a document holds nothing for `field`: no key, null, or a compound
// or link whose every part is nothing. A list is not empty here, because an
// empty list and a missing one have different forms in a row.
function emptyIn(fields: FieldsOf | undefined, field: string): boolean {
  let links = linksOf(fields, field);
  return (
    isNothing(fields?.attributes?.[field]) &&
    links.every(([, value]) => isNothing(value))
  );
}

function names(fields: FieldsOf | undefined, field: string): boolean {
  return (
    field in (fields?.attributes ?? {}) || linksOf(fields, field).length > 0
  );
}

function linksOf(
  fields: FieldsOf | undefined,
  field: string,
): [string, unknown][] {
  return Object.entries(fields?.relationships ?? {}).filter(
    ([key]) => key === field || key.startsWith(`${field}.`),
  );
}

function isNothing(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.values(value as Record<string, unknown>).every(isNothing);
}

// True when none of these passes needs waiting for: each is either landed or
// behind a write whose rows the refresher has patched in full. False when one is
// not the refresher's, when a patch left something to its pass, or when a patch has
// not said either way by `deadline` (milliseconds since the epoch).
export async function rowsAlreadyRight(
  passes: PendingPass[],
  deadline: number,
): Promise<boolean> {
  if (passes.some((pass) => !pass.rowsRight)) {
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = new Promise<boolean>((resolve) => {
    timer = setTimeout(
      () => resolve(false),
      Math.max(0, deadline - Date.now()),
    );
  });
  try {
    let each = await Promise.race([
      Promise.all(
        passes.map((pass) =>
          Promise.race([
            pass.rowsRight!.catch(() => false),
            pass.landed.then(
              () => true,
              () => true,
            ),
          ]),
        ),
      ),
      late.then(() => [false]),
    ]);
    return each.every(Boolean);
  } finally {
    clearTimeout(timer);
  }
}

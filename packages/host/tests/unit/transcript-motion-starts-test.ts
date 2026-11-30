import { module, test } from 'qunit';

import {
  startsOf,
  watchScroll,
} from '@cardstack/host/components/ai-assistant/motion/transcript-motion';

type Changeset = Parameters<typeof startsOf>[0];

interface FakeScroller {
  scrollTop: number;
  following: boolean;
}

interface Message {
  type: 'kept' | 'inserted';
  /** top of the message's new place */
  y: number;
  height: number;
  /** how far it moved down on screen in the pass (kept messages) */
  moved?: number;
}

// a scroller as startsOf reads it: its scroll position and whether the
// transcript follows. startsOf remembers what it saw of a scroller by its
// element, so every pass over one scroller hands it the same element.
const scrollerElements = new WeakMap<FakeScroller, object>();
function scrollerElement(scroller: FakeScroller) {
  let element = scrollerElements.get(scroller);
  if (!element) {
    element = {
      get scrollTop() {
        return scroller.scrollTop;
      },
      getAttribute: (name: string) =>
        name === 'data-following' ? String(scroller.following) : null,
      addEventListener() {},
    };
    scrollerElements.set(scroller, element);
  }
  return element;
}

// one pass over hand-built sprites, every one inside the scroller
function pass(scroller: FakeScroller, messages: Message[]) {
  let element = scrollerElement(scroller);
  let sprites = messages.map((m) => ({
    type: m.type,
    role: 'message',
    element: { closest: () => element },
    final: { page: { y: m.y, height: m.height } },
    delta: m.type === 'kept' ? { y: m.moved ?? 0 } : undefined,
  }));
  let changeset = { sprites: () => sprites } as unknown as Changeset;
  let starts = startsOf(changeset);
  return sprites.map((s) => starts.get(s as never)!.y);
}

module('Unit | transcript motion starts', function () {
  test('a message that grew leaves the ones below it starting at 0', function (assert) {
    let scroller = { scrollTop: 0, following: false };
    pass(scroller, [{ type: 'kept', y: 0, height: 100 }]);
    // the first message grew by 40, so the two below it moved down by 40
    let starts = pass(scroller, [
      { type: 'kept', y: 0, height: 140 },
      { type: 'kept', y: 150, height: 50, moved: 40 },
      { type: 'kept', y: 210, height: 50, moved: 40 },
    ]);
    assert.deepEqual(
      starts,
      [0, 0, 0],
      'the messages below take their new place at once, not where they were painted inside the grown message',
    );
  });

  test('following with a scroll, every start drops the scroll', function (assert) {
    let scroller = { scrollTop: 500, following: true };
    pass(scroller, [{ type: 'kept', y: 0, height: 100 }]);
    // the last message grew by 60 and the follow scrolled 60 to keep the
    // end in view, so every message moved up 60 on screen
    scroller.scrollTop = 560;
    let starts = pass(scroller, [
      { type: 'kept', y: 0, height: 100, moved: -60 },
      { type: 'kept', y: 110, height: 100, moved: -60 },
      { type: 'kept', y: 220, height: 160, moved: -60 },
      { type: 'inserted', y: 390, height: 40 },
    ]);
    assert.deepEqual(
      starts,
      [0, 0, 0, 0],
      'the follow lands, and the arrival starts where it lands',
    );
  });

  test('following, the first follow after the region wakes lands', function (assert) {
    let scroller = { scrollTop: 500, following: true };
    // the region wakes once the room has settled, before any pass
    watchScroll(scrollerElement(scroller) as unknown as HTMLElement);
    // the reader sent a prompt: the follow scrolled 97 to the new end
    scroller.scrollTop = 597;
    let starts = pass(scroller, [
      { type: 'kept', y: 0, height: 100, moved: -97 },
      { type: 'kept', y: 110, height: 100, moved: -97 },
      { type: 'inserted', y: 220, height: 40 },
    ]);
    assert.deepEqual(
      starts,
      [0, 0, 0],
      'the first pass lands the follow like any later one, rather than gliding it',
    );
  });

  test('following with no scroll, a message that moved up starts where it was painted', function (assert) {
    // a transcript too short to scroll: the follow has nothing to move
    let scroller = { scrollTop: 0, following: true };
    pass(scroller, [{ type: 'kept', y: 0, height: 100 }]);
    // the first message shrank by 30, so the one below it moved up by 30
    let starts = pass(scroller, [
      { type: 'kept', y: 0, height: 70 },
      { type: 'kept', y: 80, height: 100, moved: -30 },
    ]);
    assert.deepEqual(
      starts,
      [0, 30],
      'the message below glides up from where it was painted',
    );
  });

  test('following, a close-up at the end glides', function (assert) {
    let scroller = { scrollTop: 560, following: true };
    pass(scroller, [{ type: 'kept', y: 0, height: 100 }]);
    // a row folded in the last reply, which went from 115 to 56 high; the
    // follow scrolled back 59, so every message moved down 59 on screen
    scroller.scrollTop = 501;
    let starts = pass(scroller, [
      { type: 'kept', y: 59, height: 100, moved: 59 },
      { type: 'kept', y: 169, height: 100, moved: 59 },
      { type: 'kept', y: 279, height: 56, moved: 59 },
    ]);
    assert.deepEqual(
      starts,
      [-59, -59, -59],
      'every message starts where it was painted, rather than dropping 59 in one frame',
    );
  });
});

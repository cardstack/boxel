import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  annotatedCards,
  annotationsFor,
  carryCardAnnotations,
  dropAllAnnotations,
  dropCardAnnotations,
  derivedContextFor,
  derivedGuideEntries,
  installAnnotationTracking,
  loadDocumentAnnotations,
  pendingWhereDue,
  setAnnotation,
} from '@cardstack/runtime-common';

// A derived field's state in the words a Guide uses: the object an
// expression evaluator is handed as `.@derived`, and the pill and constraint
// results a field's evaluated guide shows. Pure functions over the
// annotations store, with a stand-in for what tracks reads in a tab.

module(basename(import.meta.filename), function (hooks) {
  let card = 'https://example.test/realm/List/1';
  let local = 'local-id-1';
  let reads = new Set<object>();
  let writes = new Set<object>();
  hooks.before(function () {
    installAnnotationTracking({
      read: (tag) => reads.add(tag),
      write: (tag) => writes.add(tag),
    });
  });
  hooks.beforeEach(function () {
    dropCardAnnotations(card);
    dropCardAnnotations(local);
    reads.clear();
    writes.clear();
  });
  hooks.after(function () {
    dropCardAnnotations(card);
    dropCardAnnotations(local);
    installAnnotationTracking({ read() {}, write() {} });
  });
  // Whether something written since the last read was read by it.
  let rerun = () => [...writes].some((tag) => reads.has(tag));

  module('the context an expression reads as .@derived', function () {
    test('each derived field is there with every member, and no other field is', function (assert) {
      loadDocumentAnnotations(card, {
        fields: {
          total: { derived: { pending: false, lag: 'immediate' } },
          slow: {
            derived: { pending: true, lag: '5s', neverComputed: true },
          },
          failed: {
            derived: { pending: false, lag: 'on-read', error: 'no rows' },
          },
          fixed: {
            derived: { pending: false, lag: 'immediate', overridden: true },
          },
        },
      });
      assert.deepEqual(derivedContextFor(card), {
        total: {
          pending: false,
          behind: false,
          lag: 'immediate',
          error: null,
          overridden: false,
          neverComputed: false,
        },
        slow: {
          pending: true,
          behind: false,
          lag: '5s',
          error: null,
          overridden: false,
          neverComputed: true,
        },
        failed: {
          pending: false,
          behind: false,
          lag: 'on-read',
          error: 'no rows',
          overridden: false,
          neverComputed: false,
        },
        fixed: {
          pending: false,
          behind: false,
          lag: 'immediate',
          error: null,
          overridden: true,
          neverComputed: false,
        },
      });
      assert.strictEqual(derivedContextFor(card).title, undefined);
    });

    test('a card with no derived field, and no card at all, get an empty object', function (assert) {
      assert.deepEqual(derivedContextFor(card), {});
      assert.deepEqual(derivedContextFor(undefined), {});
    });

    test('a reader runs again when a field becomes due, when its refresh lands, and when a field gains or loses a state', function (assert) {
      loadDocumentAnnotations(card, {
        fields: { total: { derived: { pending: false, lag: 'immediate' } } },
      });
      let read = () => {
        reads.clear();
        writes.clear();
        return derivedContextFor(card);
      };

      assert.false(read().total.pending);
      setAnnotation(card, 'total', 'derived', {
        pending: true,
        lag: 'immediate',
      });
      assert.true(rerun(), 'the field became due');

      assert.true(read().total.pending);
      loadDocumentAnnotations(card, {
        fields: { total: { derived: { pending: false, lag: 'immediate' } } },
      });
      assert.true(rerun(), 'its refresh landed');

      read();
      loadDocumentAnnotations(card, {
        fields: {
          total: { derived: { pending: false, lag: 'immediate' } },
          count: { derived: { pending: true, lag: '1s' } },
        },
      });
      assert.true(rerun(), 'another field gained a state');
      assert.deepEqual(Object.keys(read()).sort(), ['count', 'total']);

      loadDocumentAnnotations(card, {
        fields: { total: { derived: { pending: false, lag: 'immediate' } } },
      });
      assert.true(rerun(), 'a field lost its state');
      assert.deepEqual(Object.keys(read()), ['total']);

      // A document that says the same again moves nothing.
      loadDocumentAnnotations(card, {
        fields: { total: { derived: { pending: false, lag: 'immediate' } } },
      });
      assert.false(rerun(), 'nothing changed');
    });

    test('a reader of a card with no derived field runs again when one arrives', function (assert) {
      assert.deepEqual(derivedContextFor(card), {});
      writes.clear();
      loadDocumentAnnotations(card, {
        fields: { total: { derived: { pending: true, lag: 'immediate' } } },
      });
      assert.true(rerun());
    });
  });

  module('how long annotations are kept', function () {
    test('a card that is let go of takes its entry with it, and a reader is told', function (assert) {
      let before = annotatedCards();
      loadDocumentAnnotations(card, {
        fields: { total: { derived: { pending: true, lag: '5s' } } },
      });
      assert.strictEqual(annotatedCards(), before + 1);
      reads.clear();
      writes.clear();
      assert.true(annotationsFor(card, 'total').derived!.pending);
      dropCardAnnotations(card);
      assert.strictEqual(annotatedCards(), before, 'nothing is kept');
      assert.true(rerun(), 'the reader runs again');
      assert.strictEqual(annotationsFor(card, 'total').derived, undefined);
      assert.deepEqual(derivedContextFor(card), {});
      dropCardAnnotations(card);
    });

    test('a reader that found nothing is told when the card is let go of, and reads what comes after', function (assert) {
      reads.clear();
      writes.clear();
      assert.strictEqual(annotationsFor(card, 'total').derived, undefined);
      dropCardAnnotations(card);
      assert.true(rerun());
      reads.clear();
      writes.clear();
      assert.strictEqual(annotationsFor(card, 'total').derived, undefined);
      setAnnotation(card, 'total', 'derived', { pending: true, lag: '5s' });
      assert.true(rerun());
    });

    test('a card saved for the first time keeps what was kept under its local id', function (assert) {
      let before = annotatedCards();
      setAnnotation(local, 'title', 'changes', {
        id: 'c1',
        at: 1,
        origin: 'local',
      });
      setAnnotation(local, 'total', 'derived', { pending: true, lag: '5s' });
      // The saved document has already said how one field stands.
      setAnnotation(card, 'total', 'derived', {
        pending: false,
        lag: '5s',
      });
      reads.clear();
      writes.clear();
      assert.deepEqual(annotationsFor(card, 'title').changes, []);
      carryCardAnnotations(local, card);
      assert.true(rerun(), 'a reader of the saved card runs again');
      assert.deepEqual(
        annotationsFor(card, 'title').changes.map((c) => c.id),
        ['c1'],
      );
      assert.false(
        annotationsFor(card, 'total').derived!.pending,
        'what the saved card already holds stays',
      );
      assert.deepEqual(annotationsFor(local, 'title').changes, []);
      dropCardAnnotations(local);
      assert.strictEqual(annotatedCards(), before + 1, 'the local id is gone');
      // Carrying again, or from an id nothing is kept for, does nothing.
      carryCardAnnotations(local, card);
      carryCardAnnotations(card, card);
      assert.strictEqual(annotationsFor(card, 'title').changes.length, 1);
    });

    test('letting go of every card leaves nothing', function (assert) {
      setAnnotation(card, 'total', 'derived', { pending: true, lag: '5s' });
      setAnnotation(local, 'total', 'derived', { pending: true, lag: '5s' });
      dropAllAnnotations();
      assert.strictEqual(annotatedCards(), 0);
    });
  });

  module("what a field's guide shows", function () {
    test('a field that is due has the pill updating, and otherwise its cadence', function (assert) {
      assert.deepEqual(derivedGuideEntries({ pending: true, lag: '5s' }), {
        pills: [{ label: 'updating', tone: 'pending' }],
        constraints: [],
      });
      assert.deepEqual(
        derivedGuideEntries({ pending: false, behind: true, lag: 'on-read' })
          .pills,
        [{ label: 'behind', tone: 'pending' }],
        'a field that reads a due field says it is behind',
      );
      let pill = (lag: string) =>
        derivedGuideEntries({ pending: false, lag }).pills;
      assert.deepEqual(pill('immediate'), [{ label: 'live', tone: 'neutral' }]);
      assert.deepEqual(pill('5s'), [{ label: 'every 5s', tone: 'neutral' }]);
      assert.deepEqual(pill('on-read'), [
        { label: 'on read', tone: 'neutral' },
      ]);
      assert.deepEqual(pill('with-reader'), [
        { label: 'with its reader', tone: 'neutral' },
      ]);
    });

    test('a failed refresh is a warning with code #CALC!, beside the value the field kept', function (assert) {
      assert.deepEqual(
        derivedGuideEntries({
          pending: false,
          lag: 'immediate',
          error: 'the transform ran past its limit',
        }),
        {
          pills: [{ label: 'live', tone: 'neutral' }],
          constraints: [
            {
              severity: 'warning',
              passed: false,
              error: {
                code: '#CALC!',
                message: 'the transform ran past its limit',
              },
            },
          ],
        },
      );
    });

    test('a field never computed is an info entry with code #N/A', function (assert) {
      let entries = derivedGuideEntries({
        pending: true,
        lag: '60s',
        neverComputed: true,
      });
      assert.deepEqual(entries.pills, [{ label: 'updating', tone: 'pending' }]);
      assert.deepEqual(
        entries.constraints.map((c) => [c.severity, c.passed, c.error.code]),
        [['info', false, '#N/A']],
      );
      assert.true(entries.constraints[0].error.message.length > 0);
    });

    test('a field a save wrote over has no cadence to show, and a field that is not derived shows nothing', function (assert) {
      assert.deepEqual(
        derivedGuideEntries({
          pending: false,
          lag: 'immediate',
          overridden: true,
        }),
        { pills: [], constraints: [] },
      );
      assert.deepEqual(derivedGuideEntries(undefined), {
        pills: [],
        constraints: [],
      });
    });

    test("the context's own entries give the same as the annotation", function (assert) {
      loadDocumentAnnotations(card, {
        fields: {
          total: { derived: { pending: false, lag: '5s', error: 'no rows' } },
        },
      });
      assert.deepEqual(
        derivedGuideEntries(derivedContextFor(card).total),
        derivedGuideEntries({ pending: false, lag: '5s', error: 'no rows' }),
      );
    });
  });

  module('a constraint that read a field that is due', function () {
    test('its result is marked pending, and one that read nothing due is handed back as it was', function (assert) {
      loadDocumentAnnotations(card, {
        fields: {
          left: { derived: { pending: true, lag: '5s' } },
          total: { derived: { pending: false, lag: 'immediate' } },
        },
      });
      let derived = derivedContextFor(card);
      let failed = {
        severity: 'error',
        passed: false,
        error: { code: 'max', message: 'over what is left' },
      };
      assert.deepEqual(pendingWhereDue(failed, ['amount', 'left'], derived), {
        ...failed,
        pending: true,
      });
      assert.strictEqual(
        pendingWhereDue(failed, ['amount', 'total'], derived),
        failed,
      );
      assert.strictEqual(pendingWhereDue(failed, [], derived), failed);
      let passed = { severity: 'error', passed: true };
      assert.deepEqual(pendingWhereDue(passed, new Set(['left']), derived), {
        ...passed,
        pending: true,
      });
    });
  });
});

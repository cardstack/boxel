import { module, test } from 'qunit';

import { SectionPagination } from '@cardstack/host/utils/search/section-pagination';

module('Unit | search | section pagination', function () {
  const sid = 'realm:http://test-realm/test/';

  test('outside the grid view it pages by the base increment', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(8);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100), 5);
    assert.strictEqual(pagination.showMoreStep(), 5);
    pagination.showMore(sid, 100);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100), 10);
  });

  test('before the grid is measured it pages by the base increment', function (assert) {
    let pagination = new SectionPagination();
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 5);
    assert.strictEqual(pagination.showMoreStep(true), 5);
  });

  test('a wide grid shows one full row and pages by one row', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(8);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 8);
    assert.strictEqual(pagination.showMoreStep(true), 8);
    pagination.showMore(sid, 100, true);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 16);
    pagination.showMore(sid, 20, true);
    assert.strictEqual(
      pagination.getDisplayedCount(sid, 20, true),
      20,
      'the last step stops at the total',
    );
  });

  test('a narrow grid fills whole rows and pages by one row', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(3);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 6);
    assert.strictEqual(pagination.showMoreStep(true), 3);
    pagination.showMore(sid, 100, true);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 9);
  });

  test('resizing after "Show More" rounds the shown results up to whole rows', function (assert) {
    let pagination = new SectionPagination();
    pagination.showMore(sid, 100, true);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 10);
    pagination.setColumns(4);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 12);
    assert.strictEqual(
      pagination.getDisplayedCount(sid, 100),
      10,
      'outside the grid view the count is not rounded',
    );
  });

  test('a focused section keeps its first page whole', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(3);
    pagination.focus(sid);
    assert.strictEqual(pagination.getDisplayedCount(sid, 500, true), 100);
    pagination.showMore(sid, 500, true);
    assert.strictEqual(pagination.getDisplayedCount(sid, 500, true), 103);
  });

  test('rounding never passes the first server page', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(8);
    pagination.focus(sid);
    pagination.focus(null);
    assert.strictEqual(
      pagination.getDisplayedCount(sid, 300, true),
      100,
      'a section left at 100 after "Show only" is unticked stays at 100',
    );
    pagination.showMore(sid, 300, true);
    assert.strictEqual(pagination.getDisplayedCount(sid, 300, true), 108);
  });
});

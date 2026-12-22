import { module, test } from 'qunit';

import { SectionPagination } from '@cardstack/host/utils/search/section-pagination';

module('Unit | search | section pagination', function () {
  const sid = 'realm:http://test-realm/test/';

  test('outside the grid view it pages by the base increment', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(8);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100), 5);
    assert.strictEqual(pagination.showMoreStep(sid, 100), 5);
    pagination.showMore(sid, 100);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100), 10);
  });

  test('before the grid is measured it pages by the base increment', function (assert) {
    let pagination = new SectionPagination();
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 5);
    assert.strictEqual(pagination.showMoreStep(sid, 100, true), 5);
  });

  test('a wide grid shows one full row and pages by one row', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(8);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 8);
    assert.strictEqual(pagination.showMoreStep(sid, 100, true), 8);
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
    assert.strictEqual(pagination.showMoreStep(sid, 100, true), 3);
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

  test('a focused section keeps its first page whole, then "Show More" ends on whole rows', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(3);
    pagination.focus(sid);
    assert.strictEqual(pagination.getDisplayedCount(sid, 500, true), 100);
    assert.strictEqual(pagination.showMoreStep(sid, 500, true), 2);
    pagination.showMore(sid, 500, true);
    assert.strictEqual(pagination.getDisplayedCount(sid, 500, true), 102);
    pagination.showMore(sid, 500, true);
    assert.strictEqual(pagination.getDisplayedCount(sid, 500, true), 105);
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
    assert.strictEqual(
      pagination.getDisplayedCount(sid, 300, true),
      104,
      '"Show More" past the first page completes the current row',
    );
    pagination.showMore(sid, 300, true);
    assert.strictEqual(pagination.getDisplayedCount(sid, 300, true), 112);
  });

  test('a leading cell counts toward whole rows', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(5);
    pagination.setLeadingCells(sid, 1);
    assert.strictEqual(
      pagination.getDisplayedCount(sid, 100, true),
      9,
      'the leading cell and 9 results fill two rows of 5',
    );
    assert.strictEqual(pagination.showMoreStep(sid, 100, true), 5);
    pagination.showMore(sid, 100, true);
    assert.strictEqual(pagination.getDisplayedCount(sid, 100, true), 14);
    pagination.setLeadingCells(sid, 0);
    assert.strictEqual(
      pagination.getDisplayedCount(sid, 100, true),
      15,
      'without the leading cell the results fill the rows themselves',
    );
  });

  test('a focused section with a leading cell ends "Show More" on whole rows', function (assert) {
    let pagination = new SectionPagination();
    pagination.setColumns(8);
    pagination.setLeadingCells(sid, 1);
    pagination.focus(sid);
    assert.strictEqual(pagination.getDisplayedCount(sid, 300, true), 100);
    pagination.showMore(sid, 300, true);
    assert.strictEqual(
      pagination.getDisplayedCount(sid, 300, true),
      103,
      'the leading cell and 103 results fill 13 rows of 8',
    );
  });
});

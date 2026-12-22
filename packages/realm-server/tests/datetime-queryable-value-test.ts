import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import { queryableValue } from '@cardstack/runtime-common/serializers/datetime';

// A serializer must not depend on the process's time zone (ADR 065 §1.1).
// Node applies a change to `process.env.TZ` as soon as it is assigned.
module(basename(import.meta.filename), function () {
  test('the queryable value of a date-time is its UTC wall time, in any process zone', function (assert) {
    let originalZone = process.env.TZ;
    try {
      for (let zone of ['America/New_York', 'Asia/Kolkata', 'UTC']) {
        process.env.TZ = zone;
        assert.strictEqual(
          queryableValue(new Date('2024-01-01T23:30:00Z')),
          '2024-01-01T23:30',
          zone,
        );
      }
    } finally {
      if (originalZone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalZone;
      }
    }
  });
});

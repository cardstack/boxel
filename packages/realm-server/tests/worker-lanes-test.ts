import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  automationInitiatedPriority,
  shadowIndexPriority,
  systemInitiatedPrerenderHtmlPriority,
  systemInitiatedPriority,
  userInitiatedPrerenderHtmlPriority,
  userInitiatedPriority,
} from '@cardstack/runtime-common';

import { workerSpecs } from '../lib/worker-lanes.ts';

const none = {
  userIndexCount: 0,
  highPriorityCount: 0,
  automationCount: 0,
  systemIndexCount: 0,
  allPriorityCount: 0,
  shadowIndexCount: 0,
};

module(basename(import.meta.filename), function () {
  module('workerSpecs', function () {
    test('an automation worker claims at the automation tier, across every job type', function (assert) {
      assert.deepEqual(workerSpecs({ ...none, automationCount: 2 }), [
        {
          lane: 'automation',
          priority: automationInitiatedPriority,
          indexJobsOnly: false,
        },
        {
          lane: 'automation',
          priority: automationInitiatedPriority,
          indexJobsOnly: false,
        },
      ]);
    });

    test('the automation tier sits between the system and user tiers', function (assert) {
      assert.true(
        automationInitiatedPriority > systemInitiatedPrerenderHtmlPriority,
        'an all-priority worker claims automation runs',
      );
      assert.true(
        automationInitiatedPriority < userInitiatedPrerenderHtmlPriority,
        'a high-priority worker does not claim automation runs, and an automation worker claims user-initiated jobs',
      );
    });

    test('a system-index worker claims every index job and no prerender-html', function (assert) {
      assert.deepEqual(workerSpecs({ ...none, systemIndexCount: 1 }), [
        {
          lane: 'system-index',
          priority: systemInitiatedPriority,
          indexJobsOnly: true,
        },
      ]);
      assert.true(
        userInitiatedPrerenderHtmlPriority > systemInitiatedPriority,
        'user-tier prerender-html sits above the floor, so only the job-type filter keeps it off the lane',
      );
      assert.true(
        systemInitiatedPriority <= userInitiatedPriority,
        'the floor admits user-initiated index jobs too',
      );
    });

    test('a lane with 0 workers starts none', function (assert) {
      assert.deepEqual(workerSpecs(none), [], 'every lane at 0');
      assert.deepEqual(
        workerSpecs({ ...none, allPriorityCount: 1 }).map((s) => s.lane),
        ['all-priority'],
        'an automation lane of 0 adds nothing to the default shape',
      );
    });

    test('every lane is started, highest floor first', function (assert) {
      assert.deepEqual(
        workerSpecs({
          userIndexCount: 1,
          highPriorityCount: 1,
          automationCount: 1,
          systemIndexCount: 1,
          allPriorityCount: 1,
          shadowIndexCount: 1,
        }),
        [
          {
            lane: 'user-index',
            priority: userInitiatedPriority,
            indexJobsOnly: true,
          },
          {
            lane: 'high-priority',
            priority: userInitiatedPrerenderHtmlPriority,
            indexJobsOnly: false,
          },
          {
            lane: 'automation',
            priority: automationInitiatedPriority,
            indexJobsOnly: false,
          },
          {
            lane: 'system-index',
            priority: systemInitiatedPriority,
            indexJobsOnly: true,
          },
          {
            lane: 'all-priority',
            priority: systemInitiatedPrerenderHtmlPriority,
            indexJobsOnly: false,
          },
          {
            lane: 'shadow-index',
            priority: shadowIndexPriority,
            indexJobsOnly: false,
            shadowIndexOnly: true,
          },
        ],
      );
    });

    test('a shadow-index worker claims below every other lane, and only shadow jobs', function (assert) {
      assert.deepEqual(workerSpecs({ ...none, shadowIndexCount: 1 }), [
        {
          lane: 'shadow-index',
          priority: shadowIndexPriority,
          indexJobsOnly: false,
          shadowIndexOnly: true,
        },
      ]);
      let otherFloors = workerSpecs({
        userIndexCount: 1,
        highPriorityCount: 1,
        automationCount: 1,
        systemIndexCount: 1,
        allPriorityCount: 1,
        shadowIndexCount: 0,
      }).map((spec) => spec.priority);
      assert.true(
        otherFloors.every((floor) => shadowIndexPriority < floor),
        'no other lane claims a shadow job, so the shadow never takes a worker from indexing',
      );
    });

    test('the worker count used for heap sizing includes the automation lane', function (assert) {
      assert.strictEqual(
        workerSpecs({
          userIndexCount: 0,
          highPriorityCount: 2,
          automationCount: 3,
          systemIndexCount: 0,
          allPriorityCount: 1,
          shadowIndexCount: 0,
        }).length,
        6,
      );
    });
  });
});

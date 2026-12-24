import type * as JSONTypes from 'json-typescript';
import type { Task } from './index.ts';
import { heartbeatJob, jobIdentity, throwIfJobReleased } from '../index.ts';
import { chargeAutomationStorage } from '../automation-storage-charge.ts';
import { chargeFileTraffic } from '../file-traffic-charge.ts';

// Charges everyone's file traffic, and every switched-on automation's storage,
// through `day`, a UTC YYYY-MM-DD date that has ended. The cron names the day
// when it enqueues the job, so a job that waits in the queue past midnight
// still charges the day it was enqueued for.
export interface AutomationStorageChargeArgs extends JSONTypes.Object {
  day: string;
}

export interface AutomationStorageChargeJobResult extends JSONTypes.Object {
  charged: number;
  failed: number;
}

export { automationStorageCharge };

// No coalesce handler: every charge is written once, by its automation, day
// and (for file traffic) payer, so a duplicate job (each worker manager fires
// the cron) finds each charge already made and writes nothing. The
// concurrency group serializes the jobs.
const automationStorageCharge: Task<
  AutomationStorageChargeArgs,
  AutomationStorageChargeJobResult
> = ({ dbAdapter, meteredCharges, log, reportStatus }) =>
  async function (args) {
    let { jobInfo, day } = args;
    reportStatus(jobInfo, 'start');
    try {
      if (!meteredCharges) {
        log.error(
          `${jobIdentity(jobInfo)} automation-storage-charge for ${day}: this worker has no metered charges, so no storage or file traffic is charged`,
        );
        return { charged: 0, failed: 0 };
      }
      // File traffic goes first, so that a slow storage measurement doesn't
      // hold it up. If it fails as a whole, storage is still measured before
      // the job fails: a later day's job charges the traffic, but a day whose
      // storage no job measured is never charged.
      let trafficCharged = 0;
      let trafficFailed = 0;
      let trafficError: { error: unknown } | undefined;
      try {
        let traffic = await chargeFileTraffic(dbAdapter, meteredCharges, day);
        for (let { automationId, payer, error } of traffic.failed) {
          log.error(
            `${jobIdentity(jobInfo)} could not charge ${payer} for the file traffic of automation ${automationId} through ${day}:`,
            error,
          );
        }
        trafficCharged = traffic.charges.filter(
          (charge) => charge.outcome === 'charged',
        ).length;
        trafficFailed = traffic.failed.length;
        log.info(
          `${jobIdentity(jobInfo)} file traffic charge through ${day}: ${trafficCharged} charged, ${traffic.charges.length - trafficCharged} not charged, ${trafficFailed} failed`,
        );
      } catch (error: unknown) {
        log.error(
          `${jobIdentity(jobInfo)} could not charge file traffic through ${day}:`,
          error,
        );
        trafficError = { error };
      }
      let { charges, failed } = await chargeAutomationStorage(
        dbAdapter,
        meteredCharges,
        day,
        {
          onProgress: () => {
            throwIfJobReleased(jobInfo?.reservationId);
            heartbeatJob(jobInfo?.reservationId);
          },
        },
      );
      for (let { automationId, error } of failed) {
        log.error(
          `${jobIdentity(jobInfo)} could not charge the storage of automation ${automationId} through ${day}:`,
          error,
        );
      }
      let charged = charges.filter(
        (charge) => charge.outcome === 'charged',
      ).length;
      log.info(
        `${jobIdentity(jobInfo)} automation-storage-charge through ${day}: ${charged} charged, ${charges.length - charged} not charged, ${failed.length} failed`,
      );
      if (trafficError) {
        throw trafficError.error;
      }
      return {
        charged: charged + trafficCharged,
        failed: failed.length + trafficFailed,
      };
    } finally {
      reportStatus(jobInfo, 'finish');
    }
  };

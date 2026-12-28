import { CronJob } from 'cron';

// Daily is plenty: the cleanup deletes jobs that finished a month ago. Off the
// top of the hour, and clear of the other nightly jobs' slots (2:30, 2:45,
// 3:00, 3:15, 4:00). Cadence is a tuning knob via the env override.
export const JOB_QUEUE_CLEANUP_CRON_SCHEDULE =
  process.env.JOB_QUEUE_CLEANUP_CRON_SCHEDULE ?? '30 3 * * *';
export const JOB_QUEUE_CLEANUP_CRON_TZ =
  process.env.JOB_QUEUE_CLEANUP_CRON_TZ ?? 'America/New_York';

export function createJobQueueCleanupCronJob(
  onTick: () => void,
  options: { runOnInit?: boolean } = {},
) {
  return new CronJob(
    JOB_QUEUE_CLEANUP_CRON_SCHEDULE,
    onTick,
    null,
    false,
    JOB_QUEUE_CLEANUP_CRON_TZ,
    null,
    options.runOnInit ?? false,
  );
}

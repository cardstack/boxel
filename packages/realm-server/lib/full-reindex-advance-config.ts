import { CronJob } from 'cron';

// Every five minutes. A sweep's passes and render jobs advance it as they end,
// so this only catches work whose end nothing announced, such as a job whose
// worker died. The env override is a tuning knob for tests and operators.
export const FULL_REINDEX_ADVANCE_CRON_SCHEDULE =
  process.env.FULL_REINDEX_ADVANCE_CRON_SCHEDULE ?? '*/5 * * * *';
export const FULL_REINDEX_ADVANCE_CRON_TZ =
  process.env.FULL_REINDEX_ADVANCE_CRON_TZ ?? 'UTC';

export function createFullReindexAdvanceCronJob(
  onTick: () => void,
  options: { runOnInit?: boolean } = {},
) {
  return new CronJob(
    FULL_REINDEX_ADVANCE_CRON_SCHEDULE,
    onTick,
    null,
    false,
    FULL_REINDEX_ADVANCE_CRON_TZ,
    null,
    options.runOnInit ?? false,
  );
}

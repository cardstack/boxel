import { CronJob } from 'cron';

// Every minute, which is how soon a batch sees that a realm's index passes have
// landed and starts the next realm. The env override is a tuning knob for tests
// and operators.
export const CODEMOD_BATCH_ADVANCE_CRON_SCHEDULE =
  process.env.CODEMOD_BATCH_ADVANCE_CRON_SCHEDULE ?? '* * * * *';
export const CODEMOD_BATCH_ADVANCE_CRON_TZ =
  process.env.CODEMOD_BATCH_ADVANCE_CRON_TZ ?? 'UTC';

export function createCodemodBatchAdvanceCronJob(onTick: () => void) {
  return new CronJob(
    CODEMOD_BATCH_ADVANCE_CRON_SCHEDULE,
    onTick,
    null,
    false,
    CODEMOD_BATCH_ADVANCE_CRON_TZ,
  );
}

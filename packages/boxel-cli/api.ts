export {
  BoxelCLIClient,
  type CreateRealmOptions,
  type CreateRealmResult,
  type PullOptions,
  type PullResult,
  type ReadResult,
  type ReadTranspiledResult,
  type WriteResult,
  type DeleteResult,
  type SearchResult,
  type ListFilesResult,
  type RunCommandResult,
  type LintMessage,
  type LintResult,
  type WaitForReadyResult,
  type WaitForFileOptions,
  type AtomicResult,
  type CancelIndexingResult,
  type AtRevisionAnswer,
  type HistoryAnswer,
  type HistoryCallResult,
  type ReadHistoryOptions,
  type RevertAnswer,
  type RevertPlanAnswer,
} from './src/lib/boxel-cli-client.ts';

export {
  resetProfileManager,
  setProfileManager,
} from './src/lib/profile-manager.ts';

export { setQuiet, isQuiet } from './src/lib/cli-log.ts';

export { AiCreditsNotAllowedError } from './src/lib/oauth-refusals.ts';

export { SignInAsYouNotAllowedError } from './src/lib/auth.ts';

export { OAuthConnectionEndedError } from './src/lib/oauth-login.ts';

export {
  runRealmQunit,
  runTestsForRealm,
  type RunRealmQunitOptions,
  type RunTestsOptions,
  type RunTestsResult,
  type TestFailure,
  type QunitResults,
  type QunitTestResult,
  type QunitRunSummary,
} from './src/lib/test-engine.ts';

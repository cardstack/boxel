// The refusal a request gets when a type definition it needs cannot be read
// yet: a 503 with `Retry-After`. The card operations raise it as an
// `OperationFailure` (`definitionNotReady`), and search raises it as a
// `DefinitionNotReadyError`. Both use the code, title and wait below, so a
// client reads one refusal however it reached the definition. This module
// imports nothing, so search can use these without pulling in the card
// operations.
export const DEFINITION_NOT_READY_CODE = 'definition-not-ready';
export const DEFINITION_NOT_READY_TITLE = 'Definition not ready';

// How long a caller turned away over a definition that is still being built is
// told to wait before it tries again. A definition render that misses the
// cache takes a few seconds; longer than that and the caller is only waiting
// on the queue. A module error row that records a render failing to finish
// expires on the same interval (`TRANSIENT_ERROR_CACHE_TTL_MS` in
// definition-lookup.ts), so the retry finds a fresh render rather than the
// same row.
export const DEFINITION_RETRY_AFTER_SECONDS = 5;

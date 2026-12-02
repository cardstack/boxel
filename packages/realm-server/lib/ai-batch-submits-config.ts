// Whether this realm server submits batches of AI requests to OpenRouter's
// Batch API for automation runs whose card turns batched AI on (ADR 030). On
// unless `AI_BATCH_SUBMITS_ENABLED` is `false`, which stops new submits on a
// server without touching the batches already submitted: their runs still
// read them when they go on, and fall back to normal-price requests when they
// have no results, and the settle job still bills them. A run whose submit is
// refused sends its AI requests at the normal price.
//
// Read on each submit, so a test can turn it off for the requests it sends.
export function aiBatchSubmitsEnabled(): boolean {
  return process.env.AI_BATCH_SUBMITS_ENABLED !== 'false';
}

import { rri } from './realm-identifiers.ts';

// The models an automation's `realm.resolve` may ask.
//
// A request that names no model goes to `DEFAULT_RESOLVE_MODEL`: a small
// model that does not reason, so its token limit goes to the answer, and
// that supports strict JSON-schema output.
//
// A request that names a model may name the default or any model the AI
// assistant offers: the model configurations the default system card
// (`AUTOMATION_MODELS_SYSTEM_CARD`) lists. The realm server refuses any
// other before the request is reserved or sent.
export const DEFAULT_RESOLVE_MODEL = 'openai/gpt-4.1-mini';

export const AUTOMATION_MODELS_SYSTEM_CARD = rri(
  '@cardstack/catalog/SystemCard/default',
);

// The reasoning efforts a `realm.resolve` request may ask a model for.
export const RESOLVE_REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type ResolveReasoningEffort = (typeof RESOLVE_REASONING_EFFORTS)[number];

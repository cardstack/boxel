// The models an automation's `realm.resolve` may ask.
//
// A request that names no model goes to `DEFAULT_RESOLVE_MODEL`: a small
// model that does not reason, so its token limit goes to the answer, and
// that supports strict JSON-schema output.
//
// A request that names a model may name any model with a listed price: an
// indexed `OpenRouterModel` card in the OpenRouter realm. The realm server
// refuses any other before the request is reserved or sent. The AI
// assistant's model picker is a separate, curated list.
export const DEFAULT_RESOLVE_MODEL = 'openai/gpt-4.1-mini';

// The reasoning efforts a `realm.resolve` request may ask a model for.
export const RESOLVE_REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type ResolveReasoningEffort = (typeof RESOLVE_REASONING_EFFORTS)[number];

import type { SerializedError } from '../error.ts';

// A definition a card needs can't be built: a module it reaches is missing or
// doesn't parse, or doesn't export the class. `error` is the one the definition
// cache holds for the module, which is the card's error too.
export class DefinitionUnavailableError extends Error {
  readonly error: SerializedError;

  constructor(error: SerializedError) {
    super(error.message);
    this.name = 'DefinitionUnavailableError';
    this.error = error;
  }
}

// A definition a card needs is one the Node indexer can't compute rows for.
// It says nothing against the card, which the browser can index.
export class DefinitionUnsupportedError extends Error {
  // Why, as reason codes.
  readonly reasons: string[];

  constructor(message: string, reasons: string[]) {
    super(message);
    this.name = 'DefinitionUnsupportedError';
    this.reasons = reasons;
  }
}

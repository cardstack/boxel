export class JqError extends Error {}
export class JqParseError extends JqError {
  // Where in the source the parser stopped, as a UTF-16 offset.
  readonly position?: number;
  constructor(message: string, position?: number) {
    super(message);
    this.position = position;
  }
}
export class JqPrintError extends JqError {}
export class JqEvaluateError extends JqError {}
export class JqArgumentError extends JqEvaluateError {}
export class NotImplementedError extends JqEvaluateError {}
// What `error(value)` raises. `try`/`catch` hands the value to its handler as
// is, and the message is the value as a string, for reporting an uncaught one.
export class JqValueError extends JqEvaluateError {
  readonly value: unknown;
  constructor(value: unknown, message: string) {
    super(message);
    this.value = value;
  }
}

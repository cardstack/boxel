// What a card gets when it asks a widget for something only the Boxel app can
// do: run one of the app's tools (`@cardstack/boxel-host/tools/*`), or carry
// out a card operation that writes. The widget renders cards read-only and has
// no app behind it, so these calls are refused with this one error rather than
// failing in whatever way the missing app would make them fail.
//
// `what` names the refused call: the tool's module name, or the operation's.
// A card that wants to tell this refusal from other errors checks `name`,
// which survives being thrown across module copies where `instanceof` may not.
export class NotAvailableInWidget extends Error {
  readonly name = 'NotAvailableInWidget';
  readonly what: string;

  constructor(what: string) {
    super(`${what} isn't available here: open this card in Boxel to use it`);
    this.what = what;
  }
}

export function isNotAvailableInWidget(
  error: unknown,
): error is NotAvailableInWidget {
  return (error as { name?: unknown } | null)?.name === 'NotAvailableInWidget';
}

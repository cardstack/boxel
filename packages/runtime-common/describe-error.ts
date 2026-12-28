// The longest JSON `describeError` quotes from an object that carries no
// message of its own.
const DESCRIBED_JSON_MAX_CHARS = 1_000;

// An unknown error as one line of text a person can read: what a script, a
// run's log or a list of runs shows. Never "[object Object]".
//   - an Error: its message, or its name when the message is empty;
//   - a string: itself;
//   - a JSON:API error document (`{ errors: [...] }`): its first error;
//   - any other object: its `message`, `detail` or `title`, with its HTTP
//     `status` when it has one, as a fetch Response or a realm's error has;
//     an object with none of these is quoted as JSON, cut to
//     DESCRIBED_JSON_MAX_CHARS;
//   - anything else: String() of it.
export function describeError(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name || 'Error';
  }
  if (typeof err === 'string') {
    return err;
  }
  if (err === null || typeof err !== 'object') {
    return String(err);
  }
  let record = err as Record<string, unknown>;
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    return describeError(record.errors[0]);
  }
  let text = (key: string) =>
    typeof record[key] === 'string' && (record[key] as string).trim()
      ? (record[key] as string).trim()
      : undefined;
  let message = text('message') ?? text('detail');
  let title = text('title') ?? text('statusText');
  let status =
    typeof record.status === 'number' ||
    (typeof record.status === 'string' && /^\d{3}$/.test(record.status))
      ? Number(record.status)
      : undefined;
  let said = [
    title && message && !message.includes(title) ? `${title}: ` : '',
    message ?? title ?? '',
  ].join('');
  if (said) {
    return status !== undefined && !said.includes(String(status))
      ? `${said} (HTTP ${status})`
      : said;
  }
  if (status !== undefined) {
    return `HTTP ${status}`;
  }
  let stringified: string;
  try {
    stringified = String(err);
  } catch {
    stringified = '';
  }
  if (stringified && !/^\[object [^\]]*\]$/.test(stringified)) {
    return stringified;
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(err);
  } catch {
    json = undefined;
  }
  if (json && json !== '{}') {
    return json.length > DESCRIBED_JSON_MAX_CHARS
      ? `${json.slice(0, DESCRIBED_JSON_MAX_CHARS)}…`
      : json;
  }
  let name = (err as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === 'string' && name && name !== 'Object'
    ? `A ${name} with no message`
    : 'An error with no message';
}

// The error and every `cause` behind it, which is where the HTTP client puts
// what actually happened (a body timeout, a reset socket) beneath a generic
// "terminated" or "fetch failed".
export function describeErrorChain(error: unknown): string {
  let parts: string[] = [];
  let current: any = error;
  for (let depth = 0; current != null && depth < 5; depth++) {
    let code = current.code ? ` [${current.code}]` : '';
    parts.push(
      `${current.name ?? 'Error'}${code}: ${current.message ?? current}`,
    );
    current = current.cause;
  }
  return parts.join(' <- ');
}

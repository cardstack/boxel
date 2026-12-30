import { OperationsError } from '@cardstack/runtime-common';

// The realm's refusal, as the caller sees it.
//
// A batch is all-or-nothing, so a refused one answers with a single JSON:API
// error and nothing was written — including the entry it names. A response
// that is not that document at all is reported by status alone rather than
// read for members it does not carry.
export async function refusal(response: Response): Promise<Error> {
  let body = await response.text();
  let error: Record<string, unknown> | undefined;
  try {
    let parsed = JSON.parse(body) as { errors?: Record<string, unknown>[] };
    error = parsed?.errors?.[0];
  } catch {
    error = undefined;
  }
  if (!error) {
    return new OperationsError({
      status: response.status,
      detail: body || response.statusText,
    });
  }
  let meta = (
    error.meta && typeof error.meta === 'object' ? error.meta : {}
  ) as Record<string, unknown> & {
    entry?: number | string;
    retryAfterSeconds?: unknown;
  };
  let code = typeof error.code === 'string' ? error.code : undefined;
  return new OperationsError({
    status: Number(error.status ?? response.status),
    ...(code === undefined ? {} : { code }),
    ...(typeof error.title === 'string' ? { title: error.title } : {}),
    ...(typeof error.detail === 'string' ? { detail: error.detail } : {}),
    ...(typeof error.id === 'string' ? { id: error.id } : {}),
    ...(meta.entry === undefined ? {} : { entry: meta.entry }),
    ...(typeof meta.retryAfterSeconds === 'number'
      ? { retryAfterSeconds: meta.retryAfterSeconds }
      : {}),
    meta,
  });
}

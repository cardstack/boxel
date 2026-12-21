import type { Reader } from '../worker.ts';
import { readServedFile } from './written-file-rereads.ts';

// Whether the realm serves a module's file at the first of `urls` that has
// one. Only the realm's answer that the file is not there counts as gone: a
// 404 or 410, an archived realm's 403, or a redirect to another path (a
// response that serves no file with a status below 400). Any other answer,
// such as a 5xx, and a read that fails, throws, so the caller can tell a
// failure that may pass from a removal.
export async function moduleFileIsServed(
  reader: Reader,
  urls: URL[],
): Promise<boolean> {
  let read = await readServedFile(reader, urls)();
  if (read.file) {
    return true;
  }
  let status = read.missingStatus;
  if (status < 400 || status === 403 || status === 404 || status === 410) {
    return false;
  }
  throw new Error(
    `reading ${urls.map((url) => url.href).join(', ')} answered ${status}`,
  );
}

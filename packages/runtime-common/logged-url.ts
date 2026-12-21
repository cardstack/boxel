import { CAPTURE_URL_TOKEN_PARAM } from './capture-url-token.ts';

// A request URL safe to write to a log line: the bearer credentials a URL can
// carry are redacted, since these lines ship to Loki. Those are the
// capture-URL token (`?token=`) and an OAuth access token presented as
// `?access_token=`, which the realm refuses but still logs the refusal of.
// Mirrors the request-log middleware's `loggableRequestURL`, needed again here
// because the realm's own logger (auth-failure and capture-token warnings)
// bypasses that middleware. A no-op when no such param is present.
const LOGGED_URL_TOKEN_PARAMS = [CAPTURE_URL_TOKEN_PARAM, 'access_token'];

export function maskLoggedURL(urlString: string): string {
  try {
    let url = new URL(urlString);
    let present = LOGGED_URL_TOKEN_PARAMS.filter((name) =>
      url.searchParams.has(name),
    );
    if (present.length === 0) {
      return urlString;
    }
    for (let name of present) {
      url.searchParams.set(name, 'REDACTED');
    }
    return url.href;
  } catch {
    return urlString;
  }
}

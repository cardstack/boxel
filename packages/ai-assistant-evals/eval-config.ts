// Who owns the evaluations workspace and writes the result cards, and where
// the workspace is created. The eval users that drive the browsers are
// separate (EVAL_USERS in the spec).

import { isHttpsLoopback } from '@cardstack/runtime-common/is-https-loopback';

export const HOST_URL = process.env.EVAL_HOST_URL ?? 'https://localhost:4200';
export const REALM_SERVER_URL =
  process.env.EVAL_REALM_SERVER_URL ?? 'https://localhost:4201';

// The local stack serves the host and the realm server over a mkcert
// certificate the browser may not trust. The browser's certificate checks are
// relaxed only when both are loopback (ADR 020 §1.5): against a remote host, a
// relaxed check hands the session and its auth tokens to anyone who can
// intercept the connection.
export const RELAX_BROWSER_CERTIFICATE_CHECKS =
  isHttpsLoopback(HOST_URL) && isHttpsLoopback(REALM_SERVER_URL);
export const WRITER_USER = process.env.EVAL_WRITER_USER ?? 'user';
export const WRITER_PASSWORD = process.env.EVAL_WRITER_PASSWORD ?? 'password';

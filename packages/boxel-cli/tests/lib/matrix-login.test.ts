import { describe, it, expect } from 'vitest';

import {
  MATRIX_LOGIN_MAX_RETRY_WAIT_MS,
  matrixLogin,
} from '../../src/lib/auth.ts';

const MATRIX_URL = 'https://matrix.example.test/';

function rateLimited(retryAfterMs: number) {
  return Response.json(
    {
      errcode: 'M_LIMIT_EXCEEDED',
      error: 'Too Many Requests',
      retry_after_ms: retryAfterMs,
    },
    { status: 429 },
  );
}

function signedIn() {
  return Response.json({
    access_token: 'matrix-token',
    device_id: 'DEVICE',
    user_id: '@example-user:example.test',
  });
}

// A Matrix server that answers each sign-in with the next response in line.
function matrix(...answers: (() => Response)[]) {
  let requests: string[] = [];
  let waits: number[] = [];
  let fetchFn = (async (url: string | URL) => {
    requests.push(String(url));
    let next = answers.shift();
    if (!next) {
      throw new Error('unexpected sign-in');
    }
    return next();
  }) as typeof fetch;
  let sleep = async (ms: number) => {
    waits.push(ms);
  };
  return { requests, waits, fetchFn, sleep };
}

describe('matrixLogin', () => {
  it('signs in again once, after the wait a rate limit names', async () => {
    let server = matrix(() => rateLimited(1_500), signedIn);

    let auth = await matrixLogin(MATRIX_URL, 'example-user', 'password', {
      fetchFn: server.fetchFn,
      sleep: server.sleep,
    });

    expect(auth.accessToken).toBe('matrix-token');
    expect(server.waits).toEqual([1_500]);
    expect(server.requests).toEqual([
      'https://matrix.example.test/_matrix/client/v3/login',
      'https://matrix.example.test/_matrix/client/v3/login',
    ]);
  });

  it('fails without waiting when the rate limit is longer than it waits for', async () => {
    let server = matrix(() => rateLimited(MATRIX_LOGIN_MAX_RETRY_WAIT_MS + 1));

    await expect(
      matrixLogin(MATRIX_URL, 'example-user', 'password', {
        fetchFn: server.fetchFn,
        sleep: server.sleep,
      }),
    ).rejects.toThrow('Matrix login failed: 429');
    expect(server.waits).toEqual([]);
    expect(server.requests).toHaveLength(1);
  });

  it('fails when the sign-in after the wait is rate-limited again', async () => {
    let server = matrix(
      () => rateLimited(1_000),
      () => rateLimited(1_000),
    );

    await expect(
      matrixLogin(MATRIX_URL, 'example-user', 'password', {
        fetchFn: server.fetchFn,
        sleep: server.sleep,
      }),
    ).rejects.toThrow('Matrix login failed: 429');
    expect(server.waits).toEqual([1_000]);
    expect(server.requests).toHaveLength(2);
  });
});

import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';

import {
  changeCodemodBatch,
  releaseCodemodNotices,
  startCodemodBatch,
  startCodemodDryRuns,
} from '../../src/commands/realm-server/codemod.js';

const SEED = 'a realm secret seed for tests';

describe('boxel realm-server codemod', () => {
  it.each([{ realmURL: 'https://realms.example.test/a/b/' }, { all: true }])(
    'asks the realm server to dry-run %j with an operator token for codemod',
    async (realms) => {
      let requests: { url: string; init: RequestInit }[] = [];
      let started = await startCodemodDryRuns({
        realmServerUrl: 'https://realms.example.test',
        realmSecretSeed: SEED,
        realms: realms as { all: true },
        fetch: (async (url: string, init: RequestInit) => {
          requests.push({ url, init });
          return Response.json({ realms: 1, jobIds: [7] }, { status: 202 });
        }) as unknown as typeof globalThis.fetch,
      });

      expect(started).toEqual({ realms: 1, jobIds: [7] });
      expect(requests).toHaveLength(1);
      let [{ url, init }] = requests;
      expect(url).toBe('https://realms.example.test/_codemod/dry-runs');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual(realms);
      let token = new Headers(init.headers)
        .get('Authorization')!
        .replace(/^Bearer /, '');
      expect(jwt.verify(token, SEED)).toMatchObject({
        operator: 'codemod',
        aud: 'https://realms.example.test',
      });
    },
  );

  it('starts a batch and changes the open one', async () => {
    let requests: unknown[] = [];
    let options = {
      realmServerUrl: 'https://realms.example.test',
      realmSecretSeed: SEED,
      fetch: (async (url: string, init: RequestInit) => {
        requests.push([init.method, url, JSON.parse(init.body as string)]);
        return Response.json({});
      }) as unknown as typeof globalThis.fetch,
    };

    await startCodemodBatch({
      ...options,
      realms: { next: 10 },
      atOnce: 2,
      waiveNotice: true,
    });
    await startCodemodBatch({
      ...options,
      realms: { realmURLs: ['https://realms.example.test/a/b/'] },
      includeReverted: true,
    });
    await changeCodemodBatch({ ...options, action: 'pause' });

    let batches = 'https://realms.example.test/_codemod/batches';
    expect(requests).toEqual([
      ['POST', batches, { next: 10, atOnce: 2, waiveNotice: true }],
      [
        'POST',
        batches,
        {
          realmURLs: ['https://realms.example.test/a/b/'],
          includeReverted: true,
        },
      ],
      ['PATCH', `${batches}/open`, { action: 'pause' }],
    ]);
  });

  it('asks the realm server to release notices with an operator token for codemod', async () => {
    let request: { url: string; init: RequestInit } | undefined;
    let answer = await releaseCodemodNotices({
      realmServerUrl: 'https://realms.example.test',
      realmSecretSeed: SEED,
      realms: { all: true },
      fetch: (async (url: string, init: RequestInit) => {
        request = { url, init };
        return Response.json({ released: 2, alreadyReleased: 1 });
      }) as unknown as typeof globalThis.fetch,
    });

    expect(answer).toEqual({ released: 2, alreadyReleased: 1 });
    expect(request!.url).toBe(
      'https://realms.example.test/_codemod/notice-releases',
    );
    expect(JSON.parse(request!.init.body as string)).toEqual({ all: true });
    let token = new Headers(request!.init.headers)
      .get('Authorization')!
      .replace(/^Bearer /, '');
    expect(jwt.verify(token, SEED)).toMatchObject({ operator: 'codemod' });
  });

  it('reports a refused call with its status', async () => {
    await expect(
      startCodemodDryRuns({
        realmServerUrl: 'https://realms.example.test',
        realmSecretSeed: SEED,
        realms: { realmURL: 'https://realms.example.test/gone/' },
        fetch: (async () =>
          new Response('not a realm', {
            status: 404,
          })) as unknown as typeof globalThis.fetch,
      }),
    ).rejects.toThrow(/HTTP 404: not a realm/);
  });
});

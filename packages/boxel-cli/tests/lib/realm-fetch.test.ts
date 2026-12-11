import { describe, it, expect, vi, afterEach } from 'vitest';
import { realmFetch } from '../../src/lib/realm-fetch.ts';

// Every write the CLI sends a realm names boxel-cli as its channel, which the
// realm's history records; reads carry no channel.

afterEach(() => {
  vi.unstubAllGlobals();
});

async function channelSent(init: RequestInit): Promise<string | null> {
  const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchSpy);
  await realmFetch('https://realms.example.test/r/a.gts', init);
  const sent = (fetchSpy.mock.calls[0] as unknown[])[1] as RequestInit;
  return new Headers(sent.headers).get('X-Boxel-Write-Channel');
}

describe('realmFetch → write channel', () => {
  it('names boxel-cli on writes and keeps their other headers', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);
    await realmFetch('https://realms.example.test/r/a.gts', {
      method: 'POST',
      headers: { Authorization: 'token', 'X-Boxel-Push-Id': 'p1' },
      body: 'a',
    });
    const sent = new Headers(
      ((fetchSpy.mock.calls[0] as unknown[])[1] as RequestInit).headers,
    );
    expect(sent.get('X-Boxel-Write-Channel')).toBe('boxel-cli');
    expect(sent.get('Authorization')).toBe('token');
    expect(sent.get('X-Boxel-Push-Id')).toBe('p1');

    expect(await channelSent({ method: 'DELETE' })).toBe('boxel-cli');
  });

  it('sends no channel on reads, including a POST that overrides to QUERY', async () => {
    expect(await channelSent({})).toBeNull();
    expect(
      await channelSent({
        method: 'POST',
        headers: { 'X-HTTP-Method-Override': 'QUERY' },
      }),
    ).toBeNull();
  });
});

import '../helpers/setup-realm-server.ts';
import * as fs from 'fs';
import * as os from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { rri } from '@cardstack/runtime-common';
import type { Realm } from '@cardstack/runtime-common';
import {
  installSecretsKeyring,
  LocalKeyProvider,
  resetSecretsAtRest,
} from '#realm-server/lib/secrets-at-rest/index';
import {
  configureOutbound,
  resetOutbound,
} from '#realm-server/lib/outbound/client';
import {
  ensureMatrixAdminUser,
  getTestPrerenderer,
  stopTestPrerenderServer,
} from '#realm-server/tests/helpers/index';
import { secureSessionAuth } from '#realm-server/tests/helpers/secure-session';
import {
  startStubVendor,
  type StubVendor,
} from '#realm-server/tests/helpers/stub-vendor';
import {
  getTestDbAdapter,
  startTestRealmServer,
  stopTestRealmServer,
  TEST_REALM_SERVER_URL,
  TEST_USERNAME,
  TEST_PASSWORD,
  matrixURL,
} from '../helpers/integration.ts';
import { ProfileManager } from '../../src/lib/profile-manager.ts';
import {
  keysAdd,
  keysShare,
  keysShow,
  type KeysCommandDeps,
} from '../../src/commands/keys/manage.ts';
import {
  keysApprove,
  keysPending,
  keysRevoke,
  keysUngrant,
} from '../../src/commands/keys/approve.ts';
import { invokeOperation } from '../../src/commands/operations.ts';
import { listOwnBindings } from '../../src/lib/key-bindings.ts';
import { SecureSessionRequestError } from '../../src/lib/secure-session.ts';

// ============================================================================
// Approving a card's operations from the terminal, against the stub vendor:
// an approval that grants the key a new destination is confirmed in the
// secure window and doesn't complete from the terminal alone; one that
// reuses the grant approves the class as one batch in the terminal; a
// changed request is listed as pending; revoking and removing the grant take
// the approvals away; and invoking from the CLI reaches the vendor.
// ============================================================================

const realmServerUrl = `${TEST_REALM_SERVER_URL}/`;
const realm = `${TEST_REALM_SERVER_URL}/test/`;
const secureOriginURL = new URL('https://secure.cli-keys-approve.test/secure');
const matrixId = `@${TEST_USERNAME}:localhost`;
const KEY_VALUE = 'sk-approve-test-4f3e2d1c';

function stdinWith(text: string): NodeJS.ReadStream {
  let stdin = new PassThrough();
  stdin.end(text);
  return stdin as unknown as NodeJS.ReadStream;
}

function serviceSource(
  vendorURL: string,
  { edited = false, elsewhereURL }: { edited?: boolean; elsewhereURL: string },
) {
  return `
    import { contains, field, CardDef } from "@cardstack/base/card-api";
    import StringField from "@cardstack/base/string";
    import { operation, params } from "@cardstack/base/operations";

    export class Service extends CardDef {
      @field title = contains(StringField);

      @operation static list = {
        base: 'callApi',
        label: 'List items',
        url: '${vendorURL}/echo',
        headers: { authorization: 'Bearer {{userKey}}' },
      };

      @operation static create = {
        base: 'callApi',
        label: 'Create an item',
        params: { name: StringField },
        method: 'POST',
        url: '${vendorURL}/echo',
        headers: { authorization: '${edited ? 'Token' : 'Bearer'} {{userKey}}' },
        json: { name: params('name') },
      };

      @operation static remove = {
        base: 'callApi',
        label: 'Remove an item',
        method: 'DELETE',
        url: '${vendorURL}/echo',
        headers: { authorization: 'Bearer {{userKey}}' },
      };

      @operation static ping = {
        base: 'callApi',
        label: 'Ping',
        url: '${vendorURL}/echo',
      };
    }

    // Sends to another host, which no test grants the key.
    export class Elsewhere extends CardDef {
      @operation static other = {
        base: 'callApi',
        label: 'Read from the other host',
        url: '${elsewhereURL}/echo',
        headers: { authorization: '${edited ? 'Token' : 'Bearer'} {{userKey}}' },
      };
    }
  `;
}

// A card whose operation sends the workspace's share of a key, which an
// approval names by the share's label.
function sharedServiceSource(vendorURL: string) {
  return `
    import { CardDef } from "@cardstack/base/card-api";
    import { operation } from "@cardstack/base/operations";

    export class SharedService extends CardDef {
      @operation static forecast = {
        base: 'callApi',
        label: 'Read the forecast',
        url: '${vendorURL}/echo',
        headers: { authorization: 'Bearer {{apiKey:snow}}' },
      };
    }
  `;
}

// A label over 80 characters, which the `@operation` decorator refuses, so
// the module fails to load and the realm has no definition for its type.
function longLabelSource(vendorURL: string) {
  return `
    import { CardDef } from "@cardstack/base/card-api";
    import { operation } from "@cardstack/base/operations";

    export class LongLabel extends CardDef {
      @operation static forecast = {
        base: 'callApi',
        label: '${'Read the forecast for every resort in the region, '.repeat(2).trim()}',
        url: '${vendorURL}/echo',
        headers: { authorization: 'Bearer {{userKey}}' },
      };
    }
  `;
}

describe('boxel keys approve, revoke, pending, ungrant and operations invoke (integration)', () => {
  let configDir: string;
  let pm: ProfileManager;
  let deps: KeysCommandDeps;
  let vendor: StubVendor;
  let testRealm: Realm;
  let keyId: string;
  // The approve pages the CLI opened, and the bindings that existed when the
  // window was opened, before it approved anything.
  let windows: {
    url: URL;
    fragment: URLSearchParams;
    bindingsBefore: number;
  }[];

  // How the stand-in approve page ends: approving what the CLI named, or
  // cancelled before approving anything.
  let windowEnds: 'approved' | 'cancelled' = 'approved';
  // The key the stand-in approve page fills each slot with, when the person
  // chooses another than the one the CLI named.
  let windowFillsWith: string | undefined;

  async function signInOnSecureOrigin() {
    let response = await fetch(`${realmServerUrl}_secure-session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/vnd.api+json',
        Origin: secureOriginURL.origin,
      },
      body: JSON.stringify({
        data: {
          type: 'secure-session',
          attributes: {
            username: TEST_USERNAME,
            password: TEST_PASSWORD,
            client: 'cli',
          },
        },
      }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as any).data.attributes;
  }

  async function bindingCount() {
    let [{ count }] = (await getTestDbAdapter()!.execute(
      `SELECT COUNT(*)::int AS count FROM key_bindings`,
    )) as { count: number }[];
    return count;
  }

  // Stands in for the browser. The CLI's sign-in link signs in on the secure
  // origin and hands the session to the CLI's listener, as the window's form
  // does. The approve page signs in with the window's own session, builds
  // the card's batch, approves the operations the CLI named with the key it
  // named (for interactive use too when the CLI opened it so), and tells the
  // CLI's listener the approval is made, as the page does.
  async function browser(link: string): Promise<boolean> {
    let url = new URL(link);
    expect(url.origin).toBe(secureOriginURL.origin);
    if (url.pathname.endsWith('/cli-sign-in')) {
      let session = await signInOnSecureOrigin();
      let handedOver = await fetch(
        `http://127.0.0.1:${url.searchParams.get('port')}/callback`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            state: url.searchParams.get('state')!,
            secure_session: session.token,
            user_id: session.user,
            expires_at: session.expiresAt,
          }).toString(),
        },
      );
      expect(handedOver.status).toBe(200);
      return true;
    }
    expect(url.pathname).toBe(`${secureOriginURL.pathname}/approve`);
    let fragment = new URLSearchParams(url.hash.slice(1));
    windows.push({ url, fragment, bindingsBefore: await bindingCount() });
    if (windowEnds === 'cancelled') {
      void (async () => {
        let told = await fetch(
          `http://127.0.0.1:${fragment.get('cli_port')}/callback`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              state: fragment.get('cli_state')!,
              window_outcome: 'cancelled',
            }).toString(),
          },
        );
        expect(told.status).toBe(200);
      })();
      return true;
    }
    void (async () => {
      let window = await secureSessionAuth(getTestDbAdapter()!, matrixId);
      let headers = {
        Authorization: window,
        Origin: secureOriginURL.origin,
        'Content-Type': 'application/vnd.api+json',
      };
      let batch = (
        (await (
          await fetch(`${realmServerUrl}_key-bindings/batch`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              data: {
                type: 'key-binding-batch',
                attributes: {
                  target: {
                    kind: 'type',
                    module: fragment.get('module'),
                    name: fragment.get('name'),
                    realm: fragment.get('realm'),
                  },
                  interactive: true,
                },
              },
            }),
          })
        ).json()) as any
      ).data.attributes;
      let named = new Set(fragment.get('operations')!.split(','));
      let operations = batch.groups.flatMap((group: any) =>
        group.operations
          .filter((o: any) => named.has(o.name))
          .map((o: any) => ({
            codeRef: {
              module: batch.card.module,
              name: batch.card.exportName,
            },
            operation: o.name,
            expectedDestination: group.destination.href,
            slots: Object.fromEntries(
              o.slots.map((s: any) => [
                s.slot,
                {
                  keyId: windowFillsWith ?? fragment.get('key'),
                  expectedFingerprint: s.fingerprint,
                },
              ]),
            ),
          })),
      );
      let approved = await fetch(`${realmServerUrl}_key-bindings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          data: {
            type: 'key-binding-approval',
            attributes: {
              realm: batch.realm.url,
              operations,
              interactive: fragment.get('interactive') === '1',
            },
          },
        }),
      });
      expect(approved.status, await approved.clone().text()).toBe(201);
      let told = await fetch(
        `http://127.0.0.1:${fragment.get('cli_port')}/callback`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            state: fragment.get('cli_state')!,
            window_outcome: 'done',
          }).toString(),
        },
      );
      expect(told.status).toBe(200);
    })();
    return true;
  }

  beforeAll(async () => {
    installSecretsKeyring(await new LocalKeyProvider().loadDataKeys());
    configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
    await ensureMatrixAdminUser();
    vendor = await startStubVendor();
    let { realms } = await startTestRealmServer({
      secureOriginURL,
      prerenderer: await getTestPrerenderer(),
      fileSystem: {
        'service.gts': serviceSource(vendor.url, {
          elsewhereURL: vendor.alternateUrl,
        }),
        'shared-service.gts': sharedServiceSource(vendor.url),
        'long-label.gts': longLabelSource(vendor.url),
        'the-long-label.json': {
          data: {
            type: 'card',
            attributes: {},
            meta: {
              adoptsFrom: {
                module: rri(`${realm}long-label`),
                name: 'LongLabel',
              },
            },
          },
        },
        'the-service.json': {
          data: {
            type: 'card',
            attributes: { title: 'the service' },
            meta: {
              adoptsFrom: { module: rri(`${realm}service`), name: 'Service' },
            },
          },
        },
      },
    });
    testRealm = realms.find((r) => r.url === realm)!;
    configDir = fs.mkdtempSync(join(os.tmpdir(), 'boxel-cli-keys-approve-'));
    pm = new ProfileManager(configDir);
    await pm.addProfile(
      matrixId,
      TEST_PASSWORD,
      'Keys Approve Test',
      matrixURL.href,
      realmServerUrl,
    );
    await pm.getOrRefreshServerToken();
    windows = [];
    deps = { profileManager: pm, openBrowserFn: browser };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let added = await keysAdd('my key', {
      ...deps,
      stdin: true,
      input: stdinWith(`${KEY_VALUE}\n`),
    });
    keyId = added.id;
  }, 600_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    try {
      await stopTestRealmServer();
    } finally {
      await stopTestPrerenderServer();
      await vendor?.close();
      resetOutbound();
      resetSecretsAtRest();
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  }, 600_000);

  it('confirms an approval that grants the key a new destination in the secure window, not the terminal', async () => {
    let result = await keysApprove('my key', {
      ...deps,
      operation: 'service#Service.list',
      realm,
      yes: true,
    });
    expect(windows).toHaveLength(1);
    let [opened] = windows;
    expect(
      opened!.bindingsBefore,
      'the terminal approved nothing before the window did',
    ).toBe(0);
    expect(opened!.fragment.get('operations')).toBe('list');
    expect(opened!.fragment.get('key')).toBe(keyId);
    expect(opened!.fragment.get('operation')).toBe('list');
    expect(result.via).toBe('window');
    expect(result.approved.map((b) => b.operation)).toEqual(['list']);

    let { key } = await keysShow('my key', deps);
    expect(key.grants).toEqual([
      expect.objectContaining({
        destination: `${vendor.url}/`,
        approvedVia: 'window',
      }),
    ]);
  });

  it('asks the realm server for anonymous use, which it refuses, even when the approval needs a new grant', async () => {
    let refused = await keysApprove('my key', {
      ...deps,
      operation: 'service#Elsewhere.other',
      realm,
      interactive: true,
      anonymous: true,
      yes: true,
    }).catch((e) => e);
    expect(refused).toBeInstanceOf(SecureSessionRequestError);
    expect(refused.status).toBe(403);
    expect(windows, 'no window is opened for it').toHaveLength(1);
    expect(await bindingCount()).toBe(1);
  });

  it('refuses a --slot approval that needs a new grant, since the window approves every slot', async () => {
    let refused = await keysApprove('my key', {
      ...deps,
      operation: 'service#Elsewhere.other',
      realm,
      slot: 'userKey',
      yes: true,
    }).catch((e) => e);
    expect(String(refused?.message)).toContain('approves every slot');
    expect(windows).toHaveLength(1);
    expect(await bindingCount()).toBe(1);
  });

  it('approves the rest of the class as one batch in the terminal, reusing the grant', async () => {
    let result = await keysApprove('my key', {
      ...deps,
      operation: 'service#Service',
      realm,
      yes: true,
    });
    expect(windows).toHaveLength(1);
    expect(result.via).toBe('cli');
    expect(result.approved.map((b) => b.operation).sort()).toEqual([
      'create',
      'remove',
    ]);
    let rows = (await getTestDbAdapter()!.execute(
      `SELECT DISTINCT batch_id, via FROM key_binding_approvals a
         JOIN key_bindings b ON b.approval_id = a.id
        WHERE b.operation_name IN ('create', 'remove')`,
    )) as { batch_id: string; via: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.via).toBe('cli');
    let { key } = await keysShow('my key', deps);
    expect(key.grants).toHaveLength(1);
  });

  it('lists an approval whose request changed since it was approved', async () => {
    expect(await keysPending(deps)).toEqual([]);
    await testRealm.write(
      'service.gts',
      serviceSource(vendor.url, {
        edited: true,
        elsewhereURL: vendor.alternateUrl,
      }),
    );
    let pending = await keysPending(deps);
    expect(
      pending.map(({ binding, reason }) => [binding.operation, reason]),
    ).toEqual([['create', 'changed']]);
  });

  it('revokes an approval, leaving its grant', async () => {
    let revoked = await keysRevoke('my key', {
      ...deps,
      // A full URL, extension and all: the realm server resolves it as it
      // keys bindings.
      operation: `${realm}service.gts#Service.remove`,
      realm,
      yes: true,
    });
    expect(revoked.map((b) => b.operation)).toEqual(['remove']);
    let left = await listOwnBindings(
      realmServerUrl,
      await pm.getOrRefreshServerToken(),
    );
    expect(left.map((b) => b.operation).sort()).toEqual(['create', 'list']);
    let { key } = await keysShow('my key', deps);
    expect(key.grants).toHaveLength(1);
  });

  it('invokes an operation, answering with what the vendor answered', async () => {
    let answer = await invokeOperation(`${realm}service#Service`, 'ping', {
      profileManager: pm,
    });
    expect(answer.status).toBe(200);
    expect(answer.result).toMatchObject({
      status: 200,
      body: { method: 'GET', path: '/echo' },
    });

    // The CLI is interactive, and `list` is approved for automations only.
    let refused = await invokeOperation(`${realm}the-service`, 'list', {
      profileManager: pm,
    });
    expect(JSON.stringify(refused.errors)).toContain(
      'interactive-use-not-approved',
    );
    expect(vendor.requests.some((r) => r.headers.authorization)).toBe(false);

    // Approved again with --interactive, from the terminal, since the key's
    // grant already covers the destination.
    let approved = await keysApprove('my key', {
      ...deps,
      operation: 'service#Service.list',
      realm,
      interactive: true,
      yes: true,
    });
    expect(approved.via).toBe('cli');
    expect(approved.approved.map((b) => [b.operation, b.interactive])).toEqual([
      ['list', true],
    ]);
    let answered = await invokeOperation(`${realm}the-service`, 'list', {
      profileManager: pm,
    });
    expect(answered.status, JSON.stringify(answered.errors)).toBe(200);
    expect(
      vendor.requests.some(
        (r) => r.headers.authorization === `Bearer ${KEY_VALUE}`,
      ),
    ).toBe(true);
  });

  it('removes a grant, revoking the approvals that send under it', async () => {
    let result = await keysUngrant('my key', {
      ...deps,
      destination: `${vendor.url}/`,
      yes: true,
    });
    expect(result.revoked.map((b) => b.operation).sort()).toEqual([
      'create',
      'list',
    ]);
    expect(await bindingCount()).toBe(0);
    let { key } = await keysShow('my key', deps);
    expect(key.grants).toEqual([]);
  });

  it('ends at once, approving nothing, when the secure window is cancelled', async () => {
    windowEnds = 'cancelled';
    try {
      let before = await bindingCount();
      let started = Date.now();
      await expect(
        keysApprove('my key', {
          ...deps,
          operation: 'service#Elsewhere.other',
          realm,
          yes: true,
        }),
      ).rejects.toThrow(/^Not approved: the secure window was closed/);
      expect(
        Date.now() - started,
        'it does not wait for the window to time out',
      ).toBeLessThan(60_000);
      expect(windows.at(-1)!.fragment.get('operations')).toBe('other');
      expect(await bindingCount()).toBe(before);
      let { key } = await keysShow('my key', deps);
      expect(
        key.grants?.map((g) => g.destination),
        'the key is granted nothing new',
      ).not.toContain(`${vendor.alternateUrl}/`);
    } finally {
      windowEnds = 'approved';
    }
  });

  it('says so when the secure window approves with another key than the one named', async () => {
    let spare = await keysAdd('spare key', {
      ...deps,
      stdin: true,
      input: stdinWith(`${KEY_VALUE}-spare\n`),
    });
    windowFillsWith = spare.id;
    let log = vi.mocked(console.log);
    log.mockClear();
    try {
      let result = await keysApprove('my key', {
        ...deps,
        operation: 'service#Elsewhere.other',
        realm,
        yes: true,
      });
      expect(result.via).toBe('window');
      expect(result.approved.map((b) => [b.operation, b.keyId])).toEqual([
        ['other', spare.id],
      ]);
      let printed = log.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toMatch(
        /The secure window approved .+ \(userKey\) with spare key, not my key\./,
      );
    } finally {
      windowFillsWith = undefined;
      await keysRevoke('spare key', {
        ...deps,
        operation: 'service#Elsewhere.other',
        realm,
        yes: true,
      });
    }
  });

  it('opens the secure window on interactive use for --interactive, when the approval needs a new grant', async () => {
    let result = await keysApprove('my key', {
      ...deps,
      operation: 'service#Elsewhere.other',
      realm,
      interactive: true,
      yes: true,
    });
    expect(result.via).toBe('window');
    let opened = windows[windows.length - 1]!;
    expect(opened.fragment.get('interactive')).toBe('1');
    expect(result.approved.map((b) => [b.operation, b.interactive])).toEqual([
      ['other', true],
    ]);

    // Its request changes. Approving it again without --interactive would
    // quietly return it to automations only, so that is refused, naming what
    // to do instead, and --interactive approves it in the terminal.
    await testRealm.write(
      'service.gts',
      serviceSource(vendor.url, { elsewhereURL: vendor.alternateUrl }),
    );
    let refused = await keysApprove('my key', {
      ...deps,
      operation: 'service#Elsewhere.other',
      realm,
      yes: true,
    }).catch((e) => e);
    expect(String(refused?.message)).toContain('Pass --interactive to keep');
    let again = await keysApprove('my key', {
      ...deps,
      operation: 'service#Elsewhere.other',
      realm,
      interactive: true,
      yes: true,
    });
    expect(again.via).toBe('cli');
    expect(again.approved.map((b) => [b.operation, b.interactive])).toEqual([
      ['other', true],
    ]);
  });

  it("says an approval names a share by its label when it names the shared key's own name", async () => {
    // With no share of the caller's in the realm, the batch lists no
    // `{{apiKey}}` slot at all, so approve says what would list one.
    let noShares = await keysApprove('my key', {
      ...deps,
      operation: 'shared-service#SharedService',
      realm,
      yes: true,
    }).catch((e: Error) => e);
    expect((noShares as Error).message).toContain(
      `is listed only once you have a share in ${realm}: \`boxel keys share <key> --realm ${realm} --as <label>\` makes one`,
    );

    await keysShare('my key', { ...deps, realm, as: 'Snow model' });
    // With a share in the realm, an operation with nothing to approve says
    // nothing about sharing.
    let keyless = await keysApprove('my key', {
      ...deps,
      operation: 'service#Service.ping',
      realm,
      yes: true,
    }).catch((e: Error) => e);
    expect((keyless as Error).message).toContain('has nothing to approve');
    expect((keyless as Error).message).not.toContain('boxel keys share');
    let byKeyName = await keysApprove('my key', {
      ...deps,
      operation: 'shared-service#SharedService',
      realm,
      yes: true,
    }).catch((e: Error) => e);
    expect((byKeyName as Error).message).toBe(
      `my key is one of your keys, but the slot apiKey:snow of Card takes a share in ${realm}, which approve names by the share's label (the --as of \`boxel keys share\`), not by the key's name. Your share of my key there is labelled "Snow model": name it instead`,
    );

    // A key with no share in the realm, beside one that has one.
    await keysAdd('unshared key', {
      ...deps,
      stdin: true,
      input: stdinWith(`${KEY_VALUE}\n`),
    });
    let unshared = await keysApprove('unshared key', {
      ...deps,
      operation: 'shared-service#SharedService.forecast',
      realm,
      yes: true,
    }).catch((e: Error) => e);
    expect((unshared as Error).message).toMatch(
      /^unshared key is one of your keys, but the slot apiKey:snow of forecast takes a share .* unshared key has no share there: `boxel keys share 'unshared key' --realm .* --as <label>` makes one, and approve then names that label$/,
    );
  });

  it('points at boxel lint when a card type has no definition because its module fails to load', async () => {
    let refused = await keysApprove('my key', {
      ...deps,
      operation: 'long-label#LongLabel',
      realm,
      yes: true,
    }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SecureSessionRequestError);
    expect((refused as SecureSessionRequestError).status).toBe(404);
    expect((refused as SecureSessionRequestError).reason).toContain(
      `If the realm, the module and the class LongLabel are right, the card type may have no definition`,
    );
    expect((refused as SecureSessionRequestError).reason).toContain(
      `\`boxel lint --realm ${realm}\` shows why`,
    );

    // Named with its extension, the module's file is linted alone.
    let withExtension = await keysApprove('my key', {
      ...deps,
      operation: 'long-label.gts#LongLabel',
      realm,
      yes: true,
    }).catch((e: unknown) => e);
    expect((withExtension as SecureSessionRequestError).reason).toContain(
      `\`boxel lint long-label.gts --realm ${realm}\` shows why`,
    );

    let onType = await invokeOperation(
      `${realm}long-label#LongLabel`,
      'forecast',
      { profileManager: pm },
    );
    expect(JSON.stringify(onType.errors)).toContain('target-not-found');
    expect(onType.hint).toContain(`boxel lint --realm ${realm}`);

    let onCard = await invokeOperation(`${realm}the-long-label`, 'forecast', {
      profileManager: pm,
    });
    expect(JSON.stringify(onCard.errors)).toContain('unknown-operation');
    expect(onCard.hint).toContain(`boxel lint --realm ${realm}`);
  });
});

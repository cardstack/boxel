import { describe, it, expect } from 'vitest';
import { keyNamedForShareSlot, plan } from '../../src/commands/keys/approve.ts';
import {
  approvalBatch,
  type ApprovalBatch,
  type BatchOperation,
  type BatchSlot,
} from '../../src/lib/key-bindings.ts';

// `boxel keys approve` fills a slot only with a key or share the approval
// batch's `fillers` offer for it, for the use it approves for, as the secure
// window's approve page does.

const KEY = 'key-1';
const OTHER_KEY = 'key-2';
const SHARE = 'share-1';

function slotOf(slot: string, key: BatchSlot['key']): BatchSlot {
  return {
    slot,
    key,
    status: 'new',
    fingerprint: `fp-${slot}`,
    snapshot: {
      placement: 'header',
      placementName: 'authorization',
    } as BatchSlot['snapshot'],
  };
}

function operationOf(
  name: string,
  slots: BatchSlot[],
  status: BatchOperation['status'] = 'new',
): BatchOperation {
  return {
    name,
    label: name,
    method: 'GET',
    path: `/${name}`,
    instance: null,
    status,
    slots,
  };
}

function batchOf(
  fillers: ApprovalBatch['fillers'],
  operations: { host: string; operations: BatchOperation[] }[] = [
    {
      host: 'api.vendor.test',
      operations: [
        operationOf('list', [
          slotOf('userKey', 'userKey'),
          slotOf('apiKey:team', 'apiKey'),
        ]),
      ],
    },
  ],
): ApprovalBatch {
  return {
    realm: { url: 'https://realms.example.test/r/', name: 'R' },
    card: {
      name: 'Service',
      module: 'https://m.test/service',
      exportName: 'S',
    },
    instance: null,
    review: false,
    groups: operations.map(({ host, operations }) => ({
      destination: {
        href: `https://${host}/`,
        host,
        path: '/',
        registrableDomain: host,
      },
      operations,
    })),
    remaining: 0,
    keys: [
      {
        id: KEY,
        name: 'mine',
        kind: 'static',
        state: 'active',
        covers: ['https://api.vendor.test/'],
      },
      {
        id: OTHER_KEY,
        name: 'elsewhere',
        kind: 'oauth-connection',
        state: 'active',
        covers: [],
      },
    ],
    shares: [
      {
        id: SHARE,
        label: 'mine',
        keyId: 'k',
        keyName: 'k',
        covers: [],
        interactive: false,
        dailyBudget: 100,
      },
    ],
    fillers,
  };
}

describe('boxel keys approve: which slots a named key fills', () => {
  it('fills the slots the batch offers the key and share for', () => {
    let planned = plan(
      batchOf({
        automations: { userKey: [KEY, OTHER_KEY], 'apiKey:team': [SHARE] },
        interactive: {},
      }),
      'mine',
      { use: 'automations' },
    );
    expect(planned).toHaveLength(1);
    expect(planned[0]!.fills.map((f) => [f.slot, f.id])).toEqual([
      ['userKey', KEY],
      ['apiKey:team', SHARE],
    ]);
  });

  it("refuses a key the batch doesn't offer for its slot, naming the slot and where it sends", () => {
    expect(() =>
      plan(
        batchOf({
          automations: { userKey: [KEY], 'apiKey:team': [] },
          interactive: {},
        }),
        'elsewhere',
        { use: 'automations' },
      ),
    ).toThrow(
      "elsewhere can't fill the slot userKey of Service: it isn't a kind of key that slot takes, or its credential isn't good at api.vendor.test, where the batch sends it. Name another key or share",
    );
  });

  it('refuses when one of the slots it would fill is not offered, pointing at --slot for the rest its grants cover', () => {
    expect(() =>
      plan(
        batchOf({
          automations: { userKey: [KEY], 'apiKey:team': [] },
          interactive: {},
        }),
        'mine',
        { use: 'automations' },
      ),
    ).toThrow(
      "mine can't fill the slot apiKey:team of Service: it isn't a kind of key that slot takes, or its credential isn't good at api.vendor.test, where the batch sends it. Pass --slot userKey to approve only what it fills, or name another key or share",
    );
    let planned = plan(
      batchOf({
        automations: { userKey: [KEY], 'apiKey:team': [] },
        interactive: {},
      }),
      'mine',
      { use: 'automations', slot: 'userKey' },
    );
    expect(planned[0]!.fills.map((f) => f.slot)).toEqual(['userKey']);
  });

  it("doesn't point at --slot when what it fills needs a new grant, which the secure window approves with every slot", () => {
    let batch = batchOf({
      automations: { userKey: [KEY], 'apiKey:team': [] },
      interactive: {},
    });
    batch.keys[0]!.covers = [];
    expect(() => plan(batch, 'mine', { use: 'automations' })).toThrow(
      /where the batch sends it\. Name another key or share$/,
    );
  });

  it('names the hosts of only the operations its fillers weigh', () => {
    let batch = batchOf({ automations: { userKey: [] }, interactive: {} }, [
      {
        host: 'api.vendor.test',
        operations: [operationOf('list', [slotOf('userKey', 'userKey')])],
      },
      {
        host: 'other.vendor.test',
        operations: [operationOf('remove', [slotOf('userKey', 'userKey')])],
      },
    ]);
    expect(() => plan(batch, 'elsewhere', { use: 'automations' })).toThrow(
      "elsewhere can't fill the slot userKey of Service: it isn't a kind of key that slot takes, or its credential isn't good at every one of api.vendor.test, other.vendor.test, where the batch sends it. Name another key or share",
    );
    // Weighed by only the operation approved.
    expect(() =>
      plan(batch, 'elsewhere', {
        use: 'automations',
        operation: 'remove',
      }),
    ).toThrow(
      "elsewhere can't fill the slot userKey of Service: it isn't a kind of key that slot takes, or its credential isn't good at other.vendor.test, where the operations approved send it. Name another key or share",
    );
  });

  it('reads the fillers of the use it approves for', () => {
    let fillers = {
      automations: { userKey: [KEY] },
      interactive: { userKey: [OTHER_KEY] },
    };
    let batch = batchOf(fillers, [
      {
        host: 'api.vendor.test',
        operations: [operationOf('list', [slotOf('userKey', 'userKey')])],
      },
      {
        host: 'other.vendor.test',
        operations: [
          operationOf(
            'remove',
            [slotOf('userKey', 'userKey')],
            'automations-only',
          ),
        ],
      },
    ]);
    expect(
      plan(batch, 'elsewhere', { use: 'interactive' }).map(
        (p) => p.operation.name,
      ),
    ).toEqual(['list', 'remove']);
    // For automations, an operation approved for automations only isn't one the
    // batch weighs, so its host isn't named.
    expect(() => plan(batch, 'elsewhere', { use: 'automations' })).toThrow(
      /isn't good at api\.vendor\.test, where/,
    );
    expect(() => plan(batch, 'mine', { use: 'interactive' })).toThrow(
      /isn't good at every one of api\.vendor\.test, other\.vendor\.test, where/,
    );
  });
});

describe('boxel keys approve: a key named where a slot takes a share', () => {
  const shareSlotOnly = [
    {
      host: 'api.vendor.test',
      operations: [operationOf('list', [slotOf('apiKey:snow', 'apiKey')])],
    },
  ];
  function withShares(shares: ApprovalBatch['shares']): ApprovalBatch {
    return {
      ...batchOf({ automations: {}, interactive: {} }, shareSlotOnly),
      shares,
    };
  }
  function shareOf(label: string, keyName: string) {
    return {
      id: `share-${label}`,
      label,
      keyId: `key-${keyName}`,
      keyName,
      covers: [],
      interactive: false,
      dailyBudget: 100,
    };
  }

  it("names the key's shares in the realm by their labels", () => {
    let message = keyNamedForShareSlot(
      withShares([
        shareOf('Snow model', 'snow-model'),
        shareOf('Other', 'other-key'),
      ]),
      'snow-model',
      {},
    );
    expect(message).toBe(
      'snow-model is one of your keys, but the slot apiKey:snow of Service takes a share in https://realms.example.test/r/, which approve names by the share\'s label (the --as of `boxel keys share`), not by the key\'s name. Your share of snow-model there is labelled "Snow model": name it instead',
    );
  });

  it('lists every share of the key when it has several', () => {
    expect(
      keyNamedForShareSlot(
        withShares([shareOf('A', 'snow-model'), shareOf('B', 'snow-model')]),
        'snow-model',
        { operation: 'list' },
      ),
    ).toMatch(
      /of list takes a share .* Your shares of snow-model there are labelled "A", "B": name one of those instead$/,
    );
  });

  it('says how to share the key when it has no share in the realm', () => {
    expect(keyNamedForShareSlot(withShares([]), 'snow-model', {})).toMatch(
      /snow-model has no share there: `boxel keys share snow-model --realm https:\/\/realms\.example\.test\/r\/ --as <label>` makes one, and approve then names that label$/,
    );
  });
});

describe('boxel keys approve: asking for the batch an approval covers', () => {
  const target = { kind: 'instance' as const, url: 'https://r.test/card' };
  function answering(statuses: { status: number; body: unknown }[]) {
    let asked: Record<string, unknown>[] = [];
    let fetchFn = (async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)).data.attributes);
      let { status, body } = statuses.shift()!;
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { asked, fetchFn };
  }
  const answer = {
    status: 200,
    body: { data: { attributes: { groups: [], keys: [], shares: [] } } },
  };

  it('asks with the operations it covers', async () => {
    let { asked, fetchFn } = answering([answer]);
    await approvalBatch(
      'https://realms.example.test/',
      'token',
      { target, operations: ['list'] },
      fetchFn,
    );
    expect(asked).toEqual([{ target, review: false, operations: ['list'] }]);
  });

  it("passes on the realm server's refusal", async () => {
    let { fetchFn } = answering([
      {
        status: 400,
        body: { errors: ['operations is a list of operation names'] },
      },
    ]);
    await expect(
      approvalBatch(
        'https://realms.example.test/',
        'token',
        { target, operations: ['list'] },
        fetchFn,
      ),
    ).rejects.toThrow('operations is a list of operation names');
  });
});

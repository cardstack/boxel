// The fault fixtures, against a fake `/mcp` and a fake process table: the
// proxy forwards with the run's token and drops only the chosen answer, after
// the realm has it; the hold pauses only the target stack's workers and
// always resumes them.

import { strict as assert } from 'node:assert';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  IndexingHold,
  stackWorkers,
  type ProcessInfo,
} from '../faults/hold-indexing.ts';
import { startProxy } from '../faults/proxy.ts';

async function fakeMcp() {
  let received: { headers: IncomingHttpHeaders; body: string }[] = [];
  let server = createServer(async (req, res) => {
    let body = '';
    for await (let chunk of req) {
      body += chunk;
    }
    received.push({ headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function call(tool: string) {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: tool, arguments: {} },
  });
}

test('the proxy sends the run’s token in place of any the client sends', async () => {
  let mcp = await fakeMcp();
  let proxy = await startProxy({ upstream: mcp.url, token: 'run-token' });
  try {
    let response = await fetch(proxy.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer client-token',
      },
      body: call('boxel_read_card'),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      jsonrpc: '2.0',
      id: 1,
      result: { ok: true },
    });
    assert.equal(mcp.received[0].headers.authorization, 'Bearer run-token');
    assert.equal(mcp.received[0].body, call('boxel_read_card'));
  } finally {
    await proxy.close();
    await mcp.close();
  }
});

test('the proxy drops the first answer to the chosen tool, after /mcp has the call, and no other', async () => {
  let mcp = await fakeMcp();
  let proxy = await startProxy({
    upstream: mcp.url,
    token: 't',
    dropTool: 'boxel_update_cards',
  });
  let send = (tool: string) =>
    fetch(proxy.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: call(tool),
    });
  try {
    assert.equal((await send('boxel_read_card')).status, 200);
    await assert.rejects(send('boxel_update_cards'));
    assert.equal(mcp.received.length, 2, '/mcp got the dropped call');
    assert.deepEqual(proxy.dropped, ['boxel_update_cards']);
    assert.equal((await send('boxel_update_cards')).status, 200);
    assert.deepEqual(proxy.dropped, ['boxel_update_cards']);
  } finally {
    await proxy.close();
    await mcp.close();
  }
});

const HOST = 'realm-server.mine.localhost';

const PROCESSES: ProcessInfo[] = [
  { pid: 10, ppid: 1, args: `node main.ts --realm https://${HOST}/` },
  {
    pid: 20,
    ppid: 1,
    args: `node worker-manager.ts --toUrl=https://${HOST}/base/`,
  },
  { pid: 21, ppid: 20, args: `node worker.ts --priority=0` },
  { pid: 22, ppid: 21, args: `chrome --headless` },
  {
    pid: 30,
    ppid: 1,
    args: `node worker-manager.ts --serviceName=worker-test --toUrl=https://${HOST}/base/`,
  },
  { pid: 31, ppid: 30, args: `node worker.ts` },
  {
    pid: 40,
    ppid: 1,
    args: 'node worker-manager.ts --toUrl=https://realm-server.other.localhost/base/',
  },
  { pid: 41, ppid: 40, args: `node worker.ts` },
];

test('the hold targets this stack’s worker manager and everything under it, and nothing else', () => {
  assert.deepEqual(stackWorkers(PROCESSES, HOST).sort(), [20, 21, 22]);
});

test('the hold resumes what it paused, once, and refuses to hold nothing', () => {
  let signals: string[] = [];
  let hold = new IndexingHold([20, 21], (pid, signal) => {
    signals.push(`${signal} ${pid}`);
  });
  hold.resume();
  assert.deepEqual(signals, [], 'nothing to resume before a pause');
  hold.pause();
  hold.resume();
  hold.resume();
  assert.deepEqual(signals, [
    'SIGSTOP 20',
    'SIGSTOP 21',
    'SIGCONT 20',
    'SIGCONT 21',
  ]);
  assert.throws(() => new IndexingHold([], () => {}).pause(), /no worker/);
});

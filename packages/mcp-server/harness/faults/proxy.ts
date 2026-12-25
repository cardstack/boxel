// The harness proxy: a plain-HTTP server on 127.0.0.1 between the model's
// client and `/mcp`. It forwards each request to `/mcp` with the run's token,
// so the client's config never holds it, and answers with what `/mcp`
// answered.
//
// For the dropped-answer fault it lets the first call to one tool reach the
// realm, waits for the realm's answer, and when that answer isn't an error
// (so the write is saved) destroys the client's connection, as a network drop
// after the commit would.

import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface HarnessProxy {
  // The URL the client connects to.
  url: string;
  // The tools whose answer the proxy dropped, in order.
  dropped: string[];
  close(): Promise<void>;
}

// Headers the proxy doesn't pass on: hop-by-hop ones, the client's own
// credential, and a body length the forwarded body sets again.
const REQUEST_HEADERS_DROPPED = new Set([
  'host',
  'connection',
  'content-length',
  'authorization',
  'transfer-encoding',
]);
const RESPONSE_HEADERS_DROPPED = new Set([
  'connection',
  'content-length',
  'content-encoding',
  'transfer-encoding',
]);

export async function startProxy({
  upstream,
  token,
  dropTool,
  onCall,
  fetchFn = fetch,
}: {
  upstream: string;
  token: string;
  dropTool?: string;
  // Runs before each tool call goes on to `/mcp`, with the tool's name.
  onCall?: (tool: string) => void;
  fetchFn?: typeof fetch;
}): Promise<HarnessProxy> {
  let dropped: string[] = [];
  let server = createServer(async (req, res) => {
    // A listener that throws would leave the client waiting, so whatever
    // fails answers 502, or ends the connection once the answer started.
    try {
      let body = await readBody(req);
      let headers = new Headers();
      for (let [name, value] of Object.entries(req.headers)) {
        if (!REQUEST_HEADERS_DROPPED.has(name) && typeof value === 'string') {
          headers.set(name, value);
        }
      }
      headers.set('authorization', `Bearer ${token}`);
      let called = calledTool(body);
      if (called) {
        onCall?.(called);
      }
      let answer: Response;
      try {
        answer = await fetchFn(upstream, {
          method: req.method,
          headers,
          body:
            req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        });
      } catch (error) {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`the harness proxy couldn't reach /mcp: ${String(error)}`);
        return;
      }
      let out = Buffer.from(await answer.arrayBuffer());
      // A refused or failed call saved nothing, so its answer goes through.
      if (
        dropTool &&
        !dropped.length &&
        called === dropTool &&
        !isErrorAnswer(out)
      ) {
        dropped.push(called);
        req.socket.destroy();
        return;
      }
      let outHeaders: Record<string, string> = {};
      answer.headers.forEach((value, name) => {
        if (!RESPONSE_HEADERS_DROPPED.has(name)) {
          outHeaders[name] = value;
        }
      });
      res.writeHead(answer.status, outHeaders);
      res.end(out);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`the harness proxy failed: ${String(error)}`);
      }
    }
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  let { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    dropped,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  let chunks: Buffer[] = [];
  for await (let chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

// Whether a `tools/call` answer, as JSON or as one server-sent event, reports
// an error.
function isErrorAnswer(out: Buffer): boolean {
  let text = out.toString('utf8');
  let json = text.trimStart().startsWith('{')
    ? text
    : text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .join('');
  try {
    let message = JSON.parse(json) as {
      error?: unknown;
      result?: { isError?: boolean };
    };
    return Boolean(message.error) || message.result?.isError === true;
  } catch {
    return true;
  }
}

// The tool a `tools/call` request names, if the body is one.
function calledTool(body: Buffer): string | undefined {
  try {
    let message = JSON.parse(body.toString('utf8')) as {
      method?: string;
      params?: { name?: unknown };
    };
    return message.method === 'tools/call' &&
      typeof message.params?.name === 'string'
      ? message.params.name
      : undefined;
  } catch {
    return undefined;
  }
}

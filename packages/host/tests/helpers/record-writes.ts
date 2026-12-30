import { getService } from '@universal-ember/test-support';

// Records every request but a GET that reaches the network, with the headers
// it went out with, until `stop` is called. A request to a Matrix server is
// answered with a 204 without being sent; everything else goes out as usual.
export function recordWrites() {
  let { virtualNetwork } = getService('network');
  let send = virtualNetwork.fetch;
  let writes: { url: string; method: string; headers: Headers }[] = [];
  virtualNetwork.fetch = async (input, init) => {
    let url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : String(input);
    let method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (method !== 'GET') {
      writes.push({
        url,
        method,
        headers: new Headers(
          init?.headers ??
            (input instanceof Request ? input.headers : undefined),
        ),
      });
      if (url.includes('/_matrix/')) {
        return new Response(null, { status: 204 });
      }
    }
    return await send(input, init);
  };
  return {
    writes,
    // The write headers of the request sent to `url`.
    writeHeadersOf(url: string) {
      let headers = writes.find((write) => write.url === url)?.headers;
      return {
        channel: headers?.get('X-Boxel-Write-Channel'),
        agent: headers?.get('X-Boxel-Write-Agent'),
        room: headers?.get('X-Boxel-Write-Room'),
        toolCall: headers?.get('X-Boxel-Write-Tool-Call'),
      };
    },
    stop() {
      virtualNetwork.fetch = send;
    },
  };
}

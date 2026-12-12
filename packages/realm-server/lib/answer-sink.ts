import type Koa from 'koa';

// Where a forward writes the upstream's answer as it arrives (ADR 055 §1.3):
// the forward helpers (`proxy-forward.ts`) and the request forward's work
// write to it, and the transport that served the call implements it, so the
// work holds no request and builds no response. Over HTTP it is the client's
// response (`koaAnswerSink`).
//
// An answer is either written whole (`send`), or streamed: its head is set
// (`head`, which may be set again until the first chunk goes out), then its
// body is written chunk by chunk (`write`), and a body that fails partway is
// reset (`reset`) so the client can't take a partial body for a whole one.
export interface AnswerSink {
  // Fires when the client goes away before the answer is finished: a caller
  // enforcing its own deadline, a closed tab, a dropped connection. A reset
  // the sink made itself is not the client leaving.
  readonly gone: AbortSignal;
  // Whether the answer's head has gone out, after which its status can't
  // change.
  readonly headSent: boolean;
  // Whether the answer can take nothing more: the client left, or the
  // answer was reset.
  readonly closed: boolean;
  // Sets the status and headers of an answer whose body is streamed. Nothing
  // goes out until the first chunk is written.
  head(
    status: number,
    statusText: string,
    headers: Record<string, string>,
  ): void;
  // Writes one chunk of a streamed body. Without `stallMs` the chunk is
  // queued at once; with it, backpressure is waited out for at most that
  // long, and 'stalled' is answered when the client took nothing more in
  // that time. Once the client has gone, nothing is written.
  write(
    chunk: Uint8Array | string,
    stallMs?: number,
  ): Promise<'written' | 'stalled'>;
  // The whole answer at once.
  send(
    status: number,
    statusText: string,
    headers: Record<string, string>,
    body: string,
  ): void;
  // Fails a streamed answer whose body has started, with `error`, so the
  // client sees it fail rather than end.
  reset(error: Error): void;
}

// The `ctxt.state` key `reset` sets.
const SERVER_RESET = 'serverResetResponse';

// The client's response, as an answer sink. Its disconnect is observable on
// the response, not the request: Node destroys the request stream as soon as
// its body has been read, so `req` emits 'close' on every request, served or
// abandoned, and its deprecated 'aborted' event never fires once the body has
// arrived in full. `res` closes with `writableEnded` still false only when
// the socket went away before the response was finished, which is exactly the
// case worth cancelling.
//
// A sink made after the client already left, as one made once Clear has
// read the run's row can be, starts gone.
export function koaAnswerSink(ctxt: Koa.Context): AnswerSink {
  let controller = new AbortController();
  let clientLeft = () => {
    // A reset the server made itself is not the client leaving.
    if (!ctxt.res.writableEnded && !ctxt.state[SERVER_RESET]) {
      controller.abort(
        new Error('Client disconnected before the response was finished'),
      );
    }
  };
  if (ctxt.res.destroyed || ctxt.res.closed) {
    clientLeft();
  } else {
    ctxt.res.once('close', clientLeft);
  }
  let gone = controller.signal;
  let res = ctxt.res;
  // Set once the server resets the response itself. An HTTP/2 response has
  // no `destroyed` to say so.
  let wasReset = false;
  return {
    gone,
    get headSent() {
      return res.headersSent;
    },
    get closed() {
      return gone.aborted || res.destroyed || wasReset;
    },
    head(status, statusText, headers) {
      // An explicit null body tells Koa there is nothing more to send, so
      // once the route's handler returns, after the call's cost is recorded,
      // Koa only ends the response. A client that sees its response complete
      // can therefore rely on the charge and the in-flight slot having been
      // settled.
      ctxt.body = null;
      ctxt.status = status;
      // Koa's default for the status stands when the upstream sent none.
      if (statusText) {
        ctxt.message = statusText;
      }
      for (let [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() === 'transfer-encoding') {
          continue;
        }
        ctxt.set(name, value);
      }
      if (ctxt.req.httpVersionMajor < 2) {
        // Koa's null body removes Transfer-Encoding, which turns Node's
        // HTTP/1.1 response into one delimited by the connection closing,
        // where a cut looks like a normal end. Chunked framing keeps a cut
        // detectable. HTTP/2 frames the body itself and forbids the header.
        ctxt.set('Transfer-Encoding', 'chunked');
      }
    },
    async write(chunk, stallMs) {
      if (gone.aborted || res.destroyed || wasReset) {
        return 'written';
      }
      if (res.write(chunk) || stallMs === undefined) {
        return 'written';
      }
      return await new Promise<'written' | 'stalled'>((resolve) => {
        let finish = (outcome: 'written' | 'stalled') => {
          clearTimeout(timer);
          res.off('drain', done);
          res.off('close', done);
          gone.removeEventListener('abort', done);
          resolve(outcome);
        };
        let done = () => finish('written');
        let timer = setTimeout(() => finish('stalled'), stallMs);
        res.once('drain', done);
        res.once('close', done);
        gone.addEventListener('abort', done, { once: true });
      });
    },
    send(status, statusText, headers, body) {
      ctxt.status = status;
      // Koa's default for the status stands when the upstream sent none.
      if (statusText) {
        ctxt.message = statusText;
      }
      for (let [name, value] of Object.entries(headers)) {
        ctxt.set(name, value);
      }
      ctxt.body = body;
    },
    reset(error) {
      // The reset carries an error: over HTTP/2, a reset without one ends
      // the stream as a normal close, and the client would take the partial
      // body as whole. It is marked as the server's own, so `gone` does not
      // report it as the client leaving.
      wasReset = true;
      ctxt.state[SERVER_RESET] = true;
      res.destroy(error);
    },
  };
}

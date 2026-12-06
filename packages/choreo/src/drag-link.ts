/**
 * The links a drag's roles talk over (ADR 017 §1.8). Both kinds have one
 * interface, so the broker, a client and the ghost layer never know which
 * they are on:
 *
 * - `directLinks()`: two ends in one document, calling each other. The
 *   same-document shortcut.
 * - `channelLinks()`: the two ends of a `MessageChannel`. What a frame or a
 *   window uses, and, in one document, the loopback mode that runs the
 *   cross-document path: every message is structured-cloned, so nothing
 *   live can cross (§1.3).
 *
 * A request waits for its reply until its deadline, then fails (§1.6).
 */
import {
  type Envelope,
  isEnvelope,
  PROTOCOL_VERSION,
} from './drag-protocol.ts';

/** how long a request waits for its reply unless it says otherwise, in ms */
export const DEFAULT_DEADLINE = 3000;

type Handler = (body: never) => unknown;

export class DragLink {
  /** whether the far end is in this document, called directly */
  readonly direct: boolean;

  private handlers = new Map<string, Handler>();
  private nextId = 1;
  private pending = new Map<
    number,
    {
      reject: (e: Error) => void;
      resolve: (v: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private sendRaw: (message: Envelope) => void;

  constructor(direct: boolean, sendRaw: (message: Envelope) => void) {
    this.direct = direct;
    this.sendRaw = sendRaw;
  }

  /** answer messages of `kind`; for a request, what it returns is the reply */
  on<Body>(kind: string, handler: (body: Body) => unknown): () => void {
    this.handlers.set(kind, handler as Handler);
    return () => {
      if (this.handlers.get(kind) === handler) {
        this.handlers.delete(kind);
      }
    };
  }

  /** a message that wants no reply */
  post(kind: string, body?: unknown): void {
    this.sendRaw({ body, kind, v: PROTOCOL_VERSION });
  }

  /** a message whose reply it waits for, until `deadline` ms */
  request<Reply>(
    kind: string,
    body?: unknown,
    deadline = DEFAULT_DEADLINE,
  ): Promise<Reply> {
    let id = this.nextId++;
    return new Promise<Reply>((resolve, reject) => {
      let timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`no reply to ${kind} within ${deadline}ms`));
      }, deadline);
      this.pending.set(id, {
        reject,
        resolve: resolve as (v: unknown) => void,
        timer,
      });
      try {
        this.sendRaw({ body, id, kind, v: PROTOCOL_VERSION });
      } catch (e) {
        // a port refuses what it can't clone: something live tried to cross
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /** stop: every request still waiting fails now */
  close(): void {
    for (let [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('link closed'));
      this.pending.delete(id);
    }
    this.handlers.clear();
  }

  /** a message from the far end */
  receive(message: unknown): void {
    if (!isEnvelope(message)) {
      return;
    }
    if (message.re !== undefined) {
      let p = this.pending.get(message.re);
      if (!p) {
        return;
      }
      this.pending.delete(message.re);
      clearTimeout(p.timer);
      if (message.ok) {
        p.resolve(message.body);
      } else {
        p.reject(new Error(message.error ?? `${message.kind} refused`));
      }
      return;
    }
    let handler = this.handlers.get(message.kind);
    let { id, kind } = message;
    if (id === undefined) {
      handler?.(message.body as never);
      return;
    }
    if (!handler) {
      this.reply({ error: `nothing answers ${kind}`, kind, ok: false, re: id });
      return;
    }
    Promise.resolve()
      .then(() => handler(message.body as never))
      .then(
        (body) => this.reply({ body, kind, ok: true, re: id }),
        (e: unknown) =>
          this.reply({ error: String(e), kind, ok: false, re: id }),
      );
  }

  private reply(message: Omit<Envelope, 'v'>): void {
    this.sendRaw({ ...message, v: PROTOCOL_VERSION });
  }
}

/** two ends in one document that call each other: the shortcut */
export function directLinks(): [DragLink, DragLink] {
  // delivered on a microtask, so a message never re-enters its sender
  // while it is still sending, as a port's would not
  const a: DragLink = new DragLink(true, (m) =>
    queueMicrotask(() => b.receive(m)),
  );
  const b: DragLink = new DragLink(true, (m) =>
    queueMicrotask(() => a.receive(m)),
  );
  return [a, b];
}

/** the two ends of a port pair: across a document edge, or the loopback */
export function channelLinks(
  channel: MessageChannel = new MessageChannel(),
): [DragLink, DragLink] {
  return [portLink(channel.port1), portLink(channel.port2)];
}

/** one end on a port, such as one transferred to a frame */
export function portLink(port: MessagePort): DragLink {
  let link = new DragLink(false, (m) => port.postMessage(m));
  port.onmessage = (e: MessageEvent) => link.receive(e.data);
  port.start();
  return link;
}

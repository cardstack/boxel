/**
 * DragBroker: the one coordinator of every drag in a composition (ADR 017
 * §1.1). It knows each surface's rect in page space, finds the surface
 * under the pointer, asks that surface which of its targets is there, and
 * runs the drag's state machine with a deadline on every wait (§1.6). It
 * never draws what is carried, and never changes application data: it
 * reports an `Outcome` as soon as the drag is decided (§1.7), and whoever
 * owns the state makes the change.
 *
 *   lift      source asks; the ghost shows the face where it stood; only
 *             then does the source hide its original
 *   carrying  moves stream in; the ghost follows; the surface under the
 *             pointer offers a target, or none
 *   drop      the target adopts and says where the item lands; the outcome
 *             is reported; the ghost lands there; the target reveals; the
 *             source lets go
 *   home      no target, Escape, a failure or a deadline: the outcome is a
 *             cancel; the ghost goes home; the source restores
 *
 * The outcome never waits on the ghost's motion (ADR 007 §1.1).
 */
import { tracked } from '@glimmer/tracking';

import { DEFAULT_DEADLINE, type DragLink } from './drag-link.ts';
import {
  type Carried,
  contains,
  type Effect,
  type Offer,
  offset,
  type Outcome,
  type Point,
  type Rect,
} from './drag-protocol.ts';

interface Surface {
  id: string;
  link: DragLink;
  /** where the surface stands, in page space */
  rect: () => Rect;
}

interface Session {
  /** an offer has been asked for and not answered yet */
  asking: boolean;
  carried: Carried;
  /** where it stood, in page space */
  from: Rect;
  /** the surface the pointer was last over, and what it offered */
  offer: (Offer & { surface: string }) | null;
  /** a pointer that arrived while an offer was being asked for */
  pending: Point | null;
  phase: 'carrying' | 'dropping' | 'lifting' | 'returning';
  /** the pointer, in page space */
  point: Point;
  source: Surface;
}

export interface DragBrokerOptions {
  /** how long each request waits, in ms (default 3000) */
  deadline?: number;
  /** what a drag came to, as soon as it is decided */
  onOutcome: (outcome: Outcome) => void;
}

export class DragBroker {
  /** while a drag is under way: where it came from and what it is over */
  @tracked active: {
    carried: Carried;
    source: string;
    surface: string | null;
    target: string | null;
  } | null = null;

  private ghost: DragLink | null = null;
  private options: DragBrokerOptions;
  private session: Session | null = null;
  private surfaces: Surface[] = [];

  constructor(options: DragBrokerOptions) {
    this.options = options;
  }

  private get deadline(): number {
    return this.options.deadline ?? DEFAULT_DEADLINE;
  }

  /** the ghost layer's end of its link */
  connectGhost(link: DragLink): () => void {
    this.ghost = link;
    return () => {
      if (this.ghost === link) {
        this.ghost = null;
      }
    };
  }

  /**
   * A surface: a document, or a frame of one, standing at `rect` in page
   * space. Later surfaces stand above earlier ones.
   */
  connectSurface(id: string, link: DragLink, rect: () => Rect): () => void {
    let surface: Surface = { id, link, rect };
    this.surfaces.push(surface);
    let offs = [
      link.on<{ carried: Carried; point: Point }>('lift', (b) =>
        this.lift(surface, b.carried, b.point),
      ),
      link.on<{ point: Point }>('move', (b) => this.move(surface, b.point)),
      link.on('release', () => {
        if (this.session?.source === surface) {
          void this.drop();
        }
      }),
      link.on('cancel', () => {
        if (this.session?.source === surface) {
          void this.home();
        }
      }),
    ];
    return () => {
      offs.forEach((off) => off());
      this.surfaces = this.surfaces.filter((s) => s !== surface);
      if (this.session?.source === surface) {
        void this.home();
      }
    };
  }

  private toPage(surface: Surface, p: Point): Point {
    let r = surface.rect();
    return { x: p.x + r.x, y: p.y + r.y };
  }

  private toLocal(surface: Surface, p: Point): Point {
    let r = surface.rect();
    return { x: p.x - r.x, y: p.y - r.y };
  }

  /**
   * The item's box with its grip under the pointer, in page space: at the
   * shape of where it would land, when the target under it previews one, so
   * it is carried as what it will be; else at the shape it was lifted at
   */
  private held(s: Session): Rect {
    let { from, carried, point } = s;
    let { w, h } = s.offer?.preview ?? from;
    return {
      h,
      w,
      x: point.x - carried.grip.x * w,
      y: point.y - carried.grip.y * h,
    };
  }

  private async lift(
    source: Surface,
    carried: Carried,
    point: Point,
  ): Promise<{ ok: true }> {
    if (this.session) {
      throw new Error('a drag is already under way');
    }
    let ghost = this.ghost;
    if (!ghost) {
      throw new Error('no ghost layer');
    }
    let origin = source.rect();
    let session: Session = {
      asking: false,
      carried,
      from: offset(carried.from, origin),
      offer: null,
      pending: null,
      phase: 'lifting',
      point: this.toPage(source, point),
      source,
    };
    this.session = session;
    this.publish();
    try {
      await ghost.request(
        'show',
        { face: carried.face, rect: session.from, source: source.id },
        this.deadline,
      );
    } catch (e) {
      this.end(session);
      throw e;
    }
    if (this.session !== session) {
      // let go while the ghost was still showing it: it has nowhere to go
      ghost.post('hide');
      throw new Error('the drag ended while lifting');
    }
    session.phase = 'carrying';
    this.ghost?.post('follow', {
      grip: carried.grip,
      point: session.point,
      rect: this.held(session),
    });
    this.ask(session);
    return { ok: true };
  }

  private move(source: Surface, point: Point): void {
    let s = this.session;
    if (!s || s.source !== source) {
      return;
    }
    s.point = this.toPage(source, point);
    if (s.phase !== 'carrying') {
      return;
    }
    this.ghost?.post('follow', {
      accepting: Boolean(s.offer?.effect),
      grip: s.carried.grip,
      point: s.point,
      rect: this.held(s),
    });
    this.ask(s);
  }

  /** the topmost surface standing under a page point */
  private surfaceAt(p: Point): Surface | null {
    for (let i = this.surfaces.length - 1; i >= 0; i--) {
      let s = this.surfaces[i]!;
      if (contains(s.rect(), p)) {
        return s;
      }
    }
    return null;
  }

  /** ask the surface under the pointer what it offers; one question at a time */
  private ask(s: Session): void {
    if (s.asking) {
      s.pending = s.point;
      return;
    }
    let surface = this.surfaceAt(s.point);
    if (!surface) {
      this.settle(s, null);
      return;
    }
    s.asking = true;
    let local = this.toLocal(surface, s.point);
    surface.link
      .request<Offer>(
        'over',
        { carried: s.carried, point: local },
        this.deadline,
      )
      .catch(() => ({ effect: null, target: null }) as Offer)
      .then((offer) => {
        s.asking = false;
        if (this.session !== s || s.phase !== 'carrying') {
          return;
        }
        this.settle(s, offer.target ? { ...offer, surface: surface.id } : null);
        if (s.pending) {
          s.pending = null;
          this.ask(s);
        }
      });
  }

  private settle(s: Session, offer: Session['offer']): void {
    let was = s.offer;
    if (
      was &&
      (was.surface !== offer?.surface || was.target !== offer?.target)
    ) {
      this.byId(was.surface)?.link.post('leave', { target: was.target });
    }
    s.offer = offer;
    this.publish();
    // a new target may preview a new shape: the ghost takes it at once,
    // without waiting for the pointer to move
    if (s.phase === 'carrying') {
      this.ghost?.post('follow', {
        accepting: Boolean(offer?.effect),
        grip: s.carried.grip,
        point: s.point,
        rect: this.held(s),
      });
    }
  }

  private byId(id: string): Surface | undefined {
    return this.surfaces.find((s) => s.id === id);
  }

  private async drop(): Promise<void> {
    let s = this.session;
    if (!s) {
      return;
    }
    if (s.phase !== 'carrying') {
      // released while still lifting: let go once it has lifted, or not at all
      return this.home();
    }
    let offer = s.offer;
    let surface = offer ? this.byId(offer.surface) : undefined;
    if (!offer?.target || !offer.effect || !surface) {
      return this.home();
    }
    s.phase = 'dropping';
    let { effect, target } = offer as { effect: Effect; target: string };
    let landed: Rect;
    try {
      let reply = await surface.link.request<{ landed: Rect }>(
        'adopt',
        { carried: s.carried, effect, target },
        this.deadline,
      );
      landed = offset(reply.landed, surface.rect());
    } catch {
      s.phase = 'carrying';
      return this.home();
    }
    // before the outcome reaches the application: the ghost joins the
    // render the outcome causes as a leaver with the carried identity, so
    // a region that shows the item where it landed receives it and flies
    // the item itself from where the hand let go (ADR 012 §1.7); the
    // ghost then goes at once instead of landing on its own
    this.ghost?.post('dropping', { carried: s.carried, rect: landed });
    this.options.onOutcome({
      carried: s.carried,
      effect,
      kind: 'dropped',
      source: s.source.id,
      surface: surface.id,
      target,
    });
    await this.ghost
      ?.request('land', { rect: landed }, this.deadline)
      .catch(() => undefined);
    surface.link.post('reveal', { target });
    s.source.link.post('released', { effect, surface: surface.id, target });
    this.end(s);
  }

  private async home(): Promise<void> {
    let s = this.session;
    if (!s || s.phase === 'returning') {
      return;
    }
    let lifted = s.phase !== 'lifting';
    s.phase = 'returning';
    if (s.offer) {
      this.byId(s.offer.surface)?.link.post('leave', {
        target: s.offer.target,
      });
    }
    this.options.onOutcome({
      carried: s.carried,
      kind: 'cancelled',
      source: s.source.id,
    });
    if (lifted) {
      await this.ghost
        ?.request('home', { rect: s.from }, this.deadline)
        .catch(() => undefined);
    }
    s.source.link.post('restore');
    this.end(s);
  }

  private end(s: Session): void {
    if (this.session === s) {
      this.session = null;
      this.publish();
    }
  }

  private publish(): void {
    let s = this.session;
    this.active = s
      ? {
          carried: s.carried,
          source: s.source.id,
          surface: s.offer?.surface ?? null,
          target: s.offer?.target ?? null,
        }
      : null;
  }
}

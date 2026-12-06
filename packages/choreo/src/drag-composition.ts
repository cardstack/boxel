/**
 * A drag composition in one document (ADR 017 §1.8): the broker, the ghost
 * layer and a surface's client, wired over direct links (the shortcut) or
 * over `MessageChannel` loopbacks, which run the cross-document path inside
 * one document: every message is structured-cloned and every face redrawn
 * from markup, exactly as it would be across a frame's edge.
 *
 *   drag = composeDrag({ mode: 'direct', onOutcome: (o) => this.apply(o) });
 *   let client = drag.surface('board');
 *   <div {{drag.ghost.host}}></div>
 *
 * One document is one surface: its client answers for all its targets.
 * A frame's surface is connected to the broker with the frame's rect and
 * one end of a port pair the frame is handed.
 */
import { DragBroker, type DragBrokerOptions } from './drag-broker.ts';
import { DragClient, type DragClientOptions } from './drag-client.ts';
import { channelLinks, directLinks, type DragLink } from './drag-link.ts';
import type { Rect } from './drag-protocol.ts';
import { GhostLayer, type GhostLayerOptions } from './ghost-layer.ts';

export type DragMode = 'direct' | 'loopback';

export interface DragCompositionOptions extends DragBrokerOptions {
  ghost?: GhostLayerOptions;
  /** 'direct' (default) is the shortcut; 'loopback' runs the cross-document path */
  mode?: DragMode;
}

export interface DragComposition {
  broker: DragBroker;
  /** stop: every link closes, and a drag under way goes home */
  close: () => void;
  ghost: GhostLayer;
  mode: DragMode;
  /** a surface's client: this document, standing at `rect` (default the viewport) */
  surface: (
    id: string,
    options?: DragClientOptions & { rect?: () => Rect },
  ) => DragClient;
}

const viewport = (): Rect => ({
  h: window.innerHeight,
  w: window.innerWidth,
  x: 0,
  y: 0,
});

export function composeDrag(options: DragCompositionOptions): DragComposition {
  let mode = options.mode ?? 'direct';
  let pair = mode === 'direct' ? directLinks : () => channelLinks();
  let links: DragLink[] = [];
  let undo: (() => void)[] = [];
  let broker = new DragBroker(options);
  let [toGhost, ghostEnd] = pair();
  links.push(toGhost, ghostEnd);
  undo.push(broker.connectGhost(toGhost));
  let ghost = new GhostLayer(ghostEnd, options.ghost);
  return {
    broker,
    close() {
      undo.forEach((u) => u());
      links.forEach((l) => l.close());
    },
    ghost,
    mode,
    surface(id, { rect = viewport, ...clientOptions } = {}) {
      let [toSurface, surfaceEnd] = pair();
      links.push(toSurface, surfaceEnd);
      undo.push(broker.connectSurface(id, toSurface, rect));
      return new DragClient(surfaceEnd, clientOptions);
    },
  };
}

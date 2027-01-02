// This declaration is needed to satisfy the type checker.
declare module '@cardstack/boxel-host/tools/*' {
  const mod: any;
  export default mod;
}

// Pre-rename spelling of the tools/ specifiers; resolves to the same modules.
declare module '@cardstack/boxel-host/commands/*' {
  const mod: any;
  export default mod;
}

// The card runtime components (CardContainer, RealmIcon, BrokenLink), for
// programs that compile base without host sources. A wildcard, unlike an
// exact module name, loses to a `paths` match, so programs that map the three
// `@cardstack/boxel-host/components/<name>` specifiers onto host get the real
// signatures.
declare module '@cardstack/boxel-host/components/*' {
  const mod: any;
  export default mod;
  export type BrokenLinkErrorDoc = any;
  export type BrokenLinkFormat = any;
  export type BrokenLinkItemType = any;
  export type BrokenLinkState = any;
  export type BrokenLinkTemplateArgs = any;
  export type BrokenLinkViewFn = any;
  export type CardContainerSignature = any;
  export type RealmDisplayInfo = any;
}

// Host library modules card code may import, declared per module with their
// named exports so they type-check in programs that compile base without
// host sources — and without `esModuleInterop`, which rules out an `any`
// wildcard here. Programs with host sources map the
// `@cardstack/boxel-host/lib/*` prefix onto the real modules via `paths`.
declare module '@cardstack/boxel-host/lib/pdfjs-loader' {
  // Matches `loadPdfjs` in `packages/host/app/lib/pdfjs-loader.ts`.
  export function loadPdfjs(): Promise<any>;
}

declare module '@cardstack/boxel-host/lib/three-loader' {
  // Matches `loadThree` in `packages/host/app/lib/three-loader.ts`.
  export function loadThree(): Promise<{
    THREE: any;
    DRACOLoader: any;
    GLTFLoader: any;
    RectAreaLightUniformsLib: any;
    STLLoader: any;
    ThreeMFLoader: any;
  }>;
}

declare module '@cardstack/boxel-host/lib/motion-tokens' {
  // Matches `packages/host/app/components/ai-assistant/motion/tokens.ts`.
  export const EASE: readonly [0.2, 0.8, 0.2, 1];
  export const DURATION: {
    readonly feedback: 0.14;
    readonly enter: 0.24;
    readonly move: 0.28;
    readonly exit: 0.18;
    readonly space: 0.32;
  };
  export const MAX_FRAME_STEP: 20;
  export const RISE: 6;
  export function motionEnabled(regionKey?: string): boolean;
}

declare module '@cardstack/boxel-host/lib/signed-capture' {
  // Matches `packages/host/app/lib/signed-capture.gts`. `SignedCapture`
  // yields [signedUrl, errorMessage]; `SignedCaptureLink` renders an anchor
  // that opens its capture URL in a new tab with a fresh token, or with
  // `download` saves it as a file, named `filename` when one is given.
  import type { ComponentLike } from '@glint/template';
  export const SignedCapture: ComponentLike<{
    Args: { url?: string | null };
    Blocks: { default: [string | undefined, string | undefined] };
  }>;
  export const SignedCaptureLink: ComponentLike<{
    // `kind`/`size` pass through to the shared Button (typed as string here
    // so programs without boxel-ui in their graph still check).
    Args: {
      url?: string | null;
      download?: boolean;
      filename?: string | null;
      kind?: string;
      size?: string;
    };
    Blocks: { default: [] };
    Element: HTMLButtonElement | HTMLAnchorElement;
  }>;
}

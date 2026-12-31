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

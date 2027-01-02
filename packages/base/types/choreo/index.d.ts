// The motion packages, for programs that compile base without their built
// declarations. Wildcards, unlike exact module names, lose to a specifier that
// resolves, so a program that can see the packages' sources or declarations
// gets the real types.
declare module 'glimmer-motion*' {
  export const motion: any;
}

declare module '@cardstack/choreo*' {
  export const Choreo: any;
}

import CardPill from '@cardstack/boxel-host/components/card-pill';

// card-pill exists in host, but host serves card code only its card runtime
// components, so a card importing it would fail to load. parse has to report
// it as unresolved rather than type-check it clean.
export const used = CardPill;

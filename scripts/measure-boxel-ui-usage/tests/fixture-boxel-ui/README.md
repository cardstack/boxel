A small stand-in for `packages/boxel-ui/src`, laid out and exported the way it
is, with only the components and knobs `analyze.test.mts` uses. The tests read
this instead of the real package so they keep passing as components are
removed from it.

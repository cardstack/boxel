// Test support for Pret UI's component tests. Listed in `.boxelignore`, so the
// realm doesn't serve it.
//
// Resolves once every IntersectionObserver made before the call has had its
// first report on whether its target is in view. A new observer's first report
// can run before theirs in the same rendering update, so this waits for a
// second new observer's, which comes in a later update.
export async function visibilityReported(el: Element): Promise<void> {
  for (let report = 0; report < 2; report++) {
    await new Promise<void>((resolve) => {
      let watch = new IntersectionObserver(() => {
        watch.disconnect();
        resolve();
      });
      watch.observe(el);
    });
  }
}

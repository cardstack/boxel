// Test support for Pret UI's component tests. Listed in `.boxelignore`, so the
// realm doesn't serve it.
//
// The rules of the `<style scoped>` block in `components/<name>.gts`, for a
// test to inject: the component's own block is inert in the test harness. They
// come back unscoped, so class selectors match the rendered markup as they are
// and `:deep(x)` becomes `:is(x)`. The harness names the workspace it serves in
// its page's realmURL parameter.
export async function componentCss(name: string): Promise<string> {
  let realm = new URLSearchParams(location.search).get('realmURL');
  if (!realm) throw new Error('the harness page has no realmURL parameter');
  let source = await (await fetch(new URL(`components/${name}.gts`, realm))).text();
  let match = source.match(/<style scoped>([\s\S]*?)<\/style>/);
  if (!match) throw new Error(`${name}.gts has no <style scoped> block`);
  // the harness serves the template body escaped, so a comment ends `*\/`
  return (
    match[1]!
      .replace(/\\\//g, '/')
      // `:is()` can't hold a pseudo-element, so `:deep(x::y)` becomes `:is(x)::y`
      .replace(/:deep\(([^()]*)(::[\w-]+)\)/g, ':is($1)$2')
      .replaceAll(':deep(', ':is(')
  );
}

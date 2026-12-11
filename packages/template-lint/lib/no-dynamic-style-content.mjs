import { Rule } from 'ember-template-lint';

// Reports a `{{…}}` value rendered inside a `<style>` element.
//
// In a plain `<style>` the value renders as CSS that applies to the whole
// page, host app included. Two values are allowed there: `themeScopedCss`
// output, which re-declares theme CSS under one container, and the URL in an
// `@import url(…)`, for theme font stylesheets. The @import check is
// syntactic: it can't tell a font stylesheet from any other.
//
// A `<style scoped>` is compiled at build time from its text alone
// (glimmer-scoped-css), so any value inside it is dropped, and so is a block
// (`{{#if}}`, `{{#each}}`) with the CSS in it. Every value and block is
// reported there, the two values above included.
//
// In a plain `<style>`, a block is not a value; the values inside it are
// checked.

const UNSCOPED_MESSAGE =
  'A `<style>` element must not render a `{{…}}` value: CSS built at runtime applies to the whole page, host app included. To theme a card, link a Theme card through `cardInfo.theme`. Component code that applies theme CSS itself passes it through `themeScopedCss`, which scopes it to one container.';

const SCOPED_MESSAGE =
  "A `{{…}}` value inside `<style scoped>` is dropped: scoped CSS is compiled at build time. Set the value as a CSS custom property in an element's `style` attribute instead.";

const SCOPED_BLOCK_MESSAGE =
  'A `{{#…}}` block inside `<style scoped>` is dropped with the CSS in it: scoped CSS is compiled at build time. Write the CSS outside the block and switch it with a class or `data-*` attribute selector instead.';

const IMPORT_URL_OPEN = /@import\s+url\(\s*(['"]?)$/;

function isThemeScopedCss(node) {
  return (
    node.path.type === 'PathExpression' &&
    node.path.original === 'themeScopedCss'
  );
}

function isImportUrl(siblings, index) {
  let before = siblings[index - 1];
  let after = siblings[index + 1];
  if (before?.type !== 'TextNode' || after?.type !== 'TextNode') {
    return false;
  }
  let open = IMPORT_URL_OPEN.exec(before.chars);
  if (!open) {
    return false;
  }
  let quote = open[1];
  return (
    after.chars.startsWith(quote) &&
    /^\s*\)/.test(after.chars.slice(quote.length))
  );
}

export default class NoDynamicStyleContent extends Rule {
  visitor() {
    let check = (siblings, scoped) => {
      siblings.forEach((child, index) => {
        switch (child.type) {
          case 'MustacheStatement':
            if (
              scoped ||
              !(isThemeScopedCss(child) || isImportUrl(siblings, index))
            ) {
              this.log({
                message: scoped ? SCOPED_MESSAGE : UNSCOPED_MESSAGE,
                node: child,
              });
            }
            break;
          case 'BlockStatement':
            if (scoped) {
              this.log({ message: SCOPED_BLOCK_MESSAGE, node: child });
              break;
            }
            check(child.program.body, scoped);
            if (child.inverse) {
              check(child.inverse.body, scoped);
            }
            break;
          case 'ElementNode':
            check(child.children, scoped);
            break;
        }
      });
    };

    return {
      ElementNode(node) {
        if (node.tag !== 'style') {
          return;
        }
        let scoped = node.attributes.some((attr) => attr.name === 'scoped');
        check(node.children, scoped);
      },
    };
  }
}

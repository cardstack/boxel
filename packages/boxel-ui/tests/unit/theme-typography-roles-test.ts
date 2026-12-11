import { module, test } from 'qunit';

// Outside a card nothing publishes the typography roles but theme.css, so a
// component that reads one with no fallback depends on these :root defaults.

const ROLES = [
  'heading',
  'section-heading',
  'subheading',
  'body',
  'caption',
  'ui-label',
  'eyebrow',
];
const PROPERTIES = [
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'letter-spacing',
];

function rootValue(name: string): string {
  return getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
}

module('Unit | theme-typography-roles', function () {
  test('every role token has a :root default', function (assert) {
    let missing = ROLES.flatMap((role) =>
      PROPERTIES.map((property) => `--boxel-${role}-${property}`),
    ).filter((name) => rootValue(name) === '');
    assert.deepEqual(missing, []);
  });

  test('a data-theme element resolves the roles and outline from its own tokens', function (assert) {
    // a card's page-wide rule
    let pageWide = document.createElement('style');
    pageWide.textContent =
      ":root { --font-sans: 'Comic Sans MS', cursive; --primary: #e11d48; }";
    document.head.append(pageWide);
    let chrome = document.createElement('div');
    chrome.setAttribute('data-theme', 'light');
    document.body.append(chrome);
    try {
      let style = getComputedStyle(chrome);
      let value = (name: string) => style.getPropertyValue(name).trim();
      assert.notStrictEqual(value('--font-sans'), rootValue('--font-sans'));
      assert.strictEqual(
        value('--boxel-body-font-family'),
        value('--font-sans'),
      );
      assert.strictEqual(
        value('--boxel-heading-font-family'),
        value('--font-sans'),
      );
      assert.strictEqual(value('--boxel-outline-color'), value('--primary'));
    } finally {
      chrome.remove();
      pageWide.remove();
    }
  });

  test('a data-theme element inside a card keeps the values its card container passes down', function (assert) {
    // a published page that themes itself on :root
    let pageWide = document.createElement('style');
    pageWide.textContent = ':root { --primary: #e11d48; }';
    document.head.append(pageWide);
    let card = document.createElement('div');
    card.setAttribute('data-boxel-card-container', '');
    // as CardContainer publishes a theme's roles
    card.style.setProperty('--boxel-body-font-family', 'Georgia, serif');
    card.style.setProperty('--boxel-heading-font-family', 'Georgia, serif');
    let scheme = document.createElement('div');
    scheme.setAttribute('data-theme', 'dark');
    card.append(scheme);
    document.body.append(card);
    try {
      let cardStyle = getComputedStyle(card);
      let schemeStyle = getComputedStyle(scheme);
      for (let name of [
        '--boxel-outline-color',
        '--boxel-body-font-family',
        '--boxel-heading-font-family',
      ]) {
        assert.strictEqual(
          schemeStyle.getPropertyValue(name).trim(),
          cardStyle.getPropertyValue(name).trim(),
          name,
        );
      }
    } finally {
      card.remove();
      pageWide.remove();
    }
  });

  test('body, caption and label tracking follow --tracking-normal', function (assert) {
    let tracking = rootValue('--tracking-normal');
    assert.strictEqual(rootValue('--boxel-body-letter-spacing'), tracking);
    assert.strictEqual(rootValue('--boxel-caption-letter-spacing'), tracking);
    assert.strictEqual(rootValue('--boxel-ui-label-letter-spacing'), tracking);
  });
});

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

// as the host's operator mode stamps <body>
function stampBody(): () => void {
  let previous = document.body.getAttribute('data-theme');
  document.body.setAttribute('data-theme', 'light');
  return () => {
    if (previous === null) {
      document.body.removeAttribute('data-theme');
    } else {
      document.body.setAttribute('data-theme', previous);
    }
  };
}

module('Unit | theme-typography-roles', function () {
  test('every role token has a :root default', function (assert) {
    let missing = ROLES.flatMap((role) =>
      PROPERTIES.map((property) => `--boxel-${role}-${property}`),
    ).filter((name) => rootValue(name) === '');
    assert.deepEqual(missing, []);
  });

  for (let scheme of ['light', 'dark']) {
    test(`under a stamped body, a ${scheme} data-theme element resolves the roles and outline from its own tokens`, function (assert) {
      // a card's page-wide rule
      let pageWide = document.createElement('style');
      pageWide.textContent =
        ":root { --font-sans: 'Comic Sans MS', cursive; --primary: #e11d48; }";
      document.head.append(pageWide);
      let unstamp = stampBody();
      let chrome = document.createElement('div');
      chrome.setAttribute('data-theme', scheme);
      // tokens unlike the stamp's, so inheriting from <body> can't pass
      chrome.style.setProperty('--font-sans', "'Courier New', monospace");
      chrome.style.setProperty('--primary', '#2563eb');
      document.body.append(chrome);
      try {
        let style = getComputedStyle(chrome);
        let value = (name: string) => style.getPropertyValue(name).trim();
        let bodyStyle = getComputedStyle(document.body);
        assert.notStrictEqual(
          value('--font-sans'),
          bodyStyle.getPropertyValue('--font-sans').trim(),
        );
        assert.notStrictEqual(
          value('--primary'),
          bodyStyle.getPropertyValue('--primary').trim(),
        );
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
        unstamp();
        pageWide.remove();
      }
    });
  }

  test('without a stamped body, a data-theme element keeps the roles and outline computed on :root', function (assert) {
    // a page without the stamp that themes itself on :root
    let pageWide = document.createElement('style');
    pageWide.textContent =
      ":root { --font-sans: 'Comic Sans MS', cursive; --primary: #e11d48; }";
    document.head.append(pageWide);
    let previous = document.body.getAttribute('data-theme');
    document.body.removeAttribute('data-theme');
    let wrapper = document.createElement('div');
    wrapper.setAttribute('data-theme', 'light');
    document.body.append(wrapper);
    try {
      let style = getComputedStyle(wrapper);
      for (let name of [
        '--boxel-body-font-family',
        '--boxel-heading-font-family',
        '--boxel-outline-color',
      ]) {
        assert.strictEqual(
          style.getPropertyValue(name).trim(),
          rootValue(name),
          name,
        );
      }
    } finally {
      wrapper.remove();
      if (previous !== null) {
        document.body.setAttribute('data-theme', previous);
      }
      pageWide.remove();
    }
  });

  test('a data-theme element inside a card keeps the values its card container passes down', function (assert) {
    let unstamp = stampBody();
    let card = document.createElement('div');
    card.setAttribute('data-boxel-card-container', '');
    // as CardContainer publishes a theme's roles
    card.style.setProperty('--boxel-body-font-family', 'Georgia, serif');
    card.style.setProperty('--boxel-heading-font-family', 'Georgia, serif');
    // an outline color no scheme's --primary gives, so a re-declaration shows
    card.style.setProperty('--boxel-outline-color', '#7c3aed');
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
      unstamp();
    }
  });

  test('body, caption and label tracking follow --tracking-normal', function (assert) {
    let tracking = rootValue('--tracking-normal');
    assert.strictEqual(rootValue('--boxel-body-letter-spacing'), tracking);
    assert.strictEqual(rootValue('--boxel-caption-letter-spacing'), tracking);
    assert.strictEqual(rootValue('--boxel-ui-label-letter-spacing'), tracking);
  });
});

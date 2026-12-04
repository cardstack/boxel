// The readMe a Pret UI component Spec returns from a search, built from its
// write-up.
import { module, test } from 'qunit';
import { readMeFromWriteup } from './writeup-readme';

const FENCE = '```';
const URL = 'https://example.test/pretui/components/badge.md';
const REF = { module: '@cardstack/pretui/components/badge', name: 'Badge' };
const IMPORT = `${FENCE}gts\nimport { Badge } from '@cardstack/pretui/components/badge';\n${FENCE}`;

const CONTENT = [
  '## What it is not',
  '',
  'A heading that only starts like the one the readMe reads.',
  '',
  '## What it is',
  '',
  'A round mark for a person. It shows a photo when there is one. It falls back to initials.',
  '',
  'A second paragraph that the readMe leaves out.',
  '',
  '### The contract',
  '',
  'A third-level heading the readMe does not read.',
  '',
  '## The contract',
  '',
  'The args it takes:',
  '',
  FENCE,
  '@name: string   (required)',
  "@size?: 'small' | 'large'",
  FENCE,
  '',
  'Text after the block that the readMe leaves out.',
  '',
  '## Prior art',
  '',
  FENCE,
  'a block in another section',
  FENCE,
].join('\n');

module('Pretui | writeup-readme | readMeFromWriteup', function () {
  test('holds the import line, the contract block, the lead and the write-up URL', function (assert) {
    assert.strictEqual(
      readMeFromWriteup(REF, { id: URL, content: CONTENT }),
      [
        IMPORT,
        `**Contract:**\n\n${FENCE}\n@name: string   (required)\n@size?: 'small' | 'large'\n${FENCE}`,
        `A round mark for a person. It shows a photo when there is one. Full write-up: \`${URL}\`.`,
      ].join('\n\n'),
    );
  });

  test('a default export imports as Component', function (assert) {
    assert.strictEqual(
      readMeFromWriteup(
        { module: '@cardstack/pretui/components/badge', name: 'default' },
        undefined,
      ),
      `${FENCE}gts\nimport Component from '@cardstack/pretui/components/badge';\n${FENCE}`,
    );
  });

  test('without a write-up it is the import line alone', function (assert) {
    assert.strictEqual(readMeFromWriteup(REF, undefined), IMPORT);
  });

  test('a write-up with no contract block gives the lead and the URL', function (assert) {
    assert.strictEqual(
      readMeFromWriteup(REF, {
        id: URL,
        content: '## What it is\n\nA round mark.\n\n## The contract\n\nIn prose.',
      }),
      `${IMPORT}\n\nA round mark. Full write-up: \`${URL}\`.`,
    );
  });

  test('the URL is the write-up the Spec links, whatever its module path', function (assert) {
    let readMe = readMeFromWriteup(
      { module: '@cardstack/pretui/surfaces-canvas-layout', name: 'GraphLayout' },
      { id: 'https://example.test/pretui/components/graph-layout.md', content: '' },
    );
    assert.ok(
      readMe.endsWith(
        'Full write-up: `https://example.test/pretui/components/graph-layout.md`.',
      ),
    );
  });
});

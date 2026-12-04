// The readMe a Pret UI component Spec returns from a search, built from its
// write-up.
import { module, test } from 'qunit';
import { readMeFromWriteup, writeupSection } from './writeup-readme';

const FENCE = '```';

const WRITEUP = [
  '## What it is',
  '',
  'A round mark for a person. It shows a photo when there is one. It falls back to initials.',
  '',
  'A second paragraph that the readMe leaves out.',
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
  'Not part of the readMe.',
].join('\n');

const REF = { module: '@cardstack/pretui/components/badge', name: 'Badge' };

module('Pretui | readMeFromWriteup', function () {
  test('holds the import line, the contract block and the lead sentences', function (assert) {
    assert.strictEqual(
      readMeFromWriteup(REF, WRITEUP),
      [
        `${FENCE}gts\nimport { Badge } from '@cardstack/pretui/components/badge';\n${FENCE}`,
        `**Contract:**\n\n${FENCE}\n@name: string   (required)\n@size?: 'small' | 'large'\n${FENCE}`,
        'A round mark for a person. It shows a photo when there is one. Full write-up: `components/badge.md` in the Pret UI realm.',
      ].join('\n\n'),
    );
  });

  test('a default export imports as Component', function (assert) {
    let readMe = readMeFromWriteup(
      { module: '@cardstack/pretui/components/badge', name: 'default' },
      undefined,
    );
    assert.strictEqual(
      readMe,
      `${FENCE}gts\nimport Component from '@cardstack/pretui/components/badge';\n${FENCE}`,
    );
  });

  test('without a write-up it is the import line alone', function (assert) {
    assert.strictEqual(
      readMeFromWriteup(REF, undefined),
      `${FENCE}gts\nimport { Badge } from '@cardstack/pretui/components/badge';\n${FENCE}`,
    );
  });

  test('a write-up with no contract block still gives its lead', function (assert) {
    let readMe = readMeFromWriteup(
      REF,
      '## What it is\n\nA round mark. For people.\n\n## The contract\n\nNo block here.',
    );
    assert.notOk(readMe.includes('**Contract:**'));
    assert.ok(
      readMe.endsWith(
        'A round mark. For people. Full write-up: `components/badge.md` in the Pret UI realm.',
      ),
    );
  });

  test('a section ends at the next heading', function (assert) {
    assert.strictEqual(
      writeupSection(WRITEUP, 'Prior art'),
      'Not part of the readMe.',
    );
    assert.strictEqual(writeupSection(WRITEUP, 'Theming'), '');
  });
});

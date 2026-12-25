import { module, test } from 'qunit';

import { skillNameFromId } from '@cardstack/host/lib/skill-tools';

module('Unit | skillNameFromId', function () {
  for (let [id, name] of [
    ['http://test-realm/skills/boxel-trip-planner/SKILL.md', 'trip planner'],
    ['@cardstack/skills/trip-planner/SKILL.md', 'trip planner'],
    ['@cardstack/skills/SKILL.md', 'skills'],
    ['https://my-skills.test/SKILL.md', 'my skills.test'],
    ['http://test-realm/notes/menu_writer.markdown', 'menu writer'],
    ['http://test-realm/Skill/caf%C3%A9-guide', 'café guide'],
    ['http://test-realm/Skill/100%-done', '100% done'],
  ] as const) {
    test(`${id} is named "${name}"`, function (assert) {
      assert.strictEqual(skillNameFromId(id), name);
    });
  }
});

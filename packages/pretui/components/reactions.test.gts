// Pretui — Reactions unit tests.
//
// Run with `boxel test`; deployment leaves `*.test.gts` off the realm.
import { module, test } from 'qunit';
import { render, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { Reactions, type Reaction } from './reactions';

module('Pretui | components/reactions', function (hooks) {
  setupCardTest(hooks);

  test('focus stays on its reaction when @reactions is replaced', async function (assert) {
    const REACTIONS: Reaction[] = [
      { key: '👍', by: ['Ann'] },
      { key: '🎉', by: ['Ben'] },
      { key: '👎', by: ['Cal'] },
    ];
    class State {
      @tracked reactions = REACTIONS;
    }
    let state = new State();
    const noop = () => {};
    await render(<template><Reactions @reactions={{state.reactions}} @onToggle={{noop}} /></template>);
    let pills = () => Array.from(document.querySelectorAll('[data-test-pretui-reaction]')) as HTMLElement[];
    let focused = pills()[1]!;
    focused.focus();

    state.reactions = REACTIONS.map((reaction) => ({ ...reaction, by: [...reaction.by, 'Dee'], mine: true }));
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the same reactions in new objects');
    assert.dom(focused).includesText('Ben, Dee', 'which shows who reacted now');
    assert.dom(focused).hasAttribute('aria-pressed', 'true');

    state.reactions = [{ ...REACTIONS[2]! }, { ...REACTIONS[1]! }, { ...REACTIONS[1]! }];
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the reactions around it reordered, removed and repeated');
    assert.strictEqual(pills().length, 3, 'each still draws a pill');
  });
});

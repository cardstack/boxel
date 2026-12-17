// Pretui — OtpInput unit tests.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness (the scoped-css attribute is stamped, the rules are
// not applied).
import { module, test } from 'qunit';
import {
  render,
  fillIn,
  focus,
  blur,
  triggerKeyEvent,
  triggerEvent,
  settled,
} from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { OtpInput } from './otp-input';

function q(sel: string): HTMLElement {
  return document.querySelector(sel) as HTMLElement;
}
function all(sel: string): HTMLElement[] {
  return Array.from(document.querySelectorAll(sel)) as HTMLElement[];
}
function otpSegs(): HTMLInputElement[] {
  return all('[data-test-pretui-otp-segment]') as HTMLInputElement[];
}
function otpText(): string {
  return otpSegs().map((s) => s.value).join('|');
}

module('Pretui | components/otp-input', function (hooks) {
  setupCardTest(hooks);

  test('OtpInput is a labeled group of six single-character fields', async function (assert) {
    await render(<template><OtpInput /></template>);
    let root = q('[data-test-pretui-otp-input]');
    assert.strictEqual(root.getAttribute('role'), 'group');
    assert.strictEqual(root.getAttribute('aria-label'), 'One-time code');
    let segs = otpSegs();
    assert.strictEqual(segs.length, 6);
    assert.deepEqual(segs.map((s) => s.maxLength), Array(6).fill(1));
    assert.deepEqual(
      segs.map((s) => s.getAttribute('aria-label')),
      [1, 2, 3, 4, 5, 6].map((n) => `Digit ${n} of 6`),
      'each slot says where it sits, so tabbing through is not six unnamed boxes',
    );
    assert.strictEqual(segs[0]?.autocomplete, 'one-time-code', 'only the first slot claims the autofill');
    assert.strictEqual(segs[1]?.autocomplete, 'off');
    assert.strictEqual(segs[0]?.type, 'text');
    assert.strictEqual(segs[0]?.inputMode, 'numeric', 'numeric by default');
  });

  test('OtpInput seeds from @defaultValue, filtered and truncated to its length', async function (assert) {
    await render(<template><OtpInput @length={{4}} @defaultValue='12a34567' /></template>);
    assert.strictEqual(otpText(), '1|2|3|4', 'the letter is dropped and the overflow trimmed');
  });

  test('OtpInput writes one slot per keystroke and walks the caret forward', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><OtpInput @length={{4}} @onValueChange={{record}} /></template>);
    let segs = otpSegs();

    await fillIn(segs[0] as HTMLElement, '4');
    assert.strictEqual(otpText(), '4|||');
    assert.deepEqual(seen, ['4'], 'the joined string, dense — no holes for empty slots');
    assert.strictEqual(document.activeElement, otpSegs()[1], 'the caret walked to the next slot');
  });

  test('OtpInput rejects a character outside its class and restores the slot', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><OtpInput @length={{4}} @defaultValue='7' @onValueChange={{record}} /></template>);
    await fillIn(otpSegs()[0] as HTMLElement, 'x');
    assert.strictEqual(otpText(), '7|||', 'the slot keeps what was there');
    assert.deepEqual(seen, [], 'and nothing was reported');
    let seg = otpSegs()[0] as HTMLInputElement;
    assert.deepEqual([seg.selectionStart, seg.selectionEnd], [0, 1], 'its character is selected, so the next key replaces it');
  });

  test('OtpInput accepts letters when its type says so', async function (assert) {
    await render(<template><OtpInput @length={{3}} @type='alphanumeric' /></template>);
    assert.strictEqual(otpSegs()[0]?.inputMode, 'text');
    await fillIn(otpSegs()[0] as HTMLElement, 'a');
    assert.strictEqual(otpText(), 'a||');
  });

  test('OtpInput distributes a multi-character burst across the slots (browser autofill)', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><OtpInput @length={{6}} @onValueChange={{record}} /></template>);
    // Written straight onto the element rather than through `fillIn`, which
    // refuses text longer than maxlength — a browser's OTP autofill does not.
    let first = otpSegs()[0] as HTMLInputElement;
    first.value = '482913';
    await triggerEvent(first, 'input');
    assert.strictEqual(otpText(), '4|8|2|9|1|3', 'autofill into the first box fills the whole code');
    assert.deepEqual(seen, ['482913']);
    let last = otpSegs()[5] as HTMLInputElement;
    assert.strictEqual(document.activeElement, last, 'the caret clamps to the last slot');
    assert.deepEqual([last.selectionStart, last.selectionEnd], [0, 1], 'its character is selected, so the next key replaces it');
  });

  test('OtpInput distributes a paste from the slot it landed on', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><OtpInput @length={{6}} @defaultValue='48' @onValueChange={{record}} /></template>);
    let event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: () => '29-13' },
    });
    (otpSegs()[2] as HTMLElement).dispatchEvent(event);
    await settled();
    assert.strictEqual(otpText(), '4|8|2|9|1|3', 'the separator is filtered out on the way in');
    assert.deepEqual(seen, ['482913']);
    assert.strictEqual(document.activeElement, otpSegs()[5], 'the caret clamps to the last slot');
  });

  test('OtpInput appends rather than leaving a hole when a write lands past the value', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    class Code {
      @tracked value = '4848';
    }
    let code = new Code();
    const update = (v: string) => {
      record(v);
      code.value = v;
    };
    await render(<template><OtpInput @length={{6}} @value={{code.value}} @onValueChange={{update}} /></template>);
    await focus(otpSegs()[4] as HTMLElement);
    code.value = '48';
    await settled();
    await fillIn(otpSegs()[4] as HTMLElement, '9');
    assert.strictEqual(otpText(), '4|8|9|||', 'the write clamped to the fill edge');
    assert.deepEqual(seen, ['489']);
    assert.strictEqual(
      document.activeElement,
      otpSegs()[3],
      'the caret follows the clamped write, not the slot that had focus',
    );
  });

  test('OtpInput sends focus on a slot past the value to the fill edge', async function (assert) {
    await render(<template><OtpInput @length={{6}} @defaultValue='48' /></template>);
    await focus(otpSegs()[4] as HTMLElement);
    assert.strictEqual(document.activeElement, otpSegs()[2], 'focus lands where the next character goes');
    await triggerKeyEvent(otpSegs()[2] as HTMLElement, 'keydown', 'ArrowRight');
    assert.strictEqual(document.activeElement, otpSegs()[2], 'Right stops at the fill edge');
    assert.deepEqual(
      otpSegs().map((s) => s.getAttribute('tabindex')),
      ['-1', '-1', '0', '-1', '-1', '-1'],
      'the fill edge is the only Tab stop',
    );
    await triggerKeyEvent(otpSegs()[2] as HTMLElement, 'keydown', 'Home');
    assert.deepEqual(
      otpSegs().map((s) => s.getAttribute('tabindex')),
      ['0', '-1', '-1', '-1', '-1', '-1'],
      'the Tab stop follows focus inside the code',
    );
    await blur(otpSegs()[0] as HTMLElement);
    assert.strictEqual(otpSegs()[2]?.getAttribute('tabindex'), '0', 'and returns to the fill edge when focus leaves');
  });

  test('OtpInput Backspace on a filled slot splices it out and walks back', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><OtpInput @length={{6}} @defaultValue='4829' @onValueChange={{record}} /></template>);
    await triggerKeyEvent(otpSegs()[1] as HTMLElement, 'keydown', 'Backspace');
    assert.deepEqual(seen, ['429'], 'the 8 is removed and the rest closes up');
    assert.strictEqual(otpText(), '4|2|9|||', 'and the slots repaint dense, with no gap where it was');
    assert.strictEqual(document.activeElement, otpSegs()[0], 'the caret walked back one slot');
  });

  test('OtpInput Backspace at the fill edge eats the character before it in one press', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><OtpInput @length={{6}} @defaultValue='482' @onValueChange={{record}} /></template>);
    await triggerKeyEvent(otpSegs()[3] as HTMLElement, 'keydown', 'Backspace');
    assert.deepEqual(seen, ['48'], 'one press, not two');
    assert.strictEqual(document.activeElement, otpSegs()[2], 'the caret steps back onto the new fill edge');
  });

  test('OtpInput Delete removes the character in place', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><OtpInput @length={{6}} @defaultValue='4829' @onValueChange={{record}} /></template>);
    await focus(otpSegs()[1] as HTMLElement);
    await triggerKeyEvent(otpSegs()[1] as HTMLElement, 'keydown', 'Delete');
    assert.deepEqual(seen, ['429']);
    assert.strictEqual(otpText(), '4|2|9|||');
    let seg = otpSegs()[1] as HTMLInputElement;
    assert.strictEqual(document.activeElement, seg, 'focus stays on the slot');
    assert.deepEqual([seg.selectionStart, seg.selectionEnd], [0, 1], 'and its new character is selected, so the next key replaces it');
  });

  test('OtpInput navigation keys move real focus between the slots without editing the value', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><OtpInput @length={{6}} @defaultValue='482' @onValueChange={{record}} /></template>);
    await focus(otpSegs()[2] as HTMLElement);
    await triggerKeyEvent(otpSegs()[2] as HTMLElement, 'keydown', 'ArrowRight');
    assert.strictEqual(document.activeElement, otpSegs()[3], 'Right moves to the next slot');
    await triggerKeyEvent(otpSegs()[3] as HTMLElement, 'keydown', 'ArrowLeft');
    assert.strictEqual(document.activeElement, otpSegs()[2], 'Left moves back');
    await triggerKeyEvent(otpSegs()[2] as HTMLElement, 'keydown', 'End');
    assert.strictEqual(document.activeElement, otpSegs()[3], 'End lands on the fill edge, not the last box');
    await triggerKeyEvent(otpSegs()[3] as HTMLElement, 'keydown', 'Home');
    assert.strictEqual(document.activeElement, otpSegs()[0]);
    assert.deepEqual(seen, [], 'moving the caret is not an edit');
    assert.strictEqual(otpText(), '4|8|2|||');
  });

  test('OtpInput keeps the segment inputs on a keystroke and walks focus to the next slot', async function (assert) {
    await render(<template><OtpInput @length={{6}} @defaultValue='48' /></template>);
    let seg = otpSegs()[2] as HTMLInputElement;
    await fillIn(seg, '9');
    assert.true(seg.isConnected, 'the input the user typed into is still in the document');
    assert.strictEqual(document.activeElement, otpSegs()[3], 'focus walked forward to the next slot');
    assert.strictEqual(otpText(), '4|8|9|||');
  });

  test('OtpInput walks focus forward under a controlled @value', async function (assert) {
    class Code {
      @tracked value = '48';
    }
    let code = new Code();
    const update = (v: string) => (code.value = v);
    await render(<template><OtpInput @length={{6}} @value={{code.value}} @onValueChange={{update}} /></template>);
    await fillIn(otpSegs()[2] as HTMLElement, '9');
    assert.strictEqual(code.value, '489');
    assert.strictEqual(otpText(), '4|8|9|||');
    assert.strictEqual(document.activeElement, otpSegs()[3], 'focus walked forward to the next slot');
  });

  test('OtpInput shows the kept value when a controlled @value declines an edit', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><OtpInput @length={{6}} @value='48' @onValueChange={{record}} /></template>);
    await fillIn(otpSegs()[2] as HTMLElement, '9');
    assert.strictEqual(otpText(), '4|8||||', 'a declined keystroke leaves its slot empty');
    let event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: () => '13' },
    });
    (otpSegs()[0] as HTMLElement).dispatchEvent(event);
    await settled();
    assert.strictEqual(otpText(), '4|8||||', 'a declined paste leaves the slots as they were');
    assert.deepEqual(seen, ['489', '13']);
  });

  test('OtpInput advances when a keystroke rewrites a slot with the same character', async function (assert) {
    await render(<template><OtpInput @length={{6}} @defaultValue='482' /></template>);
    await fillIn(otpSegs()[1] as HTMLElement, '8');
    assert.strictEqual(otpText(), '4|8|2|||');
    assert.strictEqual(document.activeElement, otpSegs()[2], 'an unchanged value is not a declined edit');
  });

  test('OtpInput keeps focus on the slot when a controlled @value declines an edit, and advances when it rewrites one', async function (assert) {
    class Code {
      @tracked value = 'AB';
    }
    let code = new Code();
    let accept = false;
    const update = (v: string) => {
      if (accept) code.value = v.toUpperCase();
    };
    await render(
      <template>
        <OtpInput @length={{6}} @type='alpha' @value={{code.value}} @onValueChange={{update}} />
      </template>,
    );
    await fillIn(otpSegs()[0] as HTMLElement, 'c');
    assert.strictEqual(document.activeElement, otpSegs()[0], 'a declined keystroke does not advance');
    assert.strictEqual(otpText(), 'A|B||||');
    let first = otpSegs()[0] as HTMLInputElement;
    assert.deepEqual([first.selectionStart, first.selectionEnd], [0, 1], 'the kept character is selected');
    accept = true;
    await fillIn(otpSegs()[2] as HTMLElement, 'c');
    assert.strictEqual(code.value, 'ABC');
    assert.strictEqual(otpText(), 'A|B|C|||', 'the slot shows the rewritten character');
    assert.strictEqual(document.activeElement, otpSegs()[3], 'a rewritten edit still advances');
    await fillIn(otpSegs()[0] as HTMLElement, 'a');
    assert.strictEqual(code.value, 'ABC');
    assert.strictEqual(document.activeElement, otpSegs()[1], 'a lowercase retype the parent uppercases advances');
    assert.strictEqual(otpText(), 'A|B|C|||', "the slot shows the parent's case");
  });

  test('OtpInput moves focus no further than a value the parent shortened', async function (assert) {
    class Code {
      @tracked value = '';
    }
    let code = new Code();
    const update = (v: string) => (code.value = v.slice(0, 2));
    await render(<template><OtpInput @length={{6}} @value={{code.value}} @onValueChange={{update}} /></template>);
    let first = otpSegs()[0] as HTMLInputElement;
    await focus(first);
    first.value = '4829';
    await triggerEvent(first, 'input');
    assert.strictEqual(code.value, '48');
    assert.strictEqual(document.activeElement, otpSegs()[2], 'focus lands on the fill edge of the kept value');
  });

  test('OtpInput keeps one Tab stop when @length shrinks under the focused slot', async function (assert) {
    class Size {
      @tracked length = 6;
    }
    let size = new Size();
    await render(<template><OtpInput @length={{size.length}} @defaultValue='48291' /></template>);
    await focus(otpSegs()[5] as HTMLElement);
    size.length = 4;
    await settled();
    assert.strictEqual(otpSegs().length, 4);
    assert.strictEqual(
      otpSegs().filter((s) => s.getAttribute('tabindex') === '0').length,
      1,
      'one slot stays in the Tab order',
    );
  });

  test('OtpInput says the word "complete" rather than relying on the tinted edge', async function (assert) {
    await render(<template><OtpInput @length={{3}} @defaultValue='48' /></template>);
    assert.strictEqual(q('[data-test-pretui-otp-input]').dataset['complete'], undefined);
    assert.strictEqual(q('[data-test-pretui-otp-input] [role="status"]').textContent?.trim(), '');

    await render(<template><OtpInput @length={{3}} @defaultValue='482' /></template>);
    assert.strictEqual(q('[data-test-pretui-otp-input]').dataset['complete'], 'true');
    assert.strictEqual(
      q('[data-test-pretui-otp-input] [role="status"]').textContent?.trim(),
      'One-time code complete',
      'the success edge is color-only information; this is the text channel beside it',
    );
  });

  test('OtpInput masks and disables on request', async function (assert) {
    await render(<template><OtpInput @length={{3}} @masked={{true}} @disabled={{true}} /></template>);
    let root = q('[data-test-pretui-otp-input]');
    assert.strictEqual(root.dataset['masked'], 'true');
    assert.strictEqual(root.dataset['disabled'], 'true');
    assert.deepEqual(otpSegs().map((s) => s.type), Array(3).fill('password'));
    assert.deepEqual(otpSegs().map((s) => s.disabled), Array(3).fill(true));
  });
});

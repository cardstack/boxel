import { find, triggerEvent, waitFor, waitUntil } from '@ember/test-helpers';

// Asserts that the AI assistant toast's View in chat button is what the
// pointer hits at its center, once the toast has slid into place, and returns
// the hit element. Click helpers dispatch straight to the button even when
// something covers it, so only this shows whether a person can see and reach
// it.
export async function assertAiToastButtonOnTop(
  assert: Assert,
): Promise<HTMLElement> {
  await waitFor('[data-test-ai-assistant-toast]');
  // The pointer over it keeps it from hiding itself for the rest of the test.
  await triggerEvent('[data-test-ai-assistant-toast-root]', 'mouseenter');
  let toast = find('[data-test-ai-assistant-toast-root]') as HTMLElement;
  await waitUntil(
    () =>
      ['none', 'matrix(1, 0, 0, 1, 0, 0)'].includes(
        getComputedStyle(toast).transform,
      ),
    { timeout: 3000, timeoutMessage: 'the toast never slid into place' },
  );
  let button = find('[data-test-ai-assistant-toast-button]') as HTMLElement;
  button.scrollIntoView({ block: 'nearest' });
  let box = button.getBoundingClientRect();
  let hit = document.elementFromPoint(
    box.left + box.width / 2,
    box.top + box.height / 2,
  );
  if (!(hit instanceof HTMLElement)) {
    throw new Error('no element is hit over View in chat');
  }
  assert.ok(
    button.contains(hit),
    `View in chat is on top (hit: ${hit.tagName}.${hit.getAttribute('class')})`,
  );
  return hit;
}

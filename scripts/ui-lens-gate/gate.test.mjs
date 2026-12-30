import assert from 'node:assert/strict';
import { test } from 'node:test';

import { missingAnswers, toolOutput, unread } from './check.mjs';
import { POST_WITHOUT, refusal, TRY_AGAIN } from './gate.mjs';
import { DOMAINS } from './rules.mjs';

const REVIEW = 'gh pr review 12 --comment --body';
const NOT_RUN = 'The ui-lens did not run on this change.';

// A gated repository with one UI diff. `started`, `asked` and `skips` record
// what the gate did.
function world({ run, answer, person = 'user_1', gated = true } = {}) {
  let state = {
    key: 'k1',
    runs: new Map(run ? [['k1', run]] : []),
    started: [],
    asked: [],
    skips: new Set(),
  };
  let deps = {
    inGatedRepo: async () => gated,
    reviewDiff: async () =>
      gated ? { key: state.key, files: ['a.gts'] } : undefined,
    savedRun: async (key) => state.runs.get(key),
    isRunning: async (key) =>
      state.started.includes(key) && !state.runs.has(key),
    startRun: async ({ key }) => {
      state.runs.delete(key);
      state.started.push(key);
    },
    savedSkip: async (key) => state.skips.has(key),
    saveSkip: async ({ key }) => state.skips.add(key),
    ask: async (reason) => {
      state.asked.push(reason);
      return { answer, person };
    },
  };
  return {
    state,
    refuse: (command) =>
      refusal(
        { tool_name: 'Bash', tool_input: { command }, cwd: '/repo' },
        deps,
      ),
  };
}

const complete = { complete: true };
const failed = { complete: false, reason: 'no CLI is signed in' };

test('a review with no run starts one and never offers to post without it', async () => {
  let { state, refuse } = world({ answer: POST_WITHOUT });
  assert.match(await refuse(`${REVIEW} "${NOT_RUN}"`), /has just started/);
  assert.match(await refuse(`${REVIEW} "${NOT_RUN}"`), /still running/);
  assert.deepEqual([state.started, state.asked], [['k1'], []]);
});

test('a complete run lets reviews of the diff through until the UI changes', async () => {
  let { state, refuse } = world({ run: complete });
  let comment = 'gh api repos/cardstack/boxel/pulls/12/comments -f body=x';
  assert.equal(await refuse(`${REVIEW} "x"`), undefined);
  assert.equal(await refuse(comment), undefined);
  state.key = 'k2';
  assert.match(await refuse(comment), /has just started/);
});

test('nothing holds a push or a new pull request', async () => {
  let { state, refuse } = world();
  for (let command of ['git push', 'gh pr create', 'gh pr ready 12']) {
    assert.equal(await refuse(command), undefined, command);
  }
  assert.deepEqual(state.started, []);
});

test('after a failed run, only a person choosing to post without it unlocks the review', async () => {
  for (let [answer, person, passes] of [
    [POST_WITHOUT, 'user_1', true],
    [POST_WITHOUT, undefined, false],
    ['yes', 'user_1', false],
    [undefined, undefined, false],
  ]) {
    // A default would fill in a missing person.
    let { state, refuse } = world({
      run: failed,
      answer,
      person: person ?? null,
    });
    let reason = await refuse(`${REVIEW} "${NOT_RUN}"`);
    assert.equal(reason === undefined, passes, `${answer} from ${person}`);
    assert.deepEqual(state.asked, [failed.reason]);
  }
});

test('a review posted without the lens has to say so, and asks only once', async () => {
  let { state, refuse } = world({ run: failed, answer: POST_WITHOUT });
  let post = 'gh api repos/cardstack/boxel/pulls/12/reviews';
  for (let command of [
    `${REVIEW} "Looks good."`,
    `${REVIEW} "The ui-lens ran."`,
    `${post} -f event=COMMENT -f body=fine`,
    `${post} --input /nowhere/review.json`,
  ]) {
    assert.match(await refuse(command), /has to say so/, command);
  }
  assert.equal(await refuse(`${REVIEW} "${NOT_RUN}"`), undefined);
  // Without an event the review stays pending, where nobody sees it.
  assert.equal(await refuse(`${post} -f body=fine`), undefined);
  assert.equal(state.asked.length, 1);
  state.key = 'k2';
  assert.match(await refuse(`${REVIEW} "${NOT_RUN}"`), /has just started/);
});

test('one call that posts two reviews of a diff asks once', async () => {
  let { state, refuse } = world({ run: failed });
  await refuse(`${REVIEW} "x"; ${REVIEW} "y"`);
  assert.equal(state.asked.length, 1);
});

test('trying again starts a run and refuses the review', async () => {
  let { state, refuse } = world({ run: failed, answer: TRY_AGAIN });
  assert.match(await refuse(`${REVIEW} "x"`), /a run has started/);
  assert.deepEqual(state.started, ['k1']);
});

test('an unrelated repository is never refused, readable or not', async () => {
  let { state, refuse } = world({ gated: false });
  for (let command of [`${REVIEW} "x"`, 'gh pr review "$PR" --approve']) {
    assert.equal(await refuse(command), undefined, command);
  }
  assert.deepEqual(state.started, []);
});

test('an unreadable review in a gated repository is refused with a form that works', async () => {
  let { refuse } = world({ run: complete });
  assert.match(
    await refuse('gh pr review "$PR" --approve'),
    /gh pr review 123 --repo/,
  );
});

test('a run is complete only when it answers everything', () => {
  let scope = { files: ['a.gts'], hits: [{ number: 1 }, { number: 2 }] };
  let result = {
    files: [{ path: 'a.gts', checked: 'read' }],
    steps: Array.from({ length: 10 }, (_, step) => ({ step, checked: 'done' })),
    domains: DOMAINS.map((domain) => ({ domain, checked: 'done' })),
    hits: [
      { number: 1, disposition: 'left: a border' },
      { number: 2, disposition: 'finding' },
    ],
  };
  assert.deepEqual(missingAnswers(result, scope), []);
  assert.deepEqual(
    missingAnswers(
      {
        ...result,
        steps: result.steps.slice(1),
        domains: result.domains.slice(0, -1),
        hits: [result.hits[0], { number: 2, disposition: ' ' }],
      },
      scope,
    ),
    [
      'no answer for steps 0',
      'no answer for domains better-ui',
      'no answer for hits 2',
    ],
  );
  assert.equal(missingAnswers(undefined, scope).length, 4);
});

test('a rule counts as read from what tools returned, not from being named', () => {
  let rule = 'Every rule in this file is long enough to look for.';
  let claude = (content) =>
    JSON.stringify({ type: 'user', message: { content } });
  let read = claude([
    { type: 'tool_result', content: [{ type: 'text', text: `1→${rule}` }] },
  ]);
  let codex = JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'command_execution',
      command: 'cat rule.md',
      aggregated_output: rule,
    },
  });
  let named = JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'command_execution',
      command: `echo '${rule}'`,
      aggregated_output: '',
    },
  });
  assert.deepEqual(unread({ rule }, toolOutput(read)), []);
  assert.deepEqual(unread({ rule }, toolOutput(codex)), []);
  assert.deepEqual(unread({ rule }, toolOutput(named)), ['rule']);
});

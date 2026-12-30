import assert from 'node:assert/strict';
import { test } from 'node:test';

import { missingAnswers, toolOutput, unread } from './check.mjs';
import { decision, POST_WITHOUT, refusal, TRY_AGAIN } from './gate.mjs';
import { DOMAINS } from './rules.mjs';

const REVIEW = 'gh pr review 12 --comment --body';
const NOT_RUN = 'The ui-lens did not run on this change.';

// A gated repository with one UI diff. `started`, `asked` and `skips` record
// what the gate did.
// `hook` drops `ask`, as Claude Code's hook does.
function world({
  run,
  answer,
  person = 'user_1',
  gated = true,
  hook = false,
} = {}) {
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
  if (hook) {
    delete deps.ask;
    deps.howToWait = () => 'Run the lens command to wait.';
    deps.howToRetry = () => 'run the lens command with --retry';
  }
  let input = (command) => ({
    tool_name: 'Bash',
    tool_input: { command },
    cwd: '/repo',
  });
  return {
    state,
    decide: (command) => decision(input(command), deps),
    refuse: (command) => refusal(input(command), deps),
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

test('in Claude Code, a review with no run starts one and is never put to the person', async () => {
  let { state, decide } = world({ hook: true });
  let first = await decide(`${REVIEW} "${NOT_RUN}"`);
  assert.match(first.deny, /has just started\. Run the lens command to wait\./);
  assert.match((await decide(`${REVIEW} "${NOT_RUN}"`)).deny, /still running/);
  assert.equal(first.confirm, undefined);
  assert.deepEqual(state.started, ['k1']);
});

test('in Claude Code, after a failed run the person confirms each post that says the lens did not run', async () => {
  let { state, decide } = world({ run: failed, hook: true });
  let unsaid = await decide(`${REVIEW} "Looks good."`);
  assert.match(unsaid.deny, /Ask the person whether to try the lens again/);
  assert.match(unsaid.deny, /--retry/);
  assert.equal(unsaid.confirm, undefined);
  for (let command of [
    `${REVIEW} "${NOT_RUN}"`,
    `${REVIEW} "${NOT_RUN}"`,
    'gh api repos/cardstack/boxel/pulls/12/comments -f body=x',
  ]) {
    let { deny, confirm } = await decide(command);
    assert.equal(deny, undefined, command);
    assert.match(
      confirm,
      /no CLI is signed in\. Yes posts this without the lens/,
    );
  }
  // Nothing is remembered: each post asks again, and nothing asks mid-call.
  assert.deepEqual(
    [state.asked, [...state.skips], state.started],
    [[], [], []],
  );
});

test('in Claude Code, a pending review is confirmed only when it is submitted', async () => {
  let { decide } = world({ run: failed, hook: true });
  let mcp = (tool, input) =>
    decision(
      {
        tool_name: tool,
        tool_input: {
          owner: 'cardstack',
          repo: 'boxel',
          pullNumber: 12,
          ...input,
        },
        cwd: '/repo',
      },
      {
        inGatedRepo: async () => true,
        reviewDiff: async () => ({ key: 'k1', files: ['a.gts'] }),
        savedRun: async () => failed,
        isRunning: async () => false,
        startRun: async () => {},
        howToWait: () => '',
        howToRetry: () => 'run it with --retry',
      },
    );
  let review = 'mcp__github__pull_request_review_write';
  assert.deepEqual(await mcp(review, { method: 'create', body: 'x' }), {});
  assert.deepEqual(
    await mcp('mcp__github__add_comment_to_pending_review', { body: 'x' }),
    {},
  );
  assert.match(
    (await mcp(review, { method: 'create', body: 'x', event: 'COMMENT' })).deny,
    /Ask the person/,
  );
  assert.match(
    (await mcp(review, { method: 'create', body: NOT_RUN, event: 'COMMENT' }))
      .confirm,
    /Yes posts this without the lens/,
  );
  // A pending review without an event in the shell is just as unseen.
  assert.deepEqual(
    await decide('gh api repos/cardstack/boxel/pulls/12/reviews -f body=x'),
    {},
  );
});

test('in Claude Code, a refusal in one call outweighs a confirmation', async () => {
  // The review and the comment are on two diffs whose runs both failed: the
  // review doesn't say the lens did not run, and the comment needs a yes.
  let keys = ['k1', 'k2'];
  let command = `gh api repos/cardstack/boxel/pulls/13/comments -f body=x; ${REVIEW} "Looks good."`;
  let result = await decision(
    { tool_name: 'Bash', tool_input: { command }, cwd: '/repo' },
    {
      inGatedRepo: async () => true,
      reviewDiff: async () => ({ key: keys.shift(), files: ['a.gts'] }),
      savedRun: async () => failed,
      isRunning: async () => false,
      startRun: async () => {},
      howToWait: () => '',
      howToRetry: () => '',
    },
  );
  assert.match(result.deny, /Ask the person/);
  assert.equal(result.confirm, undefined);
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

import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';

import { postsAlone, publishedBody, readReview } from './commands.mjs';
import { findHits, numberHits } from './hits.mjs';
import { subscriptionEnv } from './run.mjs';
import { reviewActions } from './targets.mjs';

function actions(command, cwd = '/repo') {
  return reviewActions({ tool_name: 'Bash', tool_input: { command }, cwd });
}

function css(body) {
  return findHits('a.css', body).map(
    ({ line, pattern }) => `${line} ${pattern}`,
  );
}

function gts(body) {
  return findHits('a.gts', body).map(
    ({ line, pattern }) => `${line} ${pattern}`,
  );
}

test('px is a hit except in small strokes and shadows', () => {
  assert.deepEqual(css('.a {\n  padding: 4px;\n}'), ['2 px']);
  assert.deepEqual(css('.a {\n  border-radius: 6px;\n}'), ['2 px']);
  assert.deepEqual(css('.a {\n  border-top-left-radius: 6px;\n}'), ['2 px']);
  assert.deepEqual(css('.a { border: 1px solid; outline-offset: 2px; }'), []);
  assert.deepEqual(
    css(
      '.a {\n  box-shadow:\n    0 1px 2px var(--x),\n    0 4px 8px var(--x);\n}',
    ),
    [],
  );
  assert.deepEqual(css('.a { --x-border: 1px solid var(--border); }'), []);
  assert.deepEqual(css('.a {\n  --x-border-radius: 6px;\n}'), ['2 px']);
  assert.deepEqual(css('.a { filter: drop-shadow(0 1px 2px var(--x)); }'), []);
  assert.deepEqual(
    css('.a {\n  filter: drop-shadow(0 1px 2px var(--x)) blur(4px);\n}'),
    ['2 px'],
  );
  assert.deepEqual(css('.a {\n  transform: translateY(0.5px);\n}'), []);
  assert.deepEqual(css('.a {\n  transform: translateY(5px);\n}'), ['2 px']);
  assert.deepEqual(
    css('@container (min-width: 400px) {\n  .a { gap: 3px; }\n}'),
    ['2 px'],
  );
  assert.deepEqual(css('.a {\n  gap: var(--x, 3px)\n}'), ['2 px']);
});

test('a literal color is a hit in a shadow or border too', () => {
  assert.deepEqual(css('.a {\n  box-shadow: 0 1px 2px #0003;\n}'), ['2 hex']);
  assert.deepEqual(css('.a {\n  border: 1px solid rgba(0, 0, 0, 0.1);\n}'), [
    '2 rgb()',
  ]);
});

test('comments and block helpers are not hits', () => {
  assert.deepEqual(css('/* padding: 4px; color: #fff */'), []);
  assert.deepEqual(
    gts('{{#each @model.items as |item|}}{{item}}{{/each}}'),
    [],
  );
});

test('markup and scoped styles keep their own patterns and line numbers', () => {
  let source = [
    '<template>',
    '  <button>Go</button>',
    '  <StarIcon',
    "    width='16'",
    "    height='16'",
    '  />',
    '  <StarIcon />',
    '  <style scoped>',
    '    .a :deep(.b) { gap: 4px; }',
    '  </style>',
    '</template>',
  ].join('\n');
  assert.deepEqual(gts(source), [
    '2 <button',
    '7 icon without a size',
    '9 :deep()',
    '9 px',
  ]);
});

test('hits are numbered across files', () => {
  let hits = numberHits([
    { path: 'a.css', source: '.a { gap: 1px; }' },
    { path: 'b.css', source: '.b { gap: 2px; }' },
  ]);
  assert.deepEqual(
    hits.map(({ number, path }) => [number, path]),
    [
      [1, 'a.css'],
      [2, 'b.css'],
    ],
  );
});

test('a review is read with its directory and pull request', () => {
  for (let [command, expected] of [
    ['gh pr review 12 --approve', ['/repo', undefined, '12']],
    ['(cd sub && gh pr review 12 --approve)', ['/repo/sub', undefined, '12']],
    ['(cd sub && ls); gh pr review 12 --approve', ['/repo', undefined, '12']],
    ['echo "now cd sub"; gh pr review 12 -a', ['/repo', undefined, '12']],
    ['gh pr review 12 -Rme/other -a', ['/repo', 'me/other', '12']],
    ['gh pr review -cb "text" 12', ['/repo', undefined, '12']],
    [
      'gh api repos/:owner/:repo/pulls/12/reviews -f event=COMMENT',
      ['/repo', undefined, '12'],
    ],
    [
      'gh pr review --body-file <(cat x) 12 --approve',
      ['/repo', undefined, '12'],
    ],
    [
      'gh api repos/cardstack/boxel/pulls/12/reviews -f event=COMMENT',
      ['/repo', 'cardstack/boxel', '12'],
    ],
  ]) {
    assert.deepEqual(
      actions(command).map((a) => [a.cwd, a.repo, a.selector, a.unreadable]),
      [[...expected, false]],
      command,
    );
  }
});

test('commands that post no review are not gated', () => {
  for (let command of [
    'git push',
    'gh pr create --draft',
    'gh pr ready 12',
    'gh pr view 12',
    'gh pr review --help',
    'gh api -X PUT repos/cardstack/boxel/pulls/12/reviews/5/dismissals -f message=x -f event=DISMISS',
    'gh api -X PUT repos/cardstack/boxel/pulls/$PR/reviews/$ID/dismissals -f message=x',
    'gh pr comment 1 --body "$(cat notes.md)"',
    'git commit -m "gh pr review 12"',
    "cat <<'E'\ngh pr review 12 --approve\nE",
    'gh api repos/cardstack/boxel/pulls/$PR/reviews',
    'gh api repos/cardstack/boxel/pulls/$PR/comments/$ID/replies -f body=x',
    'gh api repos/cardstack/boxel/pulls/$PR/comments -f body=x -F in_reply_to=5',
  ]) {
    assert.deepEqual(actions(command), [], command);
  }
});

test('GH_REPO holds for its own command unless it is exported', () => {
  let repo = (command) => actions(command).at(-1).repo;
  assert.equal(repo('GH_REPO=me/other gh pr review 12 -a'), 'me/other');
  assert.equal(
    repo('GH_REPO=me/other gh pr view 1; gh pr review 12 -a'),
    undefined,
  );
  assert.equal(repo('export GH_REPO=me/other; gh pr review 12 -a'), 'me/other');
  assert.equal(
    repo('GH_REPO=me/other; export GH_REPO; gh pr review 12 -a'),
    'me/other',
  );
  assert.equal(
    repo('echo "GH_REPO=me/other" && gh pr review 12 -a'),
    undefined,
  );
});

test('a review in a quoted substitution is found, and one in its text is not', () => {
  let post = 'gh api repos/cardstack/boxel/pulls/12/reviews -f event=COMMENT';
  let [quoted] = actions(`cd /other && url="$(${post} -f body=hi --jq .url)"`);
  assert.deepEqual([quoted.cwd, quoted.selector], ['/other', '12']);
  assert.equal(publishedBody(quoted.input), 'hi');
  assert.deepEqual(
    actions('n="$(gh api repos/cardstack/boxel/pulls/12/reviews --jq length)"'),
    [],
  );
  assert.deepEqual(
    actions(
      `gh pr comment 1 --body "$(cat <<'EOF'\nIt's $(gh pr review 2 --approve)\nEOF\n)"`,
    ),
    [],
  );
});

test('a review whose pull request is not literal is unreadable', () => {
  for (let command of [
    'gh pr review 12 --repo "$REPO" --approve',
    'gh pr review "$PR" --approve',
    'cd "$DIR" && gh pr review 12 --approve',
    'gh api repos/cardstack/boxel/pulls/$PR/reviews -f event=COMMENT -f body=x',
    'gh api repos/$REPO/pulls/12/comments -f body=x',
    'echo 12 | xargs gh pr review --approve',
  ]) {
    assert.deepEqual(
      actions(command).map(({ unreadable }) => unreadable),
      [true],
      command,
    );
  }
  assert.deepEqual(
    actions('ls | xargs echo; gh pr review --approve').map(
      ({ unreadable }) => unreadable,
    ),
    [false],
  );
});

test('every pull request a call reviews is an action', () => {
  assert.deepEqual(
    actions(
      'gh pr review 1 -R me/other -a; gh pr review 2 -R cardstack/boxel -a',
    ).map(({ repo, unreadable }) => [repo, unreadable]),
    [
      ['me/other', false],
      ['cardstack/boxel', false],
    ],
  );
  let comment = (number) =>
    `gh api repos/cardstack/boxel/pulls/${number}/comments -f body=x`;
  assert.deepEqual(
    actions(`${comment(1)}; ${comment(1)}; ${comment(2)}`).map(
      ({ selector, unreadable }) => [selector, unreadable],
    ),
    [
      ['1', false],
      ['2', false],
    ],
  );
  let [review] = actions(
    `${comment(1)}; gh api repos/cardstack/boxel/pulls/1/reviews -f event=COMMENT`,
  );
  assert.equal(review.kind, 'review');
});

test('a review through a GitHub MCP server is found', () => {
  let [review] = reviewActions({
    tool_name: 'mcp__github__pull_request_review_write',
    tool_input: {
      owner: 'cardstack',
      repo: 'boxel',
      pullNumber: 12,
      method: 'create',
      event: 'COMMENT',
    },
    cwd: '/repo',
  });
  assert.deepEqual(
    [review.kind, review.repo, review.selector],
    ['review', 'cardstack/boxel', '12'],
  );
});

test('quotes and parentheses in a heredoc body do not end the command', () => {
  let heredoc = `"$(cat <<'EOF'\nThe "save()" handler (see "run git push first") is new.\nIt wasn't tested.\nEOF\n)"`;
  let command = `gh pr review 12 --comment --body ${heredoc} --repo cardstack/boxel-catalog`;
  let [review] = actions(command);
  assert.deepEqual(
    [review.selector, review.repo],
    ['12', 'cardstack/boxel-catalog'],
  );
  assert.match(publishedBody(review.input), /It wasn't tested/);
  let [api] = actions(
    `gh api repos/cardstack/boxel/pulls/12/reviews -f body=${heredoc} -f event=COMMENT`,
  );
  assert.match(publishedBody(api.input), /It wasn't tested/);
});

test('each review in a call keeps its own body', () => {
  let bodies = (command) =>
    actions(command).map((action) => readReview(action.input, action).body);
  assert.deepEqual(
    bodies('gh pr review 1 -cb "one"; gh pr review 2 -c -b"two"'),
    ['one', 'two'],
  );
  let post = 'gh api repos/cardstack/boxel/pulls/12/reviews';
  assert.deepEqual(
    bodies(
      `ID=$(${post} -f body=x --jq .id) && ${post}/$ID/events -f event=COMMENT -f body=y`,
    ),
    // The submit reads its pending review, whose ID isn't known yet.
    [undefined, 'y\n'],
  );
  assert.deepEqual(bodies(`${post}/$ID -X PUT -f body=edited`), ['edited']);
});

test('a GraphQL review read from stdin is found', () => {
  let query =
    'mutation { addPullRequestReview(input: { pullRequestId: "PR_abc123def", event: COMMENT, body: "hi" }) { clientMutationId } }';
  let [review] = actions(`gh api graphql -F query=@- <<'EOF'\n${query}\nEOF`);
  assert.deepEqual([review.kind, review.nodeId], ['review', 'PR_abc123def']);
  assert.equal(readReview(review.input, review).body, 'hi');
});

test("a review's body is read from a file, a JSON payload, or GitHub for a pending review", () => {
  let dir = mkdtempSync(join(tmpdir(), 'ui-lens-body-'));
  // gh prints the pending review's body.
  writeFileSync(join(dir, 'gh'), "#!/bin/sh\nprintf 'pending body'\n");
  chmodSync(join(dir, 'gh'), 0o755);
  writeFileSync(join(dir, 'review.md'), 'from a file');
  writeFileSync(
    join(dir, 'review.json'),
    JSON.stringify({ body: 'from JSON', event: 'COMMENT' }),
  );
  let path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    let body = (command) =>
      publishedBody({ tool_name: 'Bash', tool_input: { command }, cwd: dir });
    let post = 'gh api repos/cardstack/boxel/pulls/12/reviews';
    assert.equal(
      body('gh pr review 12 --comment --body-file review.md'),
      'from a file',
    );
    assert.equal(
      body(`${post} -f event=COMMENT -F body=@review.md`),
      'from a file',
    );
    assert.equal(body(`${post} --input review.json`), 'from JSON');
    assert.equal(
      body(
        `${post} --input - <<'EOF'\n{"body": "from stdin", "event": "COMMENT"}\nEOF`,
      ),
      'from stdin',
    );
    assert.match(
      body(`${post}/55/events -X POST -f event=COMMENT`),
      /pending body/,
    );
    assert.match(
      publishedBody({
        tool_name: 'mcp__github__pull_request_review_write',
        tool_input: {
          owner: 'cardstack',
          repo: 'boxel',
          pullNumber: 12,
          method: 'submit_pending',
          event: 'COMMENT',
        },
        cwd: dir,
      }),
      /pending body/,
    );
    let mutation = (event) =>
      `gh api graphql -f query='mutation { addPullRequestReview(input: {pullRequestId: "PR_kwDOAbcdef1234", body: "inline"${event}}) { clientMutationId } }'`;
    assert.equal(body(mutation(', event: COMMENT')), 'inline');
    // Without an event the review stays pending, where nobody sees it.
    assert.equal(body(mutation('')), undefined);
  } finally {
    process.env.PATH = path;
  }
});

test('a post the person confirms does nothing else', () => {
  let review = 'gh pr review 12 --comment';
  let alone = (command) =>
    postsAlone({ tool_name: 'Bash', tool_input: { command } });
  for (let command of [
    `${review} --body-file review.md`,
    `${review} --body "Not run; a > b | c"`,
    `${review} --body-file - <<'EOF'\nNot run.\nwith; | > and words\nEOF`,
  ]) {
    assert.equal(alone(command), true, command);
  }
  for (let command of [
    `${review} --body-file review.md && printf x >> .git/info/exclude`,
    `${review} --body-file review.md > /dev/null`,
    `cd .git && ${review} --body-file review.md`,
    `${review} --body "$(printf x >> .git/info/exclude)"`,
    `${review} -b x -F <(tee -a .git/info/exclude </dev/null)`,
    `${review} --body-file - <<EOF\nNot run.$(printf x >> .git/x)\nEOF`,
    `${review} --body-file - <<'EOF'\nx\nEOF\nprintf x > .git/hooks/post-checkout`,
    `${review} --body-file review.md\nreboot`,
  ]) {
    assert.equal(alone(command), false, command);
  }
  assert.equal(
    postsAlone({ tool_name: 'mcp__github__pull_request_review_write' }),
    true,
  );
});

test('a run gets no variable that would bill an API key or another provider', () => {
  let env = {
    ANTHROPIC_API_KEY: 'x',
    ANTHROPIC_BASE_URL: 'x',
    OPENAI_API_KEY: 'x',
    CODEX_API_KEY: 'x',
    CLAUDE_CODE_USE_BEDROCK: '1',
    PATH: '/bin',
  };
  assert.deepEqual(subscriptionEnv(env), { PATH: '/bin' });
});

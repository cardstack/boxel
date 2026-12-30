// Reads shell commands and tool calls that post a pull request review. Shared
// by the Claude Code hook (.claude/hooks/ui-lens-gate.mjs) and the Amp plugin,
// so it keeps no state between calls: the plugin's process outlives a call.

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import process from 'node:process';

export const GH_REPO_FLAG = String.raw`(?:\s+(?:-R|--repo)(?:=|\s+)\S+)*`;

// A file a command reads, relative to its directory. Only a regular file: a
// FIFO would block the read until the hook times out.
export function fileText(file, cwd) {
  if (!file || file === '-') {
    return '';
  }
  let path = isAbsolute(file) || !cwd ? file : join(cwd, file);
  try {
    return statSync(path).isFile() ? readFileSync(path, 'utf8') : '';
  } catch {
    return '';
  }
}

// A pull request review posted from the shell or the GitHub MCP tools: a
// review, or an inline comment in one. A reply in a thread isn't one: it
// continues a review that already ran the lens, or answers one. Neither is a
// top-level comment, which pr-review never posts a review as; requiring the
// lens for one would cost every "rebased" note on a UI pull request.
const GH_PR_REVIEW = new RegExp(
  String.raw`\bgh${GH_REPO_FLAG}\s+pr${GH_REPO_FLAG}\s+review\b`,
);
// gh pr review flags that take a value.
const GH_VALUE_FLAGS = new Set([
  '-b',
  '--body',
  '-F',
  '--body-file',
  '-R',
  '--repo',
]);
// The arguments and flags of a `gh pr review`, with short flags split as gh
// splits them: `-cb text` is `-c -b text`, and `-btext` is `-b text`.
function reviewCall(words) {
  let args = [];
  let flags = [];
  for (let i = 0; i < words.length; i++) {
    let word = words[i];
    if (!word.startsWith('-')) {
      args.push(word);
      continue;
    }
    let long = /^(--[^=]+)(?:=([^]*))?$/.exec(word);
    if (long) {
      let value =
        long[2] ?? (GH_VALUE_FLAGS.has(long[1]) ? words[++i] : undefined);
      flags.push([long[1], value]);
      continue;
    }
    for (let at = 1; at < word.length; at++) {
      let flag = `-${word[at]}`;
      if (GH_VALUE_FLAGS.has(flag)) {
        let attached = word.slice(at + 1).replace(/^=/, '');
        flags.push([flag, attached || words[++i]]);
        break;
      }
      flags.push([flag, undefined]);
    }
  }
  return { args, flags };
}
// A review or comment endpoint, matched against gh api's arguments and not
// its field values, so a path quoted in a body doesn't count. The comment a
// reply answers can be a shell variable, as in a helper that answers several
// threads; the hook trusts the variable to hold a comment ID.
const GH_API_REVIEW =
  /\brepos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/(reviews|comments)\b(?!\/[^/]+\/dismissals\b)(?:\/((?<=comments\/)(?:\d|\$\w+|\$\{[^}/]+\})+(?=\/replies\b)|\d+|(?:\$\w+|\$\{[^}/]+\})(?![\w}]|\/replies\b))(\/(?:replies|events)\b)?)?/;
// The same endpoint when the repository or number isn't literal.
const GH_API_VARIABLE_REVIEW =
  /\brepos\/(.+?)\/pulls\/.+?\/(reviews|comments)\b(?!.*\/(?:replies|dismissals)\b)/;
// gh api flags that take a value: the long ones, and the short ones by letter.
const GH_API_VALUE_FLAGS = new Set([
  '--cache',
  '--field',
  '--header',
  '--hostname',
  '--input',
  '--jq',
  '--method',
  '--preview',
  '--raw-field',
  '--template',
]);
const GH_API_SHORT_VALUE_FLAG = /[FHqXpft]/;
const GH_API_FIELD_FLAGS = new Set(['-f', '-F', '--field', '--raw-field']);
// A `gh api` command read from its words: its arguments, the method, the
// field values and the --input file. gh api takes one argument, the endpoint;
// any other is an expansion like $GH_FLAGS that the hook can't read. A short
// flag, or a cluster like `-iX`, takes the next word as its value when the
// first letter in it that takes a value is its last, and the rest of the word
// otherwise, as in `-XPOST` or `-fbody=x`.
function apiCall(words) {
  let call = { args: [], method: undefined, fields: [], input: undefined };
  for (let i = 2; i < words.length; i++) {
    let word = words[i];
    if (!word.startsWith('-')) {
      call.args.push(word);
      continue;
    }
    let flag;
    let value;
    let long = /^(--[^=]+)(?:=([^]*))?$/.exec(word);
    if (long) {
      flag = long[1];
      value =
        long[2] ?? (GH_API_VALUE_FLAGS.has(flag) ? words[++i] : undefined);
    } else {
      let letters = word.slice(1);
      let at = letters.search(GH_API_SHORT_VALUE_FLAG);
      if (at < 0) {
        continue;
      }
      flag = `-${letters[at]}`;
      value =
        at === letters.length - 1
          ? words[++i]
          : letters.slice(at + 1).replace(/^=/, '');
    }
    if (flag === '-X' || flag === '--method') {
      call.method = value;
    } else if (GH_API_FIELD_FLAGS.has(flag)) {
      call.fields.push(value ?? '');
    } else if (flag === '--input') {
      call.input = value;
    }
  }
  return call;
}
// A field or an --input file makes gh api POST unless the method says
// otherwise. PUT and PATCH rewrite a review or comment that is already posted.
function isWrite({ method, fields, input }) {
  return method
    ? /^(?:POST|PUT|PATCH)$/i.test(method)
    : fields.length > 0 || input !== undefined;
}
// The value of a `name=value` field in a gh api call.
function fieldValue(call, name) {
  return call.fields
    .find((field) => field.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}
// Where the pipeline holding the command at `index` starts, in the unquoted
// text: just past the separator or newline before it. A pipe doesn't end it,
// so a heredoc piped into the command is in range.
function pipelineStart(code, index) {
  for (let i = index - 1; i >= 0; i--) {
    if (
      (/[;&\n]/.test(code[i]) && !ampersandJoins(code, i)) ||
      (code[i] === '|' && code[i - 1] === '|')
    ) {
      return i + 1;
    }
  }
  return 0;
}
// Whether the `&` at `i` joins rather than separates: it belongs to a
// redirect like `2>&1`, `<&0` or `&>`, or to a `|&` pipe.
function ampersandJoins(code, i) {
  return (
    code[i] === '&' && (/[<>|]/.test(code[i - 1] ?? '') || code[i + 1] === '>')
  );
}
// Where the command starting at `index` ends, in the unquoted text: the next
// separator, pipe or newline outside a command substitution, or the `)` that
// closes a subshell around it.
function commandEnd(code, index) {
  let depth = 0;
  for (let i = index; i < code.length; i++) {
    if (code[i] === '\\') {
      i++;
    } else if (/^[$<>]\(/.test(code.slice(i, i + 2))) {
      i = substitutionEnd(code, i) - 1;
    } else if (code[i] === '(') {
      depth++;
    } else if (code[i] === ')' && depth > 0) {
      depth--;
    } else if (/[;&|\n)]/.test(code[i]) && !ampersandJoins(code, i)) {
      return i;
    }
  }
  return code.length;
}
// Just past the `)` that closes the `$(`, `<(` or `>(` at `index`, skipping quotes and
// nested substitutions, or the end of the text.
export function substitutionEnd(text, index) {
  let depth = 0;
  for (let i = index + 1; i < text.length; i++) {
    let c = text[i];
    if (c === "'") {
      let end = text.indexOf("'", i + 1);
      i = end < 0 ? text.length : end;
    } else if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') {
          i++;
        }
      }
    } else if (c === '\\') {
      i++;
    } else if (c === '(') {
      depth++;
    } else if (c === ')' && --depth === 0) {
      return i + 1;
    }
  }
  return text.length;
}
const GH_GRAPHQL = /\bgh\s+api\s+graphql\b/;
const GRAPHQL_REVIEW =
  /\b(?:addPullRequestReview|addPullRequestReviewComment|addPullRequestReviewThread|submitPullRequestReview)\b/;
// The mutations that write a review's body rather than an inline comment.
const GRAPHQL_REVIEW_BODY =
  /\b(?:addPullRequestReview|submitPullRequestReview)\b/;
// The pull request, review, thread or comment a review mutation names.
// A real node ID, not a shell variable like $PR_ID.
const REVIEW_NODE_ID = /(?<![$\w])(?:PR|PRR|PRRT|PRRC)_[A-Za-z0-9_-]{6,}/;
const MCP_REVIEW_TOOLS = new Set([
  'mcp__github__pull_request_review_write',
  'mcp__github__add_comment_to_pending_review',
]);
// What ui-lens.md calls a UI change, by file type. Tests aren't one.
export const UI_FILE = /\.(gts|hbs|css)$/;
export const TEST_FILE = /(^|\/)tests?\/|[.-]test\.gts$/;

// Where the heredoc of a `$(cat <<'EOF'` at `index` ends, just past its
// delimiter. Inside double quotes, its body can hold quotes of its own.
function quotedHeredocEnd(text, index) {
  if (!text.startsWith('$(', index)) {
    return undefined;
  }
  let open = /^\$\(\s*cat\s*<<(-?)\s*(['"]?)(\w+)\2[^\n]*\n/.exec(
    text.slice(index),
  );
  if (!open) {
    return undefined;
  }
  let start = index + open[0].length;
  let close = new RegExp(`^${open[1] ? '\\t*' : ''}${open[3]}$`, 'm').exec(
    text.slice(start),
  );
  return close ? start + close.index + close[0].length : undefined;
}

// The words of a shell command up to the end of its first command, unquoted.
// Enough to read flags and arguments; not a shell parser.
function shellWords(text) {
  let words = [];
  let depth = 0;
  let word = null;
  // The next word is a redirect's target, not an argument.
  let target = false;
  let push = () => {
    if (word !== null) {
      if (!target) {
        words.push(word);
      }
      target = false;
      word = null;
    }
  };
  for (let i = 0; i < text.length; i++) {
    let c = text[i];
    if (c === "'") {
      let end = text.indexOf("'", i + 1);
      end = end < 0 ? text.length : end;
      word = (word ?? '') + text.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      let quoted = '';
      while (j < text.length && text[j] !== '"') {
        let end = quotedHeredocEnd(text, j);
        if (end) {
          quoted += text.slice(j, end);
          j = end;
          continue;
        }
        if (text[j] === '\\' && j + 1 < text.length) {
          j++;
        }
        quoted += text[j++];
      }
      word = (word ?? '') + quoted;
      i = j;
    } else if (/^[$<>]\(/.test(text.slice(i, i + 2))) {
      // A command or process substitution stays part of its word, spaces and all.
      let end = substitutionEnd(text, i);
      word = (word ?? '') + text.slice(i, end);
      i = end - 1;
    } else if (c === '\\' && i + 1 < text.length) {
      word = (word ?? '') + text[++i];
    } else if (/[<>]/.test(c) || text.startsWith('&>', i)) {
      // A redirect and its target aren't arguments, and neither is the `2`
      // of `2>&1`. The arguments go on after them.
      if (word !== null && /^\d+$/.test(word)) {
        word = null;
      }
      push();
      let op = /^(?:&>>?|<<<|<<-?|<>|[<>][>&|]?)/.exec(text.slice(i))[0];
      let fd = op.endsWith('&') && /^(?:\d+|-)/.exec(text.slice(i + op.length));
      i += op.length + (fd ? fd[0].length : 0) - 1;
      target = !fd;
    } else if (c === ')' && depth > 0) {
      depth--;
      word = (word ?? '') + c;
    } else if (/[;&|\n)]/.test(c)) {
      break;
    } else if (/\s/.test(c)) {
      push();
    } else {
      depth += c === '(' ? 1 : 0;
      word = (word ?? '') + c;
    }
  }
  push();
  return words;
}

// The command with every quoted string and heredoc body blanked out, at the
// same offsets, so a pattern that matches it matches code the shell runs.
export function unquoted(command) {
  let out = '';
  let i = 0;
  // A blank is a word character, so a quoted value stays one word: the
  // `-R "cardstack/boxel"` before `pr` still matches a repository flag.
  let blank = (text) => text.replace(/[^\n]/g, '_');
  // Heredocs opened on the current line, whose bodies start after it.
  let pending = [];
  while (i < command.length) {
    let c = command[i];
    if (c === '\n' && pending.length) {
      let at = i + 1;
      for (let { strip, word } of pending) {
        let delimiter = new RegExp(`^${strip ? '\\t*' : ''}${word}$`);
        while (at < command.length) {
          let next = command.indexOf('\n', at);
          let lineEnd = next < 0 ? command.length : next;
          let done = delimiter.test(command.slice(at, lineEnd));
          at = lineEnd + 1;
          if (done) {
            break;
          }
        }
      }
      let end = Math.min(at, command.length);
      out += '\n' + blank(command.slice(i + 1, end));
      pending = [];
      i = end;
      continue;
    }
    if (c === '\\') {
      out += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) {
      let end = command.indexOf('\n', i);
      end = end < 0 ? command.length : end;
      out += blank(command.slice(i, end));
      i = end;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < command.length && command[j] !== c) {
        let end = c === '"' && quotedHeredocEnd(command, j);
        j = end || j + (c === '"' && command[j] === '\\' ? 2 : 1);
      }
      j = Math.min(j, command.length - 1);
      // A quoted newline doesn't end the command.
      out +=
        c +
        command.slice(i + 1, j).replace(/[^]/g, '_') +
        command.slice(j, j + 1);
      i = j + 1;
      continue;
    }
    let heredoc = /^<<(-?)\s*(['"]?)(\w+)\2/.exec(command.slice(i));
    if (heredoc) {
      pending.push({ strip: Boolean(heredoc[1]), word: heredoc[3] });
      out += heredoc[0];
      i += heredoc[0].length;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// Whether the subshell around `start` closes before `end`.
function closesSubshell(code, start, end) {
  let depth = 0;
  for (let i = start; i < end; i++) {
    if (code[i] === '\\') {
      i++;
    } else if (code[i] === '(') {
      depth++;
    } else if (code[i] === ')' && --depth < 0) {
      return true;
    }
  }
  return false;
}

// The directory and GH_REPO a gh call at `index` runs with: the last `cd`
// before it and an inline GH_REPO=, which the hook's own cwd doesn't see.
export function shellContext(command, index, cwd) {
  let code = unquoted(command);
  let prefix = command.slice(0, index);
  let dir = cwd;
  for (let match of prefix.matchAll(
    /(?:^|[;&|\s(])cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g,
  )) {
    let at = match.index + match[0].indexOf('cd');
    // Quoted text, or a subshell that has closed, moves nothing.
    if (code[at] !== 'c' || closesSubshell(code, at, index)) {
      continue;
    }
    let [, double, single, bare] = match;
    let path = (double ?? single ?? bare).replace(
      /^~(?=\/|$)/,
      process.env.HOME ?? '~',
    );
    dir = isAbsolute(path) || !dir ? path : join(dir, path);
  }
  let repo;
  for (let match of prefix.matchAll(
    /\b(export\s+)?GH_REPO=(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g,
  )) {
    // Quoted text sets nothing, and without `export` it holds for one command.
    let after = code.slice(match.index + match[0].length, index);
    if (
      code[match.index] !== '_' &&
      (match[1] ||
        !/[;&|\n]/.test(after) ||
        /\bexport\s+GH_REPO\b(?!=)/.test(after))
    ) {
      repo = match[2] ?? match[3] ?? match[4];
    }
  }
  return { cwd: dir, repo };
}

// gh's `{owner}/{repo}` and `:owner/:repo` placeholders mean the current repository, which the
// call's directory already gives.
function literalRepo(repo) {
  return repo && !/[{:]/.test(repo) ? repo : undefined;
}

// The Bash command with each backslash-newline continuation joined, at the
// same offsets.
export function commandText(input) {
  return (input.tool_input?.command ?? '').replace(/\\\n/g, '  ');
}

// Every review or review comment a call posts, in no particular order.
// `unreadable` marks one whose pull request is a variable.
export function* reviewTargets(input) {
  let { tool_name, tool_input, cwd } = input;
  if (MCP_REVIEW_TOOLS.has(tool_name)) {
    let { owner, repo, pullNumber, method } = tool_input ?? {};
    // Throwing a pending review away posts nothing.
    if (!pullNumber || method === 'delete_pending') {
      return;
    }
    let review = tool_name === 'mcp__github__pull_request_review_write';
    yield {
      kind: review ? 'review' : 'comment',
      // A pending review, and a comment added to one, are seen by no one
      // until the review is submitted.
      publishes:
        review &&
        (method === 'submit_pending'
          ? 'pending'
          : method !== 'create' || Boolean(tool_input.event)),
      cwd,
      selector: String(pullNumber),
      repo: owner && repo ? `${owner}/${repo}` : undefined,
    };
    return;
  }
  if (tool_name !== 'Bash') {
    return;
  }
  let command = commandText(input);
  // Only a gh that runs counts; one quoted in a body or a fixture doesn't.
  // Its path, query and flags are still read from the command as written.
  let code = unquoted(command);
  for (let ghApi of code.matchAll(/\bgh\s+api\b/g)) {
    let end = commandEnd(code, ghApi.index);
    let apiCommand = command.slice(ghApi.index, end);
    let call = apiCall(shellWords(apiCommand));
    let api = call.args.map((arg) => GH_API_REVIEW.exec(arg)).find(Boolean);
    if (api && isWrite(call)) {
      // A new comment with an in_reply_to field is a reply too.
      let replyField =
        api[3] === 'comments' &&
        !api[4] &&
        fieldValue(call, 'in_reply_to') !== undefined;
      if (api[5] === '/replies' || replyField) {
        continue;
      }
      let context = shellContext(command, ghApi.index, cwd);
      yield {
        kind: api[3] === 'reviews' ? 'review' : 'comment',
        // A new review without an event stays pending; submitting one, editing
        // a review and posting a comment outside a review all publish.
        publishes:
          api[3] === 'reviews' && !api[4] ? 'event' : api[5] ? 'pending' : true,
        reviewId: api[4],
        cwd: context.cwd,
        selector: api[2],
        repo: literalRepo(api[1]) ?? context.repo,
        call,
        start: ghApi.index,
      };
      continue;
    }
    let variable = call.args
      .map((arg) => GH_API_VARIABLE_REVIEW.exec(arg))
      .find(Boolean);
    if (
      variable &&
      isWrite(call) &&
      fieldValue(call, 'in_reply_to') === undefined
    ) {
      let context = shellContext(command, ghApi.index, cwd);
      yield {
        kind: variable[2] === 'reviews' ? 'review' : 'comment',
        cwd: context.cwd,
        repo: /^[\w.-]+\/[\w.-]+$/.test(variable[1])
          ? variable[1]
          : context.repo,
        unreadable: true,
      };
      continue;
    }
    if (!GH_GRAPHQL.test(code.slice(ghApi.index, end))) {
      continue;
    }
    // The query can be in the command, a file, or stdin.
    let source = fieldValue(call, 'query');
    let file = source?.startsWith('@') ? source.slice(1) : call.input;
    let query =
      apiCommand +
      ((file === '-'
        ? callStdin(command, code, ghApi.index)
        : fileText(file, shellContext(command, ghApi.index, cwd).cwd)) ?? '');
    if (GRAPHQL_REVIEW.test(query)) {
      let nodeId = REVIEW_NODE_ID.exec(query)?.[0];
      let kind = GRAPHQL_REVIEW_BODY.test(query) ? 'review' : 'comment';
      let { cwd: dir, repo } = shellContext(command, ghApi.index, cwd);
      if (!nodeId) {
        yield { kind, cwd: dir, repo, unreadable: true };
      } else {
        yield {
          kind,
          // Comments and threads go into a pending review.
          publishes: /\bsubmitPullRequestReview\b/.test(query)
            ? 'pending'
            : /\baddPullRequestReview\b/.test(query) &&
              /\bevent\s*:/.test(query),
          cwd: dir,
          nodeId,
          query,
          call,
          start: ghApi.index,
        };
      }
    }
  }
  for (let review of code.matchAll(new RegExp(GH_PR_REVIEW, 'g'))) {
    let context = shellContext(command, review.index, cwd);
    // A repository flag can come before `pr` as well as after `review`.
    let head = shellWords(
      command.slice(review.index, review.index + review[0].length),
    );
    let at = head.findIndex((word) => /^(?:-R|--repo)$/.test(word));
    let repo =
      at >= 0
        ? head[at + 1]
        : head.find((word) => word.startsWith('--repo='))?.slice(7);
    let { args, flags } = reviewCall(
      shellWords(command.slice(review.index + review[0].length)),
    );
    if (flags.some(([flag]) => flag === '--help' || flag === '-h')) {
      continue;
    }
    repo =
      flags.findLast(([flag]) => /^(?:-R|--repo)$/.test(flag))?.[1] ?? repo;
    yield {
      kind: 'review',
      publishes: true,
      cwd: context.cwd,
      selector: args[0],
      repo: repo ?? context.repo,
      start: review.index,
    };
  }
}

// The first review a call posts whose pull request can be told from its text.
export function reviewTarget(input) {
  return [...reviewTargets(input)].find(({ unreadable }) => !unreadable);
}

export const NODE_PULL_REQUEST = `query($id: ID!) { node(id: $id) {
  ... on PullRequest { number repository { nameWithOwner } }
  ... on PullRequestReview { pullRequest { number repository { nameWithOwner } } }
  ... on PullRequestReviewThread { pullRequest { number repository { nameWithOwner } } }
  ... on PullRequestReviewComment { pullRequest { number repository { nameWithOwner } } }
} }`;

export function gh(args, cwd) {
  return execFileSync('gh', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 15000,
  });
}

// The body of the first heredoc opened between `start` and `end`.
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n\s*\2\s*(?:\n|$)/;
function heredocBody(command, start, end) {
  let heredoc = HEREDOC.exec(command.slice(start));
  return heredoc && heredoc.index < end - start ? heredoc[3] : undefined;
}
// The heredoc the call at `index` reads as stdin: one opened in its pipeline,
// piped in included, or else the first opened after it, as when it feeds a
// group or loop the call is in (`{ …; } <<'B'`). Never one opened before the
// call's pipeline, such as a reply's.
function callStdin(command, code, index) {
  return (
    heredocBody(command, pipelineStart(code, index), commandEnd(code, index)) ??
    heredocBody(command, index, command.length)
  );
}

// What a call that publishes a review or comment shows: the body it writes,
// and when it submits a pending review, that review's body as well. undefined
// for a call nobody sees yet: a pending review, or a comment added to one.
// The review body is where pr-review says which lenses didn't run.
export function publishedBody(input) {
  return readReview(input, reviewTarget(input)).body;
}

// The same for one of the call's targets. `unread` says the call takes its
// review from a payload that can't be read before it runs.
export function readReview(input, target) {
  if (!target?.publishes) {
    return { body: undefined, unread: false };
  }
  let { body, event, unread } = readBody(input, target);
  if (target.publishes === 'event' && !event) {
    return { body: undefined, unread };
  }
  if (target.publishes === 'pending') {
    body += '\n' + pendingBody(input, target);
  }
  return { body, unread };
}

// The body of the pending review a call submits, from GitHub. One that can't
// be read adds nothing, so the submitting call has to carry the statement.
function pendingBody(input, target) {
  let repo = target.repo ?? '{owner}/{repo}';
  try {
    if (target.nodeId) {
      return gh(
        [
          'api',
          'graphql',
          '-f',
          'query=query($id: ID!) { node(id: $id) { ... on PullRequestReview { body } } }',
          '-f',
          `id=${target.nodeId}`,
          '--jq',
          '.data.node.body // ""',
        ],
        target.cwd,
      );
    }
    if (target.reviewId) {
      // A shell variable's value isn't known before the command runs.
      if (!/^\d+$/.test(target.reviewId)) {
        return '';
      }
      return gh(
        [
          'api',
          `repos/${repo}/pulls/${target.selector}/reviews/${target.reviewId}`,
          '--jq',
          '.body // ""',
        ],
        target.cwd,
      );
    }
    return gh(
      [
        'api',
        '--paginate',
        `repos/${repo}/pulls/${target.selector}/reviews`,
        '--jq',
        '.[] | select(.state == "PENDING") | .body',
      ],
      target.cwd,
    );
  } catch {
    return '';
  }
}

// The body, and whether an event is set, as the call writes them.
function readBody(input, target) {
  let { tool_name, tool_input } = input;
  let body = '';
  let event = false;
  let unread = false;
  if (tool_name !== 'Bash') {
    body = typeof tool_input?.body === 'string' ? tool_input.body : '';
    return { body, event, unread };
  }
  let command = commandText(input);
  let code = unquoted(command);
  let stdin = callStdin(command, code, target.start);
  // A gh api target carries its parsed call; a gh pr review target doesn't.
  if (!target.call) {
    let [review] = GH_PR_REVIEW.exec(code.slice(target.start));
    let words = shellWords(command.slice(target.start + review.length));
    for (let [flag, value] of reviewCall(words).flags) {
      if (flag === '-b' || flag === '--body') {
        body += value ?? '';
      } else if (flag === '-F' || flag === '--body-file') {
        body += value === '-' ? (stdin ?? '') : fileText(value, target.cwd);
      }
    }
    return { body, event, unread };
  }
  // gh api: a `body` field, or a JSON payload with a top-level body. An
  // inline comment's `comments[][body]` isn't the review's body. Everything
  // is read from the call reviewTarget picked, not a reply before it.
  let { call } = target;
  // `-F body=@file` reads the body from a file.
  let field = fieldValue(call, 'body') ?? '';
  body = field.startsWith('@')
    ? field === '@-'
      ? (stdin ?? '')
      : fileText(field.slice(1), target.cwd)
    : field;
  event = Boolean(fieldValue(call, 'event'));
  if (call.input !== undefined) {
    let json = call.input === '-' ? stdin : fileText(call.input, target.cwd);
    try {
      let payload = JSON.parse(json ?? '');
      body += typeof payload?.body === 'string' ? payload.body : '';
      event ||= Boolean(payload?.event);
    } catch {
      // Not JSON, or not written yet: no body to read.
      unread = true;
    }
  }
  if (target.nodeId) {
    // A GraphQL review mutation: the body argument of its input.
    body +=
      /\bbody\s*:\s*\\?"((?:[^"\\]|\\.)*?)\\?"/.exec(target.query)?.[1] ?? '';
  }
  return { body, event, unread };
}

// A call the person confirms posts the review and does nothing else: Claude
// Code can skip a hook's prompt for a command that also writes protected
// paths, and the person should see the whole of what they approve.
export function postsAlone(input) {
  if (input.tool_name !== 'Bash') {
    return true;
  }
  let text = commandText(input).trim();
  // A substitution runs inside double quotes and unquoted heredocs too, where
  // it is blanked, so none is allowed anywhere. A body that needs one comes
  // from a file.
  if (/\$\(|`|[<>]\(/.test(text)) {
    return false;
  }
  // Quoted text and heredoc bodies are blanked, leaving each body a line of
  // underscores and its closing delimiter.
  let [first, ...rest] = unquoted(text).split('\n');
  let delimiters = [...first.matchAll(/<<-?\s*['"]?(\w+)['"]?/g)].map(
    ([, word]) => word,
  );
  return (
    !/[;&|]|>/.test(first.replace(/<<-?\s*['"]?\w+['"]?/g, '')) &&
    rest.every((line) => /^_*$/.test(line) || delimiters.includes(line.trim()))
  );
}

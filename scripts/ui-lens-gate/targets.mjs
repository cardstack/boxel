// Says which pull request reviews a tool call posts, for the UI lens gate.

import {
  commandText,
  reviewTargets,
  shellContext,
  substitutionEnd,
  unquoted,
} from './commands.mjs';

function hasVariable({ cwd, repo, selector }) {
  return [cwd, repo, selector].some((word) => /[$`]/.test(word ?? ''));
}

// xargs appends the pull request from its input.
function fromXargs({ kind, selector, start }, input) {
  return (
    kind === 'review' &&
    !selector &&
    /\bxargs\b[^;&|]*$/.test(unquoted(commandText(input)).slice(0, start))
  );
}

// Commands inside a double-quoted substitution, as in `url="$(gh api …)"`,
// which the parser blanks out with the rest of the quoted text.
function* quotedCommands(input) {
  let text = commandText(input);
  let code = unquoted(text);
  let opening = /\$\(/g;
  for (let match; (match = opening.exec(text)); ) {
    let { index } = match;
    // Blanked text holds no quotes, so the last one before it opened it.
    let before = code.slice(0, index);
    if (
      code[index] !== '_' ||
      text[index - 1] === '\\' ||
      before.lastIndexOf('"') <= before.lastIndexOf("'")
    ) {
      continue;
    }
    let end = substitutionEnd(text, index);
    yield {
      ...input,
      tool_input: { command: text.slice(index + 2, end - 1) },
      cwd: shellContext(text, index, input.cwd).cwd,
    };
    opening.lastIndex = end;
  }
}

// The reviews a call posts, each with the `input` its body is read from, and
// one action for the comments on a pull request it doesn't also review.
// `unreadable` marks one whose pull request can't be told from the text.
export function reviewActions(input) {
  let targets = [...reviewTargets(input)];
  let seen = new Set();
  let actions = [];
  for (let target of [
    ...targets.filter(({ kind }) => kind === 'review'),
    ...targets.filter(({ kind }) => kind !== 'review'),
  ]) {
    let { cwd, repo, selector, nodeId } = target;
    let key = JSON.stringify([cwd, repo, selector, nodeId]);
    if (target.kind === 'review' || !seen.has(key)) {
      let unreadable =
        Boolean(target.unreadable) ||
        hasVariable(target) ||
        fromXargs(target, input);
      actions.push({ ...target, input, unreadable });
    }
    seen.add(key);
  }
  if (input.tool_name === 'Bash') {
    for (let quoted of quotedCommands(input)) {
      actions.push(...reviewActions(quoted));
    }
  }
  return actions;
}

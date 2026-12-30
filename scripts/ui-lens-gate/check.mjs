// Decides whether a lens run is complete: it answered everything it was
// given, and its log shows the rules and the reviewed files reached it.

import { DOMAINS } from './rules.mjs';

const STEPS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

let text = { type: 'string' };
let integer = { type: 'integer' };
let list = (items) => ({ type: 'array', items });
let object = (properties) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

export const RESULT_SCHEMA = object({
  files: list(object({ path: text, checked: text })),
  steps: list(object({ step: integer, checked: text })),
  domains: list(object({ domain: text, checked: text })),
  hits: list(object({ number: integer, disposition: text })),
  findings: list(
    object({
      file: text,
      line: integer,
      owner: text,
      introduced: { type: 'boolean' },
      problem: text,
      fix: text,
    }),
  ),
  unverified: list(text),
});

function unanswered(expected, entries, id, answer) {
  let answered = new Set(
    (entries ?? [])
      .filter((entry) => entry[answer]?.trim())
      .map((entry) => entry[id]),
  );
  return expected.filter((item) => !answered.has(item));
}

// What the result leaves unanswered, as sentences; empty when complete.
export function missingAnswers(result, { files, hits }) {
  let missing = {
    files: unanswered(files, result?.files, 'path', 'checked'),
    steps: unanswered(STEPS, result?.steps, 'step', 'checked'),
    domains: unanswered(DOMAINS, result?.domains, 'domain', 'checked'),
    hits: unanswered(
      hits.map(({ number }) => number),
      result?.hits,
      'number',
      'disposition',
    ),
  };
  return Object.entries(missing)
    .filter(([, items]) => items.length)
    .map(([name, items]) => `no answer for ${name} ${items.join(', ')}`);
}

function* strings(value) {
  if (typeof value === 'string') {
    yield value;
  } else if (value && typeof value === 'object') {
    for (let item of Object.values(value)) {
      yield* strings(item);
    }
  }
}

// The text the run's tools returned to it. Its own commands and messages
// don't count: naming a file isn't reading it.
export function toolOutput(events) {
  let output = [];
  for (let line of events.split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      event.type === 'item.completed' &&
      event.item?.type === 'command_execution'
    ) {
      output.push(event.item.aggregated_output ?? '');
    } else if (event.type === 'user') {
      for (let block of [event.message?.content ?? []].flat()) {
        if (block?.type === 'tool_result') {
          output.push(...strings(block.content));
        }
      }
    }
  }
  return output.join('\n');
}

// The names of the texts whose lines didn't nearly all reach the run.
export function unread(texts, output) {
  return Object.entries(texts)
    .filter(([, body]) => {
      let lines = [
        ...new Set(
          body
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.length > 20),
        ),
      ];
      let seen = lines.filter((line) => output.includes(line)).length;
      return seen < lines.length * 0.95;
    })
    .map(([name]) => name);
}

import { inspect } from 'node:util';
import { logger } from '@cardstack/runtime-common';

export interface CapturedLogLine {
  channel: string;
  level: string;
  message: string;
}

// Every line logged on `channels` while `fn` runs, at info and louder whatever
// LOG_LEVELS says. Each argument is rendered the way a console would print
// it, error stacks and properties included, so a test can assert on what an
// operator would actually see.
export async function logLinesDuring(
  channels: string[],
  // Given the lines captured so far, so it can wait for one logged after the
  // work it started.
  fn: (lines: CapturedLogLine[]) => Promise<void>,
): Promise<CapturedLogLine[]> {
  let lines: CapturedLogLine[] = [];
  let restore: (() => void)[] = [];
  // `logger(channel)` re-applies the level from the log definitions each time
  // it is fetched, and an emitter that fetches its logger on its first line
  // would otherwise drop that line back to LOG_LEVELS mid-capture.
  let definitions = (globalThis as any)._logDefinitions as
    | Record<string, string>
    | undefined;
  for (let channel of channels) {
    // Read the logger's level before the definition changes, since fetching
    // it applies the definition.
    let log = logger(channel);
    let originalFactory = log.methodFactory;
    let originalLevel = log.getLevel();
    let original = definitions?.[channel];
    if (definitions && original !== 'debug' && original !== 'trace') {
      definitions[channel] = 'info';
      restore.push(() => {
        if (original !== undefined) {
          definitions[channel] = original;
        } else {
          delete definitions[channel];
        }
      });
    }
    log.methodFactory = (methodName, level, loggerName) => {
      let raw = originalFactory(methodName, level, loggerName);
      return (...args: unknown[]) => {
        lines.push({
          channel,
          level: methodName,
          message: args
            .map((arg) =>
              typeof arg === 'string' ? arg : inspect(arg, { depth: 10 }),
            )
            .join(' '),
        });
        raw(...args);
      };
    };
    log.setLevel('info');
    restore.push(() => {
      log.methodFactory = originalFactory;
      log.setLevel(originalLevel);
    });
  }
  try {
    await fn(lines);
  } finally {
    for (let undo of restore.reverse()) {
      undo();
    }
  }
  return lines;
}

// Runs `fn` with `channel`'s entry in the log definitions set to `level`. A
// logger fetched with `logger(channel)` takes its level from the definitions
// each time it is fetched (the request log fetches its logger once per
// request), so a level set on the logger alone does not hold for those.
export async function withLogDefinition<T>(
  channel: string,
  level: string,
  fn: () => Promise<T>,
): Promise<T> {
  let definitions = (globalThis as any)._logDefinitions as
    | Record<string, string>
    | undefined;
  if (!definitions) {
    return await fn();
  }
  let had = Object.prototype.hasOwnProperty.call(definitions, channel);
  let original = definitions[channel];
  definitions[channel] = level;
  try {
    return await fn();
  } finally {
    if (had) {
      definitions[channel] = original;
    } else {
      delete definitions[channel];
    }
    logger(channel);
  }
}

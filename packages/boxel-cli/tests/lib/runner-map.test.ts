import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { RUNNER_MAP } from '../../scripts/runner-map.ts';

const SKILL_DIR = resolve(
  import.meta.dirname,
  '../../plugin/skills/runner-calls',
);

// The runner's calls, read as text from the host's `METHOD_REACH` rather than
// imported, so this suite doesn't type-check the host app.
function runnerCalls(): string[] {
  let source = readFileSync(
    resolve(
      import.meta.dirname,
      '../../../host/app/lib/realm-runner/surfaces.ts',
    ),
    'utf8',
  );
  let start = source.indexOf('export const METHOD_REACH');
  let body = source.slice(start, source.indexOf('\n};', start));
  let calls = [...body.matchAll(/^\s+'?([a-zA-Z.]+)'?:\s*'/gm)].map(
    (m) => m[1]!,
  );
  expect(calls.length).toBeGreaterThan(40);
  return calls;
}

// The calls "Runner calls with no command" names, as `realm.x.y`, `room.y`,
// `console.*` or a family wildcard such as `realm.web.*`.
function namedWithNoCommand(): string[] {
  let skill = readFileSync(resolve(SKILL_DIR, 'SKILL.md'), 'utf8');
  let section = skill.slice(skill.indexOf('## Runner calls with no command'));
  return [...section.matchAll(/`((?:realm\.)?[a-zA-Z.]+\*?)`/g)].map((m) =>
    m[1]!.replace(/^realm\./, ''),
  );
}

describe('the CLI call map', () => {
  it('replaces only calls the runner has', () => {
    let calls = new Set(runnerCalls());
    for (let entry of RUNNER_MAP) {
      for (let call of entry.replaces) {
        expect(calls, `boxel ${entry.command} replaces ${call}`).toContain(
          call,
        );
      }
    }
  });

  it('maps or names every runner call', () => {
    let mapped = new Set(RUNNER_MAP.flatMap((entry) => entry.replaces));
    let named = namedWithNoCommand();
    let missing = runnerCalls().filter(
      (call) =>
        !mapped.has(call) &&
        !named.some((name) =>
          name.endsWith('.*')
            ? call.startsWith(name.slice(0, -1))
            : name === call,
        ),
    );
    expect(missing).toEqual([]);
  });

  it('is regenerated after an entry changes', () => {
    let map = readFileSync(
      resolve(SKILL_DIR, 'references/runner-map.md'),
      'utf8',
    );
    for (let entry of RUNNER_MAP) {
      expect(map).toContain(entry.differs.replace(/\|/g, '\\|'));
      for (let call of entry.replaces) {
        expect(map).toMatch(
          new RegExp(
            `\\| \`realm\\.${call.replace(/\./g, '\\.')}\`\\s*\\| \`boxel ${entry.command}\``,
          ),
        );
      }
    }
  });
});

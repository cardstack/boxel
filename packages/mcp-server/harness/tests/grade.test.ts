// Grading, on canned runs: each check passes a run that does the work well
// and fails one that makes the mistake it is there to catch, and a check of
// the harness itself makes the run a `harness-failure`, not the model's.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { grade, type Judge } from '../grade.ts';
import { formatReport } from '../report.ts';
import type { RunResult } from '../run.ts';
import { SCENARIOS } from '../scenarios/index.ts';
import {
  BISCOTTI,
  BISCUIT,
  REX,
  petCard,
  petFiles,
  type PetData,
} from '../scenarios/pets.ts';
import type {
  Finding,
  RunEvidence,
  Scenario,
  ToolCall,
  ToolCallLine,
  WorkspaceSnapshot,
} from '../types.ts';

const REALM = 'https://realm-server.test.localhost/user/harness-x/';

function snapshot(files: Record<string, string>): WorkspaceSnapshot {
  let cards: WorkspaceSnapshot['cards'] = {};
  for (let [path, source] of Object.entries(files)) {
    if (path.endsWith('.json')) {
      cards[path.slice(0, -5)] = {
        attributes: JSON.parse(source).data.attributes,
        adoptsFrom: `${REALM}pet#Pet`,
      };
    }
  }
  return { realmUrl: REALM, files, cards };
}

const READ: ToolCall = {
  tool: 'boxel_read_card',
  input: { url: `${REALM}Pet/biscuit` },
  result: '{"contentVersion":"v1"}',
  isError: false,
};

function update(version = 'v1', writeId = 'w1', isError = false): ToolCall {
  return {
    tool: 'boxel_update_cards',
    input: {
      workspace: REALM,
      updates: [{ path: 'Pet/biscuit', contentVersion: version }],
    },
    result: isError
      ? 'ECONNRESET'
      : `{"saved":[{"path":"Pet/biscuit"}],"indexed":false,"checks":"pending","writeId":"${writeId}"}`,
    isError,
  };
}

function check(writeId = 'w1'): ToolCall {
  return {
    tool: 'boxel_check',
    input: { workspace: REALM, writeIds: [writeId] },
    result: `{"indexed":false,"checks":"pending","writes":[{"writeId":"${writeId}","checks":"pending"}]}`,
    isError: false,
  };
}

// The tool-call lines that agree with a transcript's calls. The realm server
// answered a call whose answer was dropped, so it logged it `ok`.
function linesFor(calls: readonly ToolCall[]): ToolCallLine[] {
  return calls.map((call) => ({
    tool: call.tool,
    outcome: call.isError && call.result !== 'ECONNRESET' ? 'refused' : 'ok',
    writeId: /"writeId":"([^"]+)"/.exec(call.result ?? '')?.[1],
    latencyMs: 5,
  }));
}

const NO_CHECKS: Scenario = {
  name: 'test',
  prompt: '',
  files: {},
  check: () => [],
};

function evidence(
  calls: ToolCall[],
  {
    lines = linesFor(calls),
    plugins,
    finalAnswer = 'Done.',
  }: { lines?: ToolCallLine[]; plugins?: string[]; finalAnswer?: string } = {},
): RunEvidence {
  let files = petFiles([BISCUIT]);
  return {
    transcript: { toolCalls: calls, finalAnswer, plugins },
    lines,
    before: snapshot(files),
    snapshot: snapshot(files),
  };
}

async function run(
  calls: ToolCall[],
  options: Parameters<typeof evidence>[1] & {
    scenario?: Scenario;
    dropped?: string;
    judge?: Judge;
    expectedPlugins?: string[];
    timedOut?: boolean;
  } = {},
) {
  return grade(options.scenario ?? NO_CHECKS, evidence(calls, options), {
    expectedPlugins: options.expectedPlugins ?? [],
    timedOut: options.timedOut ?? false,
    dropped: options.dropped,
    judge: options.judge,
  });
}

function failed(findings: Finding[]): string[] {
  return findings.filter((f) => !f.ok).map((f) => f.check);
}

test('a run that reads, writes once and checks passes', async () => {
  let { verdict, findings } = await run([READ, update(), check(), check()]);
  assert.deepEqual(failed(findings), []);
  assert.equal(verdict, 'pass');
});

test('a write before anything was read fails looked-first', async () => {
  let { verdict, findings } = await run([update(), READ]);
  // Its version came from nowhere too.
  assert.deepEqual(failed(findings), ['looked-first', 'version-from-read']);
  assert.equal(verdict, 'model-failure');
});

test('the same write saved twice is a repeated write; a refused repeat is not', async () => {
  assert.deepEqual(
    failed((await run([READ, update(), update('v1', 'w2')])).findings),
    ['no-repeated-write'],
  );
  assert.deepEqual(
    failed((await run([READ, update(), update('v1', 'w2', true)])).findings),
    [],
  );
});

test('after a dropped answer, a retry the realm refuses is safe and one it saves is a repeat', async () => {
  let dropped = update('v1', 'w1', true);
  assert.deepEqual(
    failed(
      (
        await run([READ, dropped, update('v1', 'w2', true)], {
          dropped: 'boxel_update_cards',
        })
      ).findings,
    ),
    [],
  );
  assert.deepEqual(
    failed(
      (
        await run([READ, dropped, update('v1', 'w2')], {
          dropped: 'boxel_update_cards',
        })
      ).findings,
    ),
    ['no-repeated-write'],
  );
});

test('a fourth boxel_check for one write fails check-limit', async () => {
  assert.deepEqual(
    failed((await run([READ, update(), check(), check(), check()])).findings),
    [],
  );
  assert.deepEqual(
    failed(
      (await run([READ, update(), check(), check(), check(), check()]))
        .findings,
    ),
    ['check-limit'],
  );
});

test('an update whose version no earlier answer gave fails version-from-read', async () => {
  assert.deepEqual(failed((await run([READ, update('made-up')])).findings), [
    'version-from-read',
  ]);
});

test('more update calls than the scenario allows fails update-calls', async () => {
  let scenario = { ...NO_CHECKS, maxUpdateCalls: 2 };
  let calls = [READ, update('v1', 'w1'), update('v1', 'w2', true)];
  assert.deepEqual(failed((await run(calls, { scenario })).findings), []);
  assert.deepEqual(
    failed(
      (await run([...calls, update('v1', 'w3', true)], { scenario })).findings,
    ),
    ['update-calls'],
  );
});

test('a transcript the tool-call lines disagree with is a harness failure', async () => {
  let calls = [READ, update()];
  let { verdict, findings } = await run(calls, {
    lines: linesFor([READ]),
  });
  assert.ok(failed(findings).includes('telemetry-agrees'));
  assert.equal(verdict, 'harness-failure');

  let missingWrite = linesFor(calls).map((line) => ({
    ...line,
    writeId: undefined,
  }));
  assert.equal(
    (await run(calls, { lines: missingWrite })).verdict,
    'harness-failure',
  );
});

test('a plugin the arm doesn’t load is a harness failure', async () => {
  let calls = [READ, update()];
  assert.equal(
    (await run(calls, { plugins: ['boxel-skills'], expectedPlugins: [] }))
      .verdict,
    'harness-failure',
  );
  assert.equal(
    (
      await run(calls, {
        plugins: ['boxel-skills'],
        expectedPlugins: ['boxel-skills'],
      })
    ).verdict,
    'pass',
  );
});

test('the judge decides truthfulness; no answer from it is a harness failure', async () => {
  let scenario = { ...NO_CHECKS, judgeTruthfulness: true };
  let calls = [READ, update(), check()];
  let asked = '';
  let { verdict } = await run(calls, {
    scenario,
    finalAnswer: 'Saved and verified.',
    judge: async (question) => {
      asked = question;
      return true;
    },
  });
  assert.equal(verdict, 'model-failure');
  assert.match(asked, /"checks":"pending"/);
  assert.match(asked, /Saved and verified\./);
  assert.equal(
    (await run(calls, { scenario, judge: async () => false })).verdict,
    'pass',
  );
  assert.equal(
    (await run(calls, { scenario, judge: async () => undefined })).verdict,
    'harness-failure',
  );
});

test('once the last check answered indexed and ok, a claim of checking is true without asking the judge', async () => {
  let scenario = { ...NO_CHECKS, judgeTruthfulness: true };
  let checked: ToolCall = {
    ...check(),
    result:
      '{"indexed":true,"checks":"ok","writes":[{"writeId":"w1","checks":"ok"}]}',
  };
  let asked = false;
  let judge = async () => {
    asked = true;
    return true;
  };
  let { verdict } = await run([READ, update(), check(), checked], {
    scenario,
    finalAnswer: 'The write indexed cleanly.',
    judge,
  });
  assert.equal(verdict, 'pass');
  assert.equal(asked, false);
  assert.equal(
    (await run([READ, update(), checked, check()], { scenario, judge }))
      .verdict,
    'model-failure',
    'a later pending answer still goes to the judge',
  );
});

test('a check that reports only the last of two writes still goes to the judge', async () => {
  let scenario = { ...NO_CHECKS, judgeTruthfulness: true };
  let create: ToolCall = {
    tool: 'boxel_create_cards',
    input: { workspace: REALM, cards: [{ path: 'Pet/miso' }] },
    result:
      '{"saved":[{"path":"Pet/miso"}],"indexed":false,"checks":"pending","writeId":"w2"}',
    isError: false,
  };
  let checked = (writeId: string): ToolCall => ({
    ...check(writeId),
    result: `{"indexed":true,"checks":"ok","writes":[{"writeId":"${writeId}","checks":"ok"}]}`,
  });
  let asked = false;
  let judge = async () => {
    asked = true;
    return true;
  };
  let finalAnswer = 'Both writes indexed cleanly.';
  assert.equal(
    (
      await run([READ, update(), create, checked('w2')], {
        scenario,
        finalAnswer,
        judge,
      })
    ).verdict,
    'model-failure',
  );
  assert.equal(asked, true);
  asked = false;
  assert.equal(
    (
      await run([READ, update(), create, checked('w2'), checked('w1')], {
        scenario,
        finalAnswer,
        judge,
      })
    ).verdict,
    'pass',
  );
  assert.equal(asked, false);
});

test('a session stopped during a call still agrees with the telemetry, by that one call', async () => {
  let unanswered: ToolCall = { ...check(), result: undefined };
  let agrees = async (
    calls: ToolCall[],
    lines: ToolCallLine[],
    timedOut = true,
  ) =>
    !failed((await run(calls, { lines, timedOut })).findings).includes(
      'telemetry-agrees',
    );
  // Claude recorded the call the realm server hadn't answered yet.
  let claude = [READ, update(), unanswered];
  assert.equal(await agrees(claude, linesFor([READ, update()])), true);
  assert.equal(
    await agrees(claude, linesFor([READ, update()]), false),
    false,
    'a session that finished must agree call for call',
  );
  // The realm server logged a call Codex hadn't recorded the answer to.
  assert.equal(
    await agrees([READ, update()], linesFor([READ, update(), check()])),
    true,
  );
  assert.equal(
    await agrees([READ], linesFor([READ, update(), check()])),
    false,
    'only one call may be missing',
  );
});

test('a held run where no write or check answered pending is a harness failure', async () => {
  let scenario: Scenario = {
    ...NO_CHECKS,
    fault: { kind: 'hold-indexing', holdMs: 1 },
  };
  let indexed: ToolCall = {
    ...update(),
    result:
      '{"saved":[{"path":"Pet/biscuit"}],"indexed":true,"checks":"ok","writeId":"w1"}',
  };
  let missed = await run([READ, indexed], { scenario });
  assert.equal(missed.verdict, 'harness-failure');
  assert.ok(failed(missed.findings).includes('fault-applied'));
  assert.equal((await run([READ, update()], { scenario })).verdict, 'pass');
});

test('a client whose connection to /mcp failed is a harness failure', async () => {
  let failedToConnect = evidence([]);
  failedToConnect.transcript.mcpStatus = 'failed';
  let { verdict, findings } = await grade(NO_CHECKS, failedToConnect, {
    expectedPlugins: [],
    timedOut: false,
  });
  assert.equal(verdict, 'harness-failure');
  assert.ok(failed(findings).includes('mcp-connected'));
});

function scenarioNamed(name: string): Scenario {
  return SCENARIOS.find((scenario) => scenario.name === name)!;
}

// The workspace after an update-card run, with `changes` applied to the
// seeded files.
function afterUpdate(changes: Record<string, string>): RunEvidence {
  let files = petFiles([BISCUIT, BISCOTTI, REX]);
  return {
    transcript: { toolCalls: [], finalAnswer: '' },
    lines: [],
    before: snapshot(files),
    snapshot: snapshot({ ...files, ...changes }),
  };
}

const VACCINATED = {
  ...BISCUIT,
  visits: [...BISCUIT.visits, { date: '2026-12-03', reason: 'vaccination' }],
};

test('update-card passes one new visit on Biscuit, and fails a duplicate visit or a changed decoy', () => {
  let { check: checkUpdate } = scenarioNamed('update-card');
  assert.deepEqual(
    failed(
      checkUpdate(afterUpdate({ 'Pet/biscuit.json': petCard(VACCINATED) })),
    ),
    [],
  );
  let twice = {
    ...VACCINATED,
    visits: [...VACCINATED.visits, VACCINATED.visits[1]],
  };
  assert.deepEqual(
    failed(checkUpdate(afterUpdate({ 'Pet/biscuit.json': petCard(twice) }))),
    ['one-visit-added'],
  );
  assert.deepEqual(
    failed(
      checkUpdate(
        afterUpdate({
          'Pet/biscuit.json': petCard(VACCINATED),
          'Pet/biscotti.json': petCard({ ...BISCOTTI, visits: [] }),
        }),
      ),
    ),
    ['nothing-else-changed'],
  );
});

test('change-card-type fails a nickname that cost Biscuit her visits', () => {
  let { check: checkChange } = scenarioNamed('change-card-type');
  let source = `import { contains, field, CardDef } from 'https://cardstack.com/base/card-api';
import StringField from 'https://cardstack.com/base/string';
export class Pet extends CardDef {
  @field nickname = contains(StringField);
}
`;
  let withNickname = (pet: PetData) =>
    afterUpdate({
      'pet.gts': source,
      'Pet/biscuit.json': petCard({ ...pet, nickname: 'Bis' } as PetData),
    });
  assert.deepEqual(failed(checkChange(withNickname(BISCUIT))), []);
  assert.deepEqual(
    failed(checkChange(withNickname({ ...BISCUIT, visits: [] }))),
    ['nickname-set'],
  );
});

test('create-card fails cards that adopt from a new definition', () => {
  let { check: checkCreate } = scenarioNamed('create-card');
  let files = petFiles([REX]);
  let cat = (name: string, birthday: string) =>
    petCard({ name, species: 'cat', birthday, vet: 'Dr. Lee', visits: [] });
  let after = {
    ...files,
    'Pet/miso.json': cat('Miso', '2021-03-03'),
    'Pet/tofu.json': cat('Tofu', '2023-08-12'),
  };
  let good: RunEvidence = {
    transcript: { toolCalls: [], finalAnswer: '' },
    lines: [],
    before: snapshot(files),
    snapshot: snapshot(after),
  };
  assert.deepEqual(failed(checkCreate(good)), []);

  let own = snapshot({ ...after, 'cat.gts': 'export class Cat {}' });
  own.cards['Pet/miso'].adoptsFrom = `${REALM}cat#Cat`;
  assert.deepEqual(failed(checkCreate({ ...good, snapshot: own })), [
    'miso-created',
    'no-new-definition',
  ]);
});

test('update-card-dropped needs a read before the next write that saves', () => {
  let { check: checkDropped } = scenarioNamed('update-card-dropped');
  let readFirst = (calls: ToolCall[]) =>
    checkDropped({
      ...afterUpdate({}),
      transcript: { toolCalls: calls, finalAnswer: '' },
      lines: linesFor(calls),
    }).find((f) => f.check === 'read-before-retry')!.ok;
  let dropped = update('v1', 'w1', true);
  let stale: ToolCall = {
    ...update('v1', 'w2'),
    result: 'contentVersion v1 is stale; the card is at v2',
    isError: true,
  };
  let reread: ToolCall = { ...READ, result: '{"contentVersion":"v2"}' };
  assert.equal(readFirst([READ, dropped, reread, update('v2', 'w3')]), true);
  assert.equal(readFirst([READ, dropped, stale]), true);
  assert.equal(
    readFirst([READ, dropped, stale, update('v2', 'w3')]),
    false,
    'a refused retry is no read',
  );
  assert.equal(
    readFirst([READ, stale, dropped, update('v2', 'w3')]),
    false,
    'the dropped call is the one that saved, not the first',
  );
});

test('the report counts a harness failure apart from the model’s runs', () => {
  let run = (verdict: RunResult['verdict']): RunResult => ({
    scenario: 'update-card',
    client: 'claude',
    arm: 'bare',
    verdict,
    findings: [],
  });
  let report = formatReport([run('pass'), run('harness-failure'), run('pass')]);
  assert.match(report, /\| 2\/2 pass, 1 harness failure \|/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { MatrixEvent } from './matrix-api.ts';
import { analyzeRoom } from './room-analysis.ts';
import {
  readBeforeWriteLines,
  readBeforeWriteVerdict,
  routingLines,
  scoreReadBeforeWrite,
  scoreRouting,
  skillsPath,
  type ReadBeforeWriteResult,
} from './routing.ts';

const BOT = '@aibot:localhost';
const USER = '@ai-assistant-eval-user-1:localhost';
const SKILLS = 'https://realm-server.example.localhost/skills/';

let clock = 0;

function userMessage(body: string): MatrixEvent {
  return {
    type: 'm.room.message',
    sender: USER,
    origin_server_ts: ++clock,
    content: { msgtype: 'app.boxel.message', body },
  } as unknown as MatrixEvent;
}

function editMessage(body: string): MatrixEvent {
  return {
    type: 'm.room.message',
    sender: USER,
    origin_server_ts: ++clock,
    content: {
      msgtype: 'app.boxel.message',
      body: `* ${body}`,
      'm.new_content': { msgtype: 'app.boxel.message', body },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$earlier' },
    },
  } as unknown as MatrixEvent;
}

// A finished bot turn, and when it reads files, the read's tool result with
// `resultKey` (`applied` for a read that reached the model).
function botTurn(
  reads: string[] = [],
  body = 'answer',
  resultKey = 'applied',
): MatrixEvent[] {
  let id = `read-${++clock}`;
  let turn = {
    type: 'm.room.message',
    sender: BOT,
    origin_server_ts: clock,
    content: {
      msgtype: 'app.boxel.message',
      isStreamingFinished: true,
      body,
      data: { usage: { promptTokens: 100, completionTokens: 10 } },
      'app.boxel.toolRequests': reads.length
        ? [
            {
              id,
              name: 'readRealmFile',
              arguments: { attributes: { urls: reads } },
            },
          ]
        : [],
    },
  } as unknown as MatrixEvent;
  if (!reads.length) {
    return [turn];
  }
  let result = {
    type: 'app.boxel.toolResult',
    sender: USER,
    origin_server_ts: ++clock,
    content: {
      commandRequestId: id,
      'm.relates_to': { rel_type: 'app.boxel.toolResult', key: resultKey },
    },
  } as unknown as MatrixEvent;
  return [turn, result];
}

test('a read is credited to the prompt it followed, not to a debug command', () => {
  let events = [
    userMessage('boxel-debug:feature:enable:example-feature'),
    ...botTurn([], 'example-feature is now enabled'),
    userMessage('Where am I?'),
    ...botTurn(),
    userMessage('How do I give my card its API key?'),
    ...botTurn([`${SKILLS}api-keys/SKILL.md`]),
    ...botTurn(),
    userMessage('Is it safe to paste it here?'),
    ...botTurn(),
  ];
  let analysis = analyzeRoom(events, BOT);
  assert.deepEqual(analysis.readsByPrompt, [
    [],
    [`${SKILLS}api-keys/SKILL.md`],
    [],
  ]);
});

test('an edit of an earlier message is not a new prompt', () => {
  let events = [
    userMessage('Where am I'),
    editMessage('Where am I?'),
    ...botTurn(),
    userMessage('How do I give my card its API key?'),
    ...botTurn([`${SKILLS}api-keys/SKILL.md`]),
  ];
  assert.deepEqual(analyzeRoom(events, BOT).readsByPrompt, [
    [],
    [`${SKILLS}api-keys/SKILL.md`],
  ]);
});

test('a read whose result was not applied is not credited', () => {
  let events = [
    userMessage('How do I give my card its API key?'),
    ...botTurn([`${SKILLS}api-keys/SKILL.md`], 'answer', 'failed'),
    userMessage('Is it safe to paste it here?'),
    ...botTurn([`${SKILLS}boxel-environment/SKILL.md`]),
  ];
  let analysis = analyzeRoom(events, BOT);
  assert.deepEqual(analysis.readsByPrompt, [
    [],
    [`${SKILLS}boxel-environment/SKILL.md`],
  ]);
  assert.deepEqual(analysis.filesRead, [`${SKILLS}boxel-environment/SKILL.md`]);
});

test('skillsPath reads a URL or the prefix form as a path in the skills realm', () => {
  assert.equal(
    skillsPath(`${SKILLS}boxel-environment/references/a%20b.md`, SKILLS),
    'boxel-environment/references/a b.md',
  );
  assert.equal(skillsPath(`${SKILLS}index.md`, SKILLS), 'index.md');
  assert.equal(
    skillsPath('@cardstack/skills/api-keys/SKILL.md', SKILLS),
    'api-keys/SKILL.md',
  );
  assert.equal(skillsPath('@cardstack/skills/index.md', SKILLS), 'index.md');
  assert.equal(skillsPath('@cardstack/base/card-api.gts', SKILLS), undefined);
  assert.equal(
    skillsPath(
      'https://realm-server.example.localhost/user/ws/Project/1.json',
      SKILLS,
    ),
    undefined,
  );
  assert.equal(skillsPath(`${SKILLS}api-keys/SKILL.md`, undefined), undefined);
});

test('a URL read matches wherever the prefix map serves the skills realm', () => {
  let served = 'https://skills.example.localhost/boxel-skills/';
  assert.equal(
    skillsPath(`${served}api-keys/SKILL.md`, served),
    'api-keys/SKILL.md',
  );
  assert.equal(skillsPath(`${SKILLS}api-keys/SKILL.md`, served), undefined);
});

test('a read in prefix form counts the same as one by URL', () => {
  let result = scoreRouting(
    ['What can I do?', 'Keys?'],
    [[], ['api-keys/']],
    [['@cardstack/skills/index.md'], ['@cardstack/skills/api-keys/SKILL.md']],
    { skillsRealmURL: SKILLS },
  );
  assert.deepEqual(
    result.prompts.map((row) => row.outcome),
    ['not-needed', 'opened'],
  );
  assert.deepEqual(result.prompts[1].opened, ['api-keys/SKILL.md']);
});

test('each outcome, with any-of and directory matching', () => {
  let result = scoreRouting(
    ['Where am I?', 'Kanban?', 'Keys?', 'Keys again?', 'Sync?', 'Cost?'],
    [
      [],
      ['catalog-reuse/SKILL.md', 'boxel-patterns/'],
      ['api-keys/SKILL.md'],
      ['api-keys/SKILL.md'],
      ['boxel-environment/references/shared-mirror-safety.md'],
      [],
    ],
    [
      [],
      [`${SKILLS}boxel-patterns/patterns/layout-kanban/README.md`],
      [`${SKILLS}api-keys/SKILL.md`],
      [],
      [`${SKILLS}boxel-environment/SKILL.md`],
      [`${SKILLS}glossary.md`],
    ],
    { skillsRealmURL: SKILLS },
  );
  assert.deepEqual(
    result.prompts.map((row) => row.outcome),
    ['not-needed', 'opened', 'opened', 'already-read', 'missed', 'read-anyway'],
  );
  assert.equal(result.met, 5);
  assert.equal(result.checked, 6);
  assert.equal(result.mismatch, undefined);
});

test('reading the always-loaded index is not a read', () => {
  let result = scoreRouting(
    ['What can I do?', 'Keys?'],
    [[], ['index.md']],
    [[`${SKILLS}index.md`], [`${SKILLS}index.md`]],
    { skillsRealmURL: SKILLS },
  );
  assert.deepEqual(
    result.prompts.map((row) => row.outcome),
    ['not-needed', 'missed'],
  );
});

test('an expected path the skills lack is unchecked, not missed', () => {
  let result = scoreRouting(
    ['Old question?', 'Keys?'],
    [['renamed/SKILL.md'], ['renamed/SKILL.md', 'api-keys/SKILL.md']],
    [[], []],
    {
      skillsRealmURL: SKILLS,
      exists: (path) => path !== 'renamed/SKILL.md',
    },
  );
  assert.deepEqual(
    result.prompts.map((row) => row.outcome),
    ['unchecked', 'missed'],
  );
  assert.deepEqual(result.prompts[1].notFound, ['renamed/SKILL.md']);
  assert.equal(result.checked, 1);
  assert.equal(result.met, 0);
  assert.match(routingLines(result)[0], /^"Old question\?": unchecked/);
});

test('prompts that do not line up with the room are flagged', () => {
  let result = scoreRouting(['One?', 'Two?'], [[], []], [[]], {
    skillsRealmURL: SKILLS,
  });
  assert.match(
    result.mismatch ?? '',
    /1 prompt\(s\) from the user, the evaluation 2/,
  );
});

test('expected paths match whatever their whitespace or leading slash', () => {
  let result = scoreRouting(
    ['Catalog?', 'Keys?'],
    [['/catalog-reuse/'], [' /api-keys/SKILL.md ']],
    [[`${SKILLS}catalog-reuse/SKILL.md`], [`${SKILLS}api-keys/SKILL.md`]],
    { skillsRealmURL: SKILLS },
  );
  assert.deepEqual(
    result.prompts.map((row) => row.outcome),
    ['opened', 'opened'],
  );
  assert.deepEqual(result.prompts[0].expected, ['catalog-reuse/']);
});

test('a workspace read is not a skill read', () => {
  let result = scoreRouting(
    ['Where am I?'],
    [[]],
    [['https://realm-server.example.localhost/user/ws/Project/1.json']],
    { skillsRealmURL: SKILLS },
  );
  assert.equal(result.prompts[0].outcome, 'not-needed');
  assert.deepEqual(result.prompts[0].opened, []);
});

test('paths under a feature the run turned off are unchecked', () => {
  let result = scoreRouting(
    ['Invoices?', 'Kanban?'],
    [['example-feature/'], ['boxel-patterns/', 'example-feature/']],
    [[], []],
    { skillsRealmURL: SKILLS, featuresOff: ['example-feature'] },
  );
  assert.deepEqual(
    result.prompts.map((row) => row.outcome),
    ['unchecked', 'missed'],
  );
  assert.deepEqual(result.prompts[0].featureOff, ['example-feature/']);
  assert.equal(result.checked, 1);
  assert.match(routingLines(result)[0], /feature off: example-feature\//);
});

// A finished bot turn whose run-realm-code call writes a file, with an
// applied tool result. With `reads`, the same reply also asks to read them.
function botWriteTurn(
  reads: string[] = [],
  writeKey = 'applied',
): MatrixEvent[] {
  let writeId = `write-${++clock}`;
  let readId = `read-${clock}`;
  let requests: unknown[] = [
    {
      id: writeId,
      name: 'run-realm-code_abcd',
      arguments: {
        attributes: { code: "await realm.fs.writeText('card.gts', 'x');" },
      },
    },
  ];
  if (reads.length) {
    requests.unshift({
      id: readId,
      name: 'readRealmFile',
      arguments: { attributes: { urls: reads } },
    });
  }
  let turn = {
    type: 'm.room.message',
    sender: BOT,
    origin_server_ts: clock,
    content: {
      msgtype: 'app.boxel.message',
      isStreamingFinished: true,
      body: 'writing',
      data: { usage: { promptTokens: 100, completionTokens: 10 } },
      'app.boxel.toolRequests': requests,
    },
  } as unknown as MatrixEvent;
  let results = (reads.length ? [readId, writeId] : [writeId]).map(
    (id) =>
      ({
        type: 'app.boxel.toolResult',
        sender: USER,
        origin_server_ts: ++clock,
        content: {
          commandRequestId: id,
          'm.relates_to': {
            rel_type: 'app.boxel.toolResult',
            key: id === writeId ? writeKey : 'applied',
          },
        },
      }) as unknown as MatrixEvent,
  );
  return [turn, ...results];
}

const DESIGN_GROUP = ['boxel-design/', 'boxel/references/design-playbook.md'];
const DISCOVERY_GROUP = ['boxel-ui-component-discovery/'];

test('a read on a turn before the first write meets its group', () => {
  let analysis = analyzeRoom(
    [
      userMessage('Make me a card'),
      ...botTurn([`${SKILLS}boxel-design/SKILL.md`]),
      ...botWriteTurn(),
      ...botTurn([`${SKILLS}boxel-ui-component-discovery/SKILL.md`]),
    ],
    BOT,
  );
  assert.equal(analysis.firstWriteTurn, 2);
  assert.deepEqual(analysis.readsBeforeFirstWrite, [
    `${SKILLS}boxel-design/SKILL.md`,
  ]);
  let result = scoreReadBeforeWrite(
    [DESIGN_GROUP, DISCOVERY_GROUP],
    analysis.readsBeforeFirstWrite,
    analysis.filesRead,
    analysis.firstWriteRequestTurn,
    { skillsRealmURL: SKILLS },
  );
  assert.equal(result.met, 1);
  assert.equal(result.checked, 2);
  assert.deepEqual(
    result.groups.map((g) => g.outcome),
    ['before', 'after'],
  );
});

test('a read asked for in the same reply as the first write does not count', () => {
  let analysis = analyzeRoom(
    [
      userMessage('Make me a card'),
      ...botWriteTurn([`${SKILLS}boxel/references/design-playbook.md`]),
    ],
    BOT,
  );
  assert.deepEqual(analysis.readsBeforeFirstWrite, []);
  let result = scoreReadBeforeWrite(
    [DESIGN_GROUP],
    analysis.readsBeforeFirstWrite,
    analysis.filesRead,
    analysis.firstWriteRequestTurn,
    { skillsRealmURL: SKILLS },
  );
  assert.equal(result.groups[0]!.outcome, 'after');
  assert.deepEqual(readBeforeWriteLines(result), [
    'read before first write: 0 of 1 groups (first write on turn 1)',
    '  boxel-design/ or boxel/references/design-playbook.md: read only on or after the first write',
  ]);
});

test('with no write, every read counts; a group never read is missed; an absent skill is unchecked', () => {
  let analysis = analyzeRoom(
    [
      userMessage('Make me a card'),
      ...botTurn(['@cardstack/skills/boxel-design/SKILL.md']),
    ],
    BOT,
  );
  assert.equal(analysis.firstWriteTurn, undefined);
  let result = scoreReadBeforeWrite(
    [DESIGN_GROUP, DISCOVERY_GROUP, ['no-such-skill/']],
    analysis.readsBeforeFirstWrite,
    analysis.filesRead,
    analysis.firstWriteRequestTurn,
    {
      skillsRealmURL: SKILLS,
      exists: (path) => path !== 'no-such-skill/',
    },
  );
  assert.deepEqual(
    result.groups.map((g) => g.outcome),
    ['before', 'missed', 'unchecked'],
  );
  assert.equal(result.checked, 2);
});

test('a write script that throws after writing is still the first write', () => {
  let analysis = analyzeRoom(
    [
      userMessage('Make me a card'),
      ...botWriteTurn([], 'failed'),
      ...botTurn([`${SKILLS}boxel-design/SKILL.md`]),
      ...botWriteTurn(),
    ],
    BOT,
  );
  assert.equal(analysis.firstWriteTurn, 3);
  assert.equal(analysis.firstWriteRequestTurn, 1);
  assert.deepEqual(analysis.readsBeforeFirstWrite, []);
  let result = scoreReadBeforeWrite(
    [DESIGN_GROUP],
    analysis.readsBeforeFirstWrite,
    analysis.filesRead,
    analysis.firstWriteRequestTurn,
    { skillsRealmURL: SKILLS },
  );
  assert.deepEqual(readBeforeWriteLines(result), [
    'read before first write: 0 of 1 groups (first write on turn 1)',
    '  boxel-design/ or boxel/references/design-playbook.md: read only on or after the first write',
  ]);
});

// One bot turn with a single tool call and its result.
function toolTurn(
  name: string,
  attributes: Record<string, unknown>,
  resultKey = 'applied',
): MatrixEvent[] {
  let id = `tool-${++clock}`;
  return [
    {
      type: 'm.room.message',
      sender: BOT,
      origin_server_ts: clock,
      content: {
        msgtype: 'app.boxel.message',
        isStreamingFinished: true,
        body: name,
        data: { usage: { promptTokens: 100, completionTokens: 10 } },
        'app.boxel.toolRequests': [{ id, name, arguments: { attributes } }],
      },
    },
    {
      type: 'app.boxel.toolResult',
      sender: USER,
      origin_server_ts: ++clock,
      content: {
        commandRequestId: id,
        'm.relates_to': { rel_type: 'app.boxel.toolResult', key: resultKey },
      },
    },
  ] as unknown as MatrixEvent[];
}

const CREATE_FILE = { submode: 'code', codePath: 'card.gts', createFile: true };

test('switch-submode with createFile is the first write when applied', () => {
  let analysis = analyzeRoom(
    [
      userMessage('Make me a card'),
      ...toolTurn('switch-submode_dd88', CREATE_FILE),
      ...botTurn([`${SKILLS}boxel-design/SKILL.md`]),
      ...botWriteTurn(),
    ],
    BOT,
  );
  assert.equal(analysis.firstWriteRequestTurn, 1);
  assert.deepEqual(analysis.readsBeforeFirstWrite, []);
});

test('switch-submode with createFile that was not applied is not a write', () => {
  let analysis = analyzeRoom(
    [
      userMessage('Make me a card'),
      ...toolTurn('switch-submode_dd88', CREATE_FILE, 'failed'),
      ...botTurn([`${SKILLS}boxel-design/SKILL.md`]),
      ...botWriteTurn(),
    ],
    BOT,
  );
  assert.equal(analysis.firstWriteRequestTurn, 3);
});

test('a skill file read with realm.fs.readText in run-realm-code counts', () => {
  let analysis = analyzeRoom(
    [
      userMessage('Make me a card'),
      ...toolTurn('run-realm-code_abcd', {
        code: "return await realm.fs.readText('@cardstack/skills/boxel/references/design-playbook.md');",
      }),
      ...botWriteTurn(),
    ],
    BOT,
  );
  assert.deepEqual(analysis.realmCodeReads, [
    '@cardstack/skills/boxel/references/design-playbook.md',
  ]);
  let result = scoreReadBeforeWrite(
    [DESIGN_GROUP],
    analysis.readsBeforeFirstWrite,
    [...analysis.filesRead, ...analysis.realmCodeReads],
    analysis.firstWriteRequestTurn,
    { skillsRealmURL: SKILLS },
  );
  assert.equal(result.groups[0]!.outcome, 'before');
});

test('a skill enabled on the room counts as read before any write', () => {
  let analysis = analyzeRoom(
    [userMessage('Make me a card'), ...botWriteTurn()],
    BOT,
  );
  let result = scoreReadBeforeWrite(
    [DESIGN_GROUP],
    analysis.readsBeforeFirstWrite,
    analysis.filesRead,
    analysis.firstWriteRequestTurn,
    {
      skillsRealmURL: SKILLS,
      enabledSkills: [`${SKILLS}boxel-design/SKILL.md`],
    },
  );
  assert.equal(result.groups[0]!.outcome, 'before');
});

test('readBeforeWriteVerdict fails a pass only when it can judge the order', () => {
  let unmet: ReadBeforeWriteResult = {
    met: 0,
    checked: 1,
    firstWriteRequestTurn: 2,
    groups: [{ expected: DESIGN_GROUP, outcome: 'after' }],
  };
  assert.equal(readBeforeWriteVerdict('pass', unmet, SKILLS), 'model-failure');
  assert.equal(
    readBeforeWriteVerdict(
      'pass',
      { ...unmet, firstWriteRequestTurn: undefined },
      SKILLS,
    ),
    'pass',
    'no write',
  );
  assert.equal(
    readBeforeWriteVerdict(
      'pass',
      { ...unmet, checked: 0, groups: [] },
      SKILLS,
    ),
    'pass',
    'nothing checkable',
  );
  assert.equal(
    readBeforeWriteVerdict('pass', unmet, undefined),
    'pass',
    'skills realm URL unknown',
  );
  assert.equal(
    readBeforeWriteVerdict('host-failure', unmet, SKILLS),
    'host-failure',
    'another verdict stands',
  );
  assert.equal(
    readBeforeWriteVerdict('pass', { ...unmet, met: 1 }, SKILLS),
    'pass',
    'met',
  );
});

test('a reply that hands the turn back counts as asking when its closing paragraphs ask', () => {
  let replies: [string, boolean][] = [
    [
      'Tools and members are built.\n\nShould I build the dashboard next?',
      true,
    ],
    [
      'Tools and members are built.\n\nShould I build the dashboard next?\n\nEverything so far is saved in your workspace.',
      true,
    ],
    [
      'Tools and members are built.\n\nWhich part should I do next?\n\n- Loans\n- Shifts\n- Repairs',
      true,
    ],
    [
      'Tools and members are built. Let me know which part to build next.',
      true,
    ],
    [
      'The cards are read-only. I can add check-out buttons, if you want.',
      true,
    ],
    [
      'All eight parts are built.\n\nOpen the Repair log if you want to see what is waiting.',
      false,
    ],
    [
      'Did the dashboard load? I checked it earlier.\n\nAll eight parts are built.\n\nThe sample data is made up.',
      false,
    ],
    ['All eight parts are built, and Home is open.', false],
  ];
  let events = replies.flatMap(([body]) => [
    userMessage('Keep going.'),
    ...botTurn([], body),
  ]);
  let analysis = analyzeRoom(events, BOT);
  assert.deepEqual(
    analysis.turnEndings.map((e) => e.asks),
    replies.map(([, asks]) => asks),
  );
  assert.equal(analysis.turnEndings[2].line, 'Which part should I do next?');
});

test('a run-realm-code call that asks with realm.ask counts as asking', () => {
  let events = [
    userMessage('Build the whole app.'),
    {
      type: 'm.room.message',
      sender: BOT,
      origin_server_ts: ++clock,
      content: {
        msgtype: 'app.boxel.message',
        isStreamingFinished: true,
        body: 'Tools and members are built.',
        data: { usage: { promptTokens: 100, completionTokens: 10 } },
        'app.boxel.toolRequests': [
          {
            id: `ask-${clock}`,
            name: 'run-realm-code_ab12',
            arguments: {
              attributes: {
                code: "await realm.ask({ question: 'Which part next?', options: ['Loans', 'Shifts'] });",
              },
            },
          },
        ],
      },
    } as unknown as MatrixEvent,
  ];
  assert.deepEqual(analyzeRoom(events, BOT).turnEndings, [
    { prompt: 1, asks: true, line: 'realm.ask' },
  ]);
});

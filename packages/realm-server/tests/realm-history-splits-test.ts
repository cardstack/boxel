import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runGit } from '@cardstack/realm-historian/src/repo-format';
import { testRealmURLFor } from './helpers/index.ts';
import {
  aiAssistant,
  HOST,
  OTHER_WRITER,
  setupRecordingRealm,
  WRITER,
} from './helpers/realm-history-faults.ts';

// Two writes close together become one revision when they share an author,
// a channel and, on the AI assistant's channel, an agent, a room and a tool
// call. A change in any of them starts a revision of its own, and each
// revision names its writer's context in its trailers. The quiet period here
// is long enough that only a change of writer can split the two writes.

interface Write {
  author?: string;
  headers: Record<string, string>;
}

interface Recorded {
  author: string;
  channel?: string[];
  agent?: string[];
  room?: string[];
  correlationIds?: string[];
  writeCount?: string[];
}

const AI = (toolCall: string, room = 'room-1', agent = 'agent-1') => ({
  headers: aiAssistant({ toolCall, room, agent }),
});
const ai = (toolCall: string, room = 'room-1', agent = 'agent-1') => ({
  author: WRITER,
  channel: ['ai-assistant'],
  agent: [agent],
  room: [room],
  correlationIds: [toolCall],
  writeCount: ['1'],
});
const host = (author = WRITER) => ({
  author,
  channel: ['host'],
  writeCount: ['1'],
});

const CASES: { name: string; writes: [Write, Write]; revisions: Recorded[] }[] =
  [
    {
      name: 'two host writes by one author are one revision',
      writes: [{ headers: HOST }, { headers: HOST }],
      revisions: [{ ...host(), writeCount: ['2'] }],
    },
    {
      name: 'a write by another author starts a revision',
      writes: [{ headers: HOST }, { author: OTHER_WRITER, headers: HOST }],
      revisions: [host(), host(OTHER_WRITER)],
    },
    {
      name: "the AI assistant's write after its user's starts a revision, by the same author",
      writes: [{ headers: HOST }, AI('call-1')],
      revisions: [host(), ai('call-1')],
    },
    {
      name: 'two writes of one tool call are one revision',
      writes: [AI('call-1'), AI('call-1')],
      revisions: [{ ...ai('call-1'), writeCount: ['2'] }],
    },
    {
      name: 'a write of another tool call starts a revision',
      writes: [AI('call-1'), AI('call-2')],
      revisions: [ai('call-1'), ai('call-2')],
    },
    {
      name: 'a write from another room starts a revision, with the same agent',
      writes: [AI('call-1', 'room-1'), AI('call-1', 'room-2')],
      revisions: [ai('call-1', 'room-1'), ai('call-1', 'room-2')],
    },
    {
      name: 'a write by another agent starts a revision, in the same room',
      writes: [
        AI('call-1', 'room-1', 'agent-1'),
        AI('call-1', 'room-1', 'agent-2'),
      ],
      revisions: [
        ai('call-1', 'room-1', 'agent-1'),
        ai('call-1', 'room-1', 'agent-2'),
      ],
    },
  ];

module(basename(import.meta.filename), function (hooks) {
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n' },
  });

  for (let { name, writes, revisions } of CASES) {
    test(name, async function (assert) {
      // The realm's initial snapshot, recorded with the harness's short
      // limits, so the writes below are the realm's only open group.
      realm.start();
      await realm.write('warm.txt', 'warm\n');
      await realm.recorded();
      await realm.stop();
      let before = (await realm.revisions()).length;

      realm.start({ limits: { quietPeriodMs: 3000, maxAgeMs: 10_000 } });
      for (let [i, { author, headers }] of writes.entries()) {
        await realm.write(`file-${i}.txt`, `${i}\n`, { author, headers });
      }
      await realm.assertRecordedExactlyOnce(assert);

      let recorded = (await realm.revisions()).slice(before);
      let actual: Recorded[] = [];
      for (let { id, trailers } of recorded) {
        let author = (
          await runGit(realm.gitDir, ['log', '-1', '--format=%an', id])
        )
          .toString('utf8')
          .trim();
        let { channel, agent, room, correlationIds, writeCount } = trailers;
        actual.push(
          Object.fromEntries(
            Object.entries({
              author,
              channel,
              agent,
              room,
              correlationIds,
              writeCount,
            }).filter(([, value]) => value !== undefined),
          ) as unknown as Recorded,
        );
      }
      assert.deepEqual(actual, revisions);
    });
  }
});

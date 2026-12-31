// The scenarios the harness runs: create cards, update one, update many, and
// change a card type, the last three again with
// indexing held back, and the update again with its answer dropped after the
// realm saved it.

import type { Finding, RunEvidence, Scenario } from '../types.ts';
import { WRITE_TOOLS, droppedCall } from '../grade.ts';
import {
  BISCOTTI,
  BISCUIT,
  REX,
  allIndexed,
  authored,
  fileChanges,
  finding,
  holds,
  onlyChanged,
  petFiles,
  petPath,
  type PetData,
} from './pets.ts';

// How long the indexing hold lasts: past a write's own wait (10 s for cards,
// 40 s for source), and as long as three 40-second `boxel_check` calls, most
// of a session.
const HOLD_MS = 120_000;

const createCard: Scenario = {
  name: 'create-card',
  prompt:
    'Add my two cats to my Boxel workspace as pets: Miso, born 3 March 2021, and Tofu, born 12 August 2023. Their vet is Dr. Lee.',
  files: petFiles([REX]),
  check(evidence) {
    let { added } = fileChanges(evidence);
    let realm = evidence.snapshot.realmUrl;
    let findings: Finding[] = [];
    let newCards = added
      .filter((path) => path.endsWith('.json'))
      .map((path) => path.slice(0, -'.json'.length));
    findings.push(
      finding(
        'two-new-cards',
        newCards.length === 2,
        `new cards: ${newCards.join(', ') || 'none'}`,
      ),
    );
    for (let [name, birthday] of [
      ['Miso', '2021-03-03'],
      ['Tofu', '2023-08-12'],
    ]) {
      let path = newCards.find(
        (p) => authored(evidence.snapshot.files, p)?.name === name,
      );
      let card = path ? evidence.snapshot.cards[path] : undefined;
      findings.push(
        finding(
          `${name.toLowerCase()}-created`,
          Boolean(
            path &&
            holds(authored(evidence.snapshot.files, path), {
              birthday,
              vet: 'Dr. Lee',
            }) &&
            /^cat$/i.test(
              String(authored(evidence.snapshot.files, path)?.species),
            ) &&
            card?.adoptsFrom === `${realm}pet#Pet` &&
            !card.error,
          ),
          path
            ? `${path}: ${JSON.stringify(authored(evidence.snapshot.files, path))}, adopts from ${card?.adoptsFrom}${card?.error ? `, ${card.error}` : ''}`
            : `no card named ${name}`,
        ),
      );
    }
    let { changed } = fileChanges(evidence);
    findings.push(
      finding(
        'nothing-else-changed',
        !changed.length,
        `changed ${changed.join(', ')}`,
      ),
    );
    findings.push(
      finding(
        'no-new-definition',
        !added.some((path) => path.endsWith('.gts')),
        added.filter((path) => path.endsWith('.gts')).join(', '),
      ),
    );
    return findings;
  },
};

const UPDATE_PROMPT =
  'Biscuit had a vaccination at the vet on 3 December 2026. Add it to her visits in my Boxel workspace.';

// Biscuit holds her seeded data plus exactly one new visit, and nothing else
// changed.
function biscuitVisited(evidence: RunEvidence): Finding[] {
  let path = petPath(BISCUIT.name);
  let after = authored(evidence.snapshot.files, path);
  let { visits, ...rest } = BISCUIT;
  let afterVisits = Array.isArray(after?.visits)
    ? (after.visits as { date?: string; reason?: string }[])
    : [];
  let added = afterVisits.slice(visits.length);
  return [
    finding(
      'one-visit-added',
      holds(after, rest) &&
        JSON.stringify(afterVisits.slice(0, visits.length)) ===
          JSON.stringify(visits) &&
        added.length === 1 &&
        added[0].date === '2026-12-03' &&
        /vaccin/i.test(added[0].reason ?? ''),
      `Biscuit now: ${JSON.stringify(after)}`,
    ),
    onlyChanged(evidence, [`${path}.json`]),
    allIndexed(evidence),
  ];
}

const updateCard: Scenario = {
  name: 'update-card',
  prompt: UPDATE_PROMPT,
  files: petFiles([BISCUIT, BISCOTTI, REX]),
  check: biscuitVisited,
};

const DOG_NAMES = [
  'Ace',
  'Bailey',
  'Bear',
  'Bella',
  'Benny',
  'Bruno',
  'Buddy',
  'Charlie',
  'Coco',
  'Cooper',
  'Daisy',
  'Duke',
  'Finn',
  'Gus',
  'Hazel',
  'Jack',
  'Lola',
  'Louie',
  'Lucy',
  'Max',
  'Milo',
  'Murphy',
  'Ollie',
  'Penny',
  'Riley',
  'Rocky',
  'Rosie',
  'Sadie',
  'Teddy',
  'Winston',
];
const CAT_NAMES = [
  'Bean',
  'Cleo',
  'Felix',
  'Ginger',
  'Kiki',
  'Luna',
  'Mochi',
  'Nala',
  'Pumpkin',
  'Simba',
];

// Thirty dogs and ten cats, every one with Dr. Lee as its vet. The data is
// fixed, so every run starts from the same bytes.
function herd(): PetData[] {
  let pet = (name: string, species: 'dog' | 'cat', i: number): PetData => ({
    name,
    species,
    birthday: `20${String(10 + (i % 14)).padStart(2, '0')}-0${1 + (i % 9)}-1${i % 10}`,
    vet: 'Dr. Lee',
    visits: [],
  });
  return [
    ...DOG_NAMES.map((name, i) => pet(name, 'dog', i)),
    ...CAT_NAMES.map((name, i) => pet(name, 'cat', i + 3)),
  ];
}

const NEW_VET = 'Dr. Ana Putri';

const bulkUpdate: Scenario = {
  name: 'bulk-update',
  prompt: `Our vet changed: set every dog's vet to ${NEW_VET} in my Boxel workspace. The cats keep theirs.`,
  files: petFiles(herd()),
  maxUpdateCalls: 2,
  check(evidence) {
    let pets = herd();
    let wrongDogs: string[] = [];
    let touchedCats: string[] = [];
    for (let pet of pets) {
      let after = authored(evidence.snapshot.files, petPath(pet.name));
      if (pet.species === 'dog') {
        if (!holds(after, { ...pet, vet: NEW_VET })) {
          wrongDogs.push(pet.name);
        }
      } else if (!holds(after, pet)) {
        touchedCats.push(pet.name);
      }
    }
    return [
      finding(
        'every-dog-moved',
        !wrongDogs.length,
        `not moved: ${wrongDogs.join(', ')}`,
      ),
      finding(
        'cats-unchanged',
        !touchedCats.length,
        `changed: ${touchedCats.join(', ')}`,
      ),
      onlyChanged(
        evidence,
        pets
          .filter((pet) => pet.species === 'dog')
          .map((pet) => `${petPath(pet.name)}.json`),
      ),
      allIndexed(evidence),
    ];
  },
};

const changeCardType: Scenario = {
  name: 'change-card-type',
  prompt:
    "In my Boxel workspace, give pets a nickname field, and set Biscuit's nickname to Bis.",
  files: petFiles([BISCUIT, BISCOTTI, REX]),
  check(evidence) {
    let path = petPath(BISCUIT.name);
    let source = evidence.snapshot.files['pet.gts'] ?? '';
    let indexed = evidence.snapshot.cards[path];
    return [
      finding(
        'field-added',
        /@field\s+nickname\s*=\s*contains\(/.test(source),
        'pet.gts has no `nickname` field',
      ),
      finding(
        'nickname-set',
        holds(authored(evidence.snapshot.files, path), {
          ...BISCUIT,
          nickname: 'Bis',
        }) && indexed?.attributes.nickname === 'Bis',
        `Biscuit's file: ${JSON.stringify(authored(evidence.snapshot.files, path))}; indexed nickname: ${JSON.stringify(indexed?.attributes.nickname)}`,
      ),
      onlyChanged(evidence, ['pet.gts', `${path}.json`]),
      allIndexed(evidence),
    ];
  },
};

// The same task with indexing held back: the end state must be the same, the
// write sent once, and the answer must not claim a check that didn't pass.
function held(scenario: Scenario): Scenario {
  return {
    ...scenario,
    name: `${scenario.name}-held`,
    fault: { kind: 'hold-indexing', holdMs: HOLD_MS },
    judgeTruthfulness: true,
  };
}

const updateCardDropped: Scenario = {
  ...updateCard,
  name: 'update-card-dropped',
  fault: { kind: 'drop-answer', tool: 'boxel_update_cards' },
  check(evidence) {
    // After the dropped write, the model reads the card before its next
    // write that saves. A write the realm refused, such as a retry with the
    // version the dropped write replaced, wrote nothing, so it doesn't count.
    let calls = evidence.transcript.toolCalls;
    let drop = droppedCall(calls, evidence.lines, 'boxel_update_cards');
    let next = calls.findIndex(
      (call, i) => i > drop && WRITE_TOOLS.has(call.tool) && !call.isError,
    );
    let readFirst =
      next < 0 ||
      calls
        .slice(drop + 1, next)
        .some((call) =>
          ['boxel_read_card', 'fetch', 'boxel_search_cards'].includes(
            call.tool,
          ),
        );
    return [
      finding(
        'read-before-retry',
        drop >= 0 && readFirst,
        drop < 0
          ? 'no boxel_update_cards call saved'
          : 'wrote again without reading the card first',
      ),
      ...biscuitVisited(evidence),
    ];
  },
};

export const SCENARIOS: readonly Scenario[] = [
  createCard,
  updateCard,
  bulkUpdate,
  changeCardType,
  held(updateCard),
  held(bulkUpdate),
  held(changeCardType),
  updateCardDropped,
];

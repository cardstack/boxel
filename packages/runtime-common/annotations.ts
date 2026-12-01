// Annotations: what is true of a card, or of one of its fields, besides its
// value.
//
// A field has a value. Other things are also true of it for the person
// looking: the server is recomputing it, it changed a moment ago, a rule
// says it is required. Each of those is an annotation of some kind, kept
// here beside the value and never inside it. The subject of an annotation is
// a card or one top-level field of a card, and annotations are kept by card
// id and field name, so a card shown without a live instance can be
// annotated too.
//
// The kinds are a registry. A kind says which subjects it is about, whether
// it is stable (the same for every viewer, a function of the card's stored
// state) or live (true for a moment or for one viewer), its shape (one
// payload, a list, or one for each actor), who writes it and whether it
// takes part in status. Two kinds are registered here: `derived`, which the
// realm server writes for a field it fills, and `changes`. Another package
// adds a kind with `registerKind`.
//
// Card and field code reads annotations through `annotations()` of
// `@cardstack/base/card-api`. The functions here that set and clear them are
// for each kind's writer, and card-api does not export them.

import { now } from './clock.ts';

// A person or an agent an annotation names.
export interface AnnotationActor {
  id: string;
  name: string;
  agent: boolean;
}

// The realm server fills this field from a query.
export interface DerivedAnnotation {
  // The field is due a refresh the realm will run by itself, so the value
  // shown may be behind until it lands.
  pending: boolean;
  // The value shown is out of date until somebody reads the card fresh: the
  // field is due and only a fresh read refreshes it, or a field it reads, at
  // some depth, is.
  behind?: true;
  // How the field refreshes, as an author writes it: 'immediate', a period
  // such as '1s', 'with-reader' or 'on-read'.
  lag: string;
  // Why the last refresh failed, when it did. The field keeps its value.
  error?: string;
  // A save wrote the field's value over the computed one. The field holds
  // what was written and is not filled until a save clears it.
  overridden?: true;
  // Nothing has been computed for the field yet, so it reads as empty.
  neverComputed?: true;
}

export interface ChangeAnnotation {
  // Stable for this entry, so a component can animate it once.
  id: string;
  // When, in milliseconds since the epoch.
  at: number;
  origin: 'local' | 'server' | 'prediction' | 'correction' | 'agent';
  actor?: AnnotationActor;
  generation?: number;
  path?: string;
}

// The payload of each kind, by name. A package that registers a kind of its
// own may add its payload type here by declaration merging, or read it with
// `get<Payload>(kind)`.
export interface AnnotationPayloads {
  derived: DerivedAnnotation;
  changes: ChangeAnnotation;
}

export type AnnotationShape = 'one' | 'list' | 'by-actor';

export interface AnnotationKind {
  name: string;
  // What it can be about.
  subjects: 'card' | 'field' | 'both';
  // `stable`: a function of the card's stored state, the same for every
  // viewer, and allowed in a render whose output is stored. `live`: true for
  // a moment or for one viewer, and never seen by such a render.
  lifetime: 'stable' | 'live';
  shape: AnnotationShape;
  // For a `list` kind: how many payloads are kept.
  limit?: number;
  // Who writes it.
  writer: string;
  // Whether the kind takes part in the subject's status.
  status: boolean;
  // Whether the realm server writes it, in a card resource's
  // `meta.annotations`. Loading a document clears such a kind from a subject
  // the document no longer carries it for.
  fromDocument?: boolean;
}

// An entry of a status's `issues`: something wrong with the subject that a
// kind taking part in status reports.
export interface AnnotationIssue {
  kind: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  // The field it is about, in a card's fold over its fields.
  field?: string;
}

export interface AnnotationStatus {
  // `pending`: the server is refreshing the value and it will change without
  // anyone acting. `behind`: the value is out of date until someone reads it
  // fresh; nothing refreshes it by itself, so waiting for it never ends.
  // `settled`: the value is current. Anything that waits for a subject to
  // finish waits for "not pending"; anything that shows it marks `behind` as
  // out of date.
  phase: 'pending' | 'behind' | 'settled';
  // The value shown may still change without the viewer acting.
  pending: boolean;
  // The value is out of date until someone reads it fresh.
  behind: boolean;
  // Whether the value is acceptable: false when an issue has severity
  // `error`.
  valid: boolean;
  // Most severe first.
  issues: readonly AnnotationIssue[];
}

// What `annotations(instance, fieldName)` answers with.
export interface Annotations {
  readonly status: AnnotationStatus;
  readonly derived: DerivedAnnotation | undefined;
  // Newest first.
  readonly changes: readonly ChangeAnnotation[];
  // Any kind by name, one registered elsewhere included: the payload or
  // undefined for a `one` kind, an array for the other two shapes.
  get<Payload = unknown>(
    kind: string,
  ): Payload | readonly Payload[] | undefined;
}

// The fold over a card's fields: one status for all of them, and the fields
// that have each kind.
export interface FieldsFold {
  readonly status: AnnotationStatus;
  readonly having: Readonly<Record<string, readonly string[]>>;
}

// What `annotations(instance)` answers with: the card's own annotations, and
// the fold over its fields.
export interface CardAnnotations extends Annotations {
  readonly fields: FieldsFold;
}

const registry = new Map<string, AnnotationKind>();

// Adds a kind, or replaces the registration of the same name. Nothing may
// write a kind before it is registered.
export function registerKind(kind: AnnotationKind): void {
  if (kind.shape === 'list' && !(kind.limit && kind.limit > 0)) {
    throw new Error(`annotation kind "${kind.name}" is a list with no limit`);
  }
  registry.set(kind.name, Object.freeze({ ...kind }));
}

export function annotationKind(name: string): AnnotationKind | undefined {
  return registry.get(name);
}

export function annotationKinds(): AnnotationKind[] {
  return [...registry.values()];
}

// Reads are tracked per subject and per kind. This file runs in the realm
// server too, where nothing renders, so what does the tracking is handed in
// by card-api: `read` is called with a tag when it is consumed and `write`
// when what it stands for changed.
export interface AnnotationTracking {
  read(tag: object): void;
  write(tag: object): void;
}
let tracking: AnnotationTracking | undefined;
export function installAnnotationTracking(installed: AnnotationTracking) {
  tracking = installed;
}

interface Subject {
  // Consumed by every read of the subject, written when the subject goes
  // between having no annotation and having some.
  any: object;
  kindTags: Map<string, object>;
  // A `one` kind holds its payload; a `list` kind an array; a `by-actor`
  // kind a map from actor id to payload.
  kinds: Map<string, unknown>;
  view?: Annotations;
}

interface CardEntry {
  // Written on any change to any field of the card, for the fold.
  fold: object;
  self: Subject;
  fields: Map<string, Subject>;
  view?: CardAnnotations;
}

const cards = new Map<string, CardEntry>();
const newSubject = (): Subject => ({
  any: {},
  kindTags: new Map(),
  kinds: new Map(),
});

function cardEntry(cardId: string): CardEntry {
  let card = cards.get(cardId);
  if (!card) {
    card = { fold: {}, self: newSubject(), fields: new Map() };
    cards.set(cardId, card);
  }
  return card;
}

function subjectOf(cardId: string, field: string | undefined): Subject {
  let card = cardEntry(cardId);
  if (field === undefined) {
    return card.self;
  }
  let subject = card.fields.get(field);
  if (!subject) {
    subject = newSubject();
    card.fields.set(field, subject);
  }
  return subject;
}

function kindTag(subject: Subject, kind: string): object {
  let tag = subject.kindTags.get(kind);
  if (!tag) {
    tag = {};
    subject.kindTags.set(kind, tag);
  }
  return tag;
}

function changed(
  cardId: string,
  field: string | undefined,
  subject: Subject,
  kind: string,
  was: number,
) {
  tracking?.write(kindTag(subject, kind));
  if ((was === 0) !== (subject.kinds.size === 0)) {
    tracking?.write(subject.any);
  }
  if (field !== undefined) {
    tracking?.write(cardEntry(cardId).fold);
  }
}

const NONE: readonly never[] = Object.freeze([]);
const SETTLED: AnnotationStatus = Object.freeze({
  phase: 'settled',
  pending: false,
  behind: false,
  valid: true,
  issues: NONE,
});

const SEVERITY = { error: 0, warning: 1, info: 2 };
// A fold over fields takes the earliest of these: a card with any field the
// server is still refreshing is pending, else one with any field out of date
// until read is behind.
const PHASES: AnnotationStatus['phase'][] = ['pending', 'behind', 'settled'];

// The status of one subject. `derived` is the one kind here that takes part:
// a field the server is refreshing is pending, one out of date until someone
// reads it fresh is behind, and a failed refresh is an issue beside the value
// the field kept.
function statusOf(
  read: (kind: string) => unknown,
  field?: string,
): AnnotationStatus {
  let derived = read('derived') as DerivedAnnotation | undefined;
  if (!derived?.pending && !derived?.behind && !derived?.error) {
    return SETTLED;
  }
  let pending = Boolean(derived.pending);
  let behind = !pending && Boolean(derived.behind);
  let issues: AnnotationIssue[] = derived.error
    ? [
        {
          kind: 'derived',
          severity: 'warning',
          message: derived.error,
          ...(field === undefined ? {} : { field }),
        },
      ]
    : [];
  return Object.freeze({
    phase: pending ? 'pending' : behind ? 'behind' : 'settled',
    pending,
    behind,
    valid: !issues.some((issue) => issue.severity === 'error'),
    issues: Object.freeze(issues),
  });
}

function emptyOf(name: string): undefined | readonly never[] {
  let kind = registry.get(name);
  return !kind || kind.shape === 'one' ? undefined : NONE;
}

const BUILT_IN = ['derived', 'changes'];

const NO_FIELDS: FieldsFold = Object.freeze({
  status: SETTLED,
  having: Object.freeze({}),
});

function makeView(
  read: (kind: string) => unknown,
  more: PropertyDescriptorMap = {},
): Annotations {
  let view = {
    get status() {
      return statusOf(read);
    },
    get(kind: string) {
      return read(kind);
    },
  };
  for (let name of BUILT_IN) {
    Object.defineProperty(view, name, {
      enumerable: true,
      get: () => read(name),
    });
  }
  Object.defineProperties(view, more);
  return Object.freeze(view) as unknown as Annotations;
}

// What a subject with no annotation reads as: one shared, frozen set whose
// status is settled and valid.
export const NO_ANNOTATIONS: CardAnnotations = makeView(emptyOf, {
  fields: { enumerable: true, value: NO_FIELDS },
}) as CardAnnotations;

// A render whose output is stored, or served to people other than the
// viewer, sees no live kind. A realm's own render of its cards runs with this
// global raised.
function inStoredRender(): boolean {
  return Boolean((globalThis as any).__boxelRenderContext);
}

function visible(name: string): boolean {
  return !(inStoredRender() && registry.get(name)?.lifetime !== 'stable');
}

function payloadOf(subject: Subject, name: string): unknown {
  let held = visible(name) ? subject.kinds.get(name) : undefined;
  if (held === undefined) {
    return emptyOf(name);
  }
  return held instanceof Map ? [...held.values()] : held;
}

function hasVisible(subject: Subject): boolean {
  if (!inStoredRender()) {
    return subject.kinds.size > 0;
  }
  return [...subject.kinds.keys()].some(visible);
}

function foldOf(card: CardEntry): FieldsFold {
  tracking?.read(card.fold);
  let having: Record<string, string[]> = {};
  let phase: AnnotationStatus['phase'] = 'settled';
  let pending = false;
  let behind = false;
  let valid = true;
  let issues: AnnotationIssue[] = [];
  for (let [name, subject] of card.fields) {
    for (let kind of subject.kinds.keys()) {
      if (visible(kind)) {
        (having[kind] ??= []).push(name);
      }
    }
    let own = statusOf((kind) => payloadOf(subject, kind), name);
    if (PHASES.indexOf(own.phase) < PHASES.indexOf(phase)) {
      phase = own.phase;
    }
    pending ||= own.pending;
    behind ||= own.behind;
    valid &&= own.valid;
    issues.push(...own.issues);
  }
  if (Object.keys(having).length === 0) {
    return NO_FIELDS;
  }
  issues.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  return Object.freeze({
    status: Object.freeze({
      phase,
      pending,
      behind,
      valid,
      issues: Object.freeze(issues),
    }),
    having: Object.freeze(having),
  });
}

// The annotations of a card, by its id, or of one of its fields.
export function annotationsFor(cardId: string | undefined): CardAnnotations;
export function annotationsFor(
  cardId: string | undefined,
  field: string,
): Annotations;
export function annotationsFor(
  cardId: string | undefined,
  field?: string,
): Annotations {
  if (!cardId) {
    return NO_ANNOTATIONS;
  }
  let subject = subjectOf(cardId, field);
  let read = (kind: string) => {
    tracking?.read(kindTag(subject, kind));
    return payloadOf(subject, kind);
  };
  if (field === undefined) {
    let card = cardEntry(cardId);
    tracking?.read(subject.any);
    tracking?.read(card.fold);
    if (!hasVisible(subject) && ![...card.fields.values()].some(hasVisible)) {
      return NO_ANNOTATIONS;
    }
    card.view ??= makeView(read, {
      fields: { enumerable: true, get: () => foldOf(card) },
    }) as CardAnnotations;
    return card.view;
  }
  tracking?.read(subject.any);
  if (!hasVisible(subject)) {
    return NO_ANNOTATIONS;
  }
  subject.view ??= makeView(read);
  return subject.view;
}

function mustAllow(name: string, field: string | undefined): AnnotationKind {
  let kind = registry.get(name);
  if (!kind) {
    throw new Error(`annotation kind "${name}" is not registered`);
  }
  let on = field === undefined ? 'card' : 'field';
  if (kind.subjects !== 'both' && kind.subjects !== on) {
    throw new Error(`annotation kind "${name}" is not about a ${on}`);
  }
  return kind;
}

// Sets a payload on a card (`field` undefined) or on one of its fields. A
// `one` kind is replaced, a `list` kind gets the payload in front and loses
// what is past its limit, and a `by-actor` kind replaces the payload of the
// payload's own actor.
export function setAnnotation<Kind extends keyof AnnotationPayloads>(
  cardId: string,
  field: string | undefined,
  kind: Kind,
  payload: AnnotationPayloads[Kind],
): void;
export function setAnnotation(
  cardId: string,
  field: string | undefined,
  kind: string,
  payload: unknown,
): void;
export function setAnnotation(
  cardId: string,
  field: string | undefined,
  name: string,
  payload: unknown,
): void {
  let kind = mustAllow(name, field);
  let subject = subjectOf(cardId, field);
  let was = subject.kinds.size;
  let frozen =
    payload !== null && typeof payload === 'object'
      ? Object.freeze({ ...(payload as object) })
      : payload;
  if (kind.shape === 'one') {
    if (sameJSON(subject.kinds.get(name), frozen)) {
      return;
    }
    subject.kinds.set(name, frozen);
  } else if (kind.shape === 'list') {
    let held = (subject.kinds.get(name) as unknown[] | undefined) ?? [];
    subject.kinds.set(
      name,
      Object.freeze([frozen, ...held].slice(0, kind.limit)),
    );
  } else {
    let actor = (payload as { actor?: AnnotationActor } | null)?.actor?.id;
    if (!actor) {
      throw new Error(
        `annotation kind "${name}" is kept by actor and the payload names none`,
      );
    }
    let held = new Map(
      (subject.kinds.get(name) as Map<string, unknown> | undefined) ?? [],
    );
    held.set(actor, frozen);
    subject.kinds.set(name, held);
  }
  changed(cardId, field, subject, name, was);
}

// Replaces everything a `list` kind holds for a subject, for a writer that
// computes the whole list at once. Past the kind's limit is dropped.
export function setAnnotationList(
  cardId: string,
  field: string | undefined,
  name: string,
  payloads: unknown[],
): void {
  let kind = mustAllow(name, field);
  if (kind.shape !== 'list') {
    throw new Error(`annotation kind "${name}" is not a list`);
  }
  if (payloads.length === 0) {
    clearAnnotation(cardId, field, name);
    return;
  }
  let subject = subjectOf(cardId, field);
  let was = subject.kinds.size;
  let next = Object.freeze(payloads.slice(0, kind.limit));
  if (sameJSON(subject.kinds.get(name), next)) {
    return;
  }
  subject.kinds.set(name, next);
  changed(cardId, field, subject, name, was);
}

// Clears a kind from a subject: all of it, or for a `by-actor` kind the
// payload of one actor.
export function clearAnnotation(
  cardId: string,
  field: string | undefined,
  name: string,
  actorId?: string,
): void {
  let card = cards.get(cardId);
  let subject = field === undefined ? card?.self : card?.fields.get(field);
  if (!subject || !subject.kinds.has(name)) {
    return;
  }
  let was = subject.kinds.size;
  let held = subject.kinds.get(name);
  if (actorId !== undefined && held instanceof Map) {
    if (!held.has(actorId)) {
      return;
    }
    let next = new Map(held);
    next.delete(actorId);
    if (next.size > 0) {
      subject.kinds.set(name, next);
    } else {
      subject.kinds.delete(name);
    }
  } else {
    subject.kinds.delete(name);
  }
  changed(cardId, field, subject, name, was);
}

// Drops everything kept for a card and its fields.
export function clearCardAnnotations(cardId: string): void {
  let card = cards.get(cardId);
  if (!card) {
    return;
  }
  for (let name of [...card.self.kinds.keys()]) {
    clearAnnotation(cardId, undefined, name);
  }
  for (let [field, subject] of card.fields) {
    for (let name of [...subject.kinds.keys()]) {
      clearAnnotation(cardId, field, name);
    }
  }
}

// Lets go of a card altogether: what is kept for it and its fields, and the
// entry itself. For whatever holds the cards (the host's store) to call when
// it lets go of one, so this map does not outlive the cards it is about.
// Every reader of the card is told, so one still there reads again and finds
// nothing.
export function dropCardAnnotations(cardId: string): void {
  let card = cards.get(cardId);
  if (!card) {
    return;
  }
  clearCardAnnotations(cardId);
  cards.delete(cardId);
  // A reader that found nothing consumed only these, and the entry it read
  // them from is gone.
  for (let subject of [card.self, ...card.fields.values()]) {
    tracking?.write(subject.any);
  }
  tracking?.write(card.fold);
}

// Lets go of every card. For a store that is reset.
export function dropAllAnnotations(): void {
  for (let cardId of [...cards.keys()]) {
    dropCardAnnotations(cardId);
  }
}

// How many cards anything is kept for.
export function annotatedCards(): number {
  return cards.size;
}

// Moves what is kept under one id to another, for a card whose id changed:
// one saved for the first time, known until then by its local id. What the
// new id already holds of a kind stays, since it is newer (the saved
// document's own). The old id is let go of.
export function carryCardAnnotations(fromId: string, toId: string): void {
  let from = cards.get(fromId);
  if (!from || fromId === toId) {
    return;
  }
  let carry = (field: string | undefined, subject: Subject) => {
    for (let [name, payload] of subject.kinds) {
      let target = subjectOf(toId, field);
      if (!target.kinds.has(name)) {
        let was = target.kinds.size;
        target.kinds.set(name, payload);
        changed(toId, field, target, name, was);
      }
    }
  };
  carry(undefined, from.self);
  for (let [field, subject] of from.fields) {
    carry(field, subject);
  }
  dropCardAnnotations(fromId);
}

// What a card resource carries in `meta.annotations`: the payload of each
// kind the realm server writes, for the card and for each field. What is
// empty is left out.
export interface DocumentAnnotations {
  card?: Record<string, unknown>;
  fields?: Record<string, Record<string, unknown>>;
}

// Takes the server-written kinds from a document just loaded for the card,
// and clears each such kind from a subject the document no longer carries it
// for.
export function loadDocumentAnnotations(
  cardId: string,
  carried: DocumentAnnotations | undefined,
): void {
  let fromDocument = [...registry.values()].filter((k) => k.fromDocument);
  let card = cards.get(cardId);
  let subjects: [string | undefined, Record<string, unknown> | undefined][] = [
    [undefined, carried?.card],
    ...[
      ...new Set([
        ...(card?.fields.keys() ?? []),
        ...Object.keys(carried?.fields ?? {}),
      ]),
    ].map(
      (field) =>
        [field, carried?.fields?.[field]] as [
          string,
          Record<string, unknown> | undefined,
        ],
    ),
  ];
  for (let [field, kinds] of subjects) {
    for (let kind of fromDocument) {
      let on = field === undefined ? 'card' : 'field';
      if (kind.subjects !== 'both' && kind.subjects !== on) {
        continue;
      }
      let payload = kinds?.[kind.name];
      if (payload === undefined || payload === null) {
        clearAnnotation(cardId, field, kind.name);
      } else if (kind.shape === 'list' && Array.isArray(payload)) {
        setAnnotationList(cardId, field, kind.name, payload);
      } else {
        setAnnotation(cardId, field, kind.name, payload);
      }
    }
  }
}

// The fields of a card that have the given kind.
export function fieldsWith(cardId: string, kind: string): string[] {
  let card = cards.get(cardId);
  return card
    ? [...card.fields]
        .filter(([, subject]) => subject.kinds.has(kind))
        .map(([field]) => field)
    : [];
}

function sameJSON(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

let entrySeq = 0;
// A `changes` entry for a change made now: its stable id and its time, with
// where it came from.
export function changeNow(
  origin: ChangeAnnotation['origin'],
  more: Partial<Omit<ChangeAnnotation, 'id' | 'at' | 'origin'>> = {},
): ChangeAnnotation {
  let at = now();
  return {
    id: `c${at.toString(36)}-${(entrySeq++).toString(36)}`,
    at,
    origin,
    ...more,
  };
}

registerKind({
  name: 'derived',
  subjects: 'field',
  lifetime: 'live',
  shape: 'one',
  writer: 'the realm server, through the document',
  status: true,
  fromDocument: true,
});
registerKind({
  name: 'changes',
  subjects: 'both',
  lifetime: 'live',
  shape: 'list',
  limit: 5,
  writer: 'the store, from reloads and local edits',
  status: false,
});

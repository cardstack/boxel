import type { CodeRef } from '../code-ref.ts';
import type {
  ClassIR,
  ModuleIR,
  Span,
  Unread,
  UnreadReason,
} from '../module-ir/types.ts';
import { isSerializerName } from '../serializers/names.ts';
import {
  inBaseRealm,
  moduleOf,
  type ClassNode,
  type Lineage,
  type ModuleAddress,
} from './class-graph.ts';
import type { RejectReason } from './types.ts';

// Base realm modules are platform code, which the supported syntax doesn't
// govern (ADR 066 §1.1). These markers in one leave nothing out of a
// definition: an option that isn't a literal is a description, and only file
// types share their captures through a constant, which no card adopts. Any other
// marker there hides part of the definition, so it rejects as it does anywhere
// else.
const HARMLESS_IN_BASE = new Set<UnreadReason>([
  'non-literal-option',
  'non-literal-captures',
  'platform-name-not-static',
]);

// The reasons a definition is rejected, each form once however many ways the
// definition reaches it.
export class ReasonList {
  list: RejectReason[] = [];
  #seen = new Set<string>();

  // `ir` is the module the span is in.
  add(
    ir: ModuleAddress,
    { code, field, at, span }: Omit<RejectReason, 'module'>,
  ) {
    let module = moduleOf(ir);
    let key = [module, code, span.start, span.end].join(' ');
    if (this.#seen.has(key)) {
      return;
    }
    this.#seen.add(key);
    this.list.push({
      code,
      ...(field !== undefined ? { field } : {}),
      ...(at ? { at } : {}),
      module,
      span,
    });
  }

  // The reasons another definition is rejected, which this one uses under the
  // name `at`.
  addThrough(at: CodeRef, { list }: ReasonList) {
    for (let { code, at: within = at, module, span } of list) {
      this.add({ moduleURL: module }, { code, at: within, span });
    }
  }
}

export function contains(outer: Span, inner: Span): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

// Markers only a card or field class has.
const DEFINITION_MARKERS = new Set<UnreadReason>([
  'field-initializer',
  'operation-form',
  'platform-name-not-imported',
  'compiled-decorator',
  'non-literal-serializer',
  'serializer-override',
]);

// Markers for a decorator spelled `field` or `operation` that may not be the
// platform's. A class on a package's, such as a Glimmer component with its own
// `@field`, can't be a definition, so they don't make it one.
const SPELLED_MARKERS = new Set<UnreadReason>([
  'platform-name-not-imported',
  'compiled-decorator',
]);

// Whether a class has members only a card or field definition has. `end` is
// where the chain it belongs to stops.
export function hasDefinitionMembers(
  { ir, cls }: ClassNode,
  end: Lineage['end'],
): boolean {
  return (
    cls.form === 'enumField' ||
    cls.fields.length > 0 ||
    cls.operations.length > 0 ||
    cls.primitive === true ||
    cls.serializerName !== undefined ||
    (cls.extends.kind === 'unread' && cls.extends.reason === 'class-factory') ||
    // Commands have display names too, but they extend a package's class.
    (end !== 'non-realm' && cls.displayName !== undefined) ||
    ir.unread.some(
      ({ reason, span }) =>
        DEFINITION_MARKERS.has(reason) &&
        !(end === 'non-realm' && SPELLED_MARKERS.has(reason)) &&
        classesWith(ir, { span }, [cls]).length > 0,
    )
  );
}

export function isUnread(value: unknown): value is Unread {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { kind?: unknown }).kind === 'unread'
  );
}

function isMarker(value: unknown, marker: { span: Span }): boolean {
  let { kind, span } = (value ?? {}) as Partial<Unread>;
  return (
    kind === 'unread' &&
    span!.start === marker.span.start &&
    span!.end === marker.span.end
  );
}

// A platform function given another name outside every class. A class that uses
// that name, as in `@stored email = …`, has a member the parser can't tell from
// ordinary code, so nothing in the module's classes says it is missing.
function hidesMembers({ reason, span }: Unread, { classes }: ModuleIR) {
  return (
    reason === 'platform-name-not-static' &&
    !classes.some((cls) => contains(cls.span, span))
  );
}

// Markers in place of a member that may be a field.
const FIELD_MARKERS = new Set<UnreadReason>([
  'field-initializer',
  'platform-name-not-imported',
  'compiled-decorator',
]);

// Whether a class may have a field the parser couldn't read, so that a name it
// doesn't declare can't be taken for one it lacks.
export function mayHideField({ ir, cls }: ClassNode): boolean {
  return ir.unread.some(
    (marker) =>
      (FIELD_MARKERS.has(marker.reason) && contains(cls.span, marker.span)) ||
      (hidesMembers(marker, ir) && !inBaseRealm(ir)),
  );
}

// Which of `among`, some of the module's classes, a marker is about: those it is
// inside, except that a marker of code that changes an operation is about the
// class that declares the operation, wherever the code is.
export function classesWith(
  ir: ModuleIR,
  marker: { span: Span },
  among = ir.classes,
): ClassIR[] {
  let holds = (cls: ClassIR) =>
    cls.operations.some(({ declaration }) => isMarker(declaration, marker));
  let holders = among.filter(holds);
  if (holders.length > 0) {
    return holders;
  }
  let around = among.filter((cls) => contains(cls.span, marker.span));
  return around.length > 0 && !ir.classes.some(holds) ? around : [];
}

// Whether a marker in the class `cls` is in a member that one of the classes
// `nearer` to a definition declares again, which puts it out of the definition's
// reach. A display name never is: `displayNames` holds every ancestor's own.
export function isRedeclared(
  marker: Unread,
  cls: ClassIR,
  nearer: ClassIR[],
): boolean {
  let field = cls.fields.find((f) => contains(f.span, marker.span));
  if (field) {
    return declaresField(nearer, field.name);
  }
  // A member the parser couldn't tell is a field or an operation is neither
  // once a nearer class declares its name as either.
  let unread = cls.unreadMembers?.find((m) => contains(m.span, marker.span));
  if (unread) {
    return (
      declaresField(nearer, unread.name) ||
      nearer.some((c) => c.operations.some((o) => o.name === unread.name))
    );
  }
  let operations = cls.operations.filter(
    (o) => contains(o.span, marker.span) || isMarker(o.declaration, marker),
  );
  if (operations.length > 0) {
    return operations.every(({ name }) =>
      nearer.some((c) => c.operations.some((o) => o.name === name)),
    );
  }
  // An `enumField` config that isn't literal holds one marker as both its
  // `displayName` and its `icon`.
  let held = (['displayName', 'icon', 'serializerName'] as const).filter(
    (member) => isMarker(cls[member], marker),
  );
  return (
    held.length > 0 &&
    held.every(
      (member) =>
        member !== 'displayName' && nearer.some((c) => c[member] !== undefined),
    )
  );
}

export function declaresField(classes: ClassIR[], name: string): boolean {
  return classes.some(({ fields }) => fields.some((f) => f.name === name));
}

// The markers in the classes of a definition's own lineage, and where that
// lineage leaves the realm. One in a member that is declared again doesn't
// count.
export function lineageReasons(
  lineage: Lineage,
  refs: CodeRef[],
  // The field that leads to this lineage, when it is a private field type's.
  through: string | undefined,
  reasons: ReasonList,
) {
  for (let [i, { ir, cls }] of lineage.classes.entries()) {
    let at = i === 0 && through === undefined ? undefined : refs[i];
    let nearer = lineage.classes.slice(0, i).map((node) => node.cls);
    for (let marker of ir.unread) {
      if (
        // A JavaScript body has the translator's reasons, if any, which come
        // with the formulas'.
        marker.reason === 'js-compute' ||
        !(
          classesWith(ir, marker, [cls]).length > 0 || hidesMembers(marker, ir)
        ) ||
        (inBaseRealm(ir) && HARMLESS_IN_BASE.has(marker.reason))
      ) {
        continue;
      }
      if (!isRedeclared(marker, cls, nearer)) {
        let field = cls.fields.find((f) => contains(f.span, marker.span));
        reasons.add(ir, {
          code: marker.reason,
          field: through ?? field?.name,
          at,
          span: marker.span,
        });
      }
    }
  }
  endReason(lineage, refs, through, reasons);
  serializerNameReason(lineage, refs, through, reasons);
}

// What stops a definition from using a type for one of its fields: not
// knowing what the type is, or how its values serialize. Anything else about
// the type, such as a computed field of its own, is the type's own verdict.
export function fieldTypeReasons(
  type: Lineage,
  refs: CodeRef[],
  field: string,
  reasons: ReasonList,
) {
  for (let [i, { ir, cls }] of type.classes.entries()) {
    for (let marker of ir.unread) {
      if (
        isMarker(cls.extends, marker) ||
        (marker.reason === 'serializer-override' &&
          contains(cls.span, marker.span))
      ) {
        reasons.add(ir, {
          code: marker.reason,
          field,
          at: refs[i],
          span: marker.span,
        });
      }
    }
  }
  endReason(type, refs, field, reasons);
  serializerNameReason(type, refs, field, reasons);
}

function endReason(
  { classes, end }: Lineage,
  refs: CodeRef[],
  field: string | undefined,
  reasons: ReasonList,
) {
  let last = classes.length - 1;
  let { ir, cls } = classes[last];
  if (end === 'unread') {
    // An `extends` the parser couldn't read is a marker already, unless the
    // resolver made the class for an export a function builds.
    let marker = cls.extends as Unread;
    if (!ir.unread.some((m) => isMarker(marker, m))) {
      reasons.add(ir, {
        code: marker.reason,
        field,
        at: last === 0 && field === undefined ? undefined : refs[last],
        span: marker.span,
      });
    }
    return;
  }
  if (end !== 'non-realm' && end !== 'other') {
    return;
  }
  reasons.add(ir, {
    code: codeOf(end),
    field,
    at: last === 0 && field === undefined ? undefined : refs[last],
    span: cls.span,
  });
}

// The reason a target that isn't a class in a realm rejects. Something a realm
// module declares that the parser holds no class for was built by a function.
export function codeOf(
  kind: 'non-realm' | 'other',
): 'non-realm-definition' | 'class-factory' {
  return kind === 'non-realm' ? 'non-realm-definition' : 'class-factory';
}

function serializerNameReason(
  { classes }: Lineage,
  refs: CodeRef[],
  field: string | undefined,
  reasons: ReasonList,
) {
  let i = classes.findIndex(({ cls }) => cls.serializerName !== undefined);
  if (i === -1) {
    return;
  }
  let { ir, cls }: ClassNode = classes[i];
  let name = cls.serializerName!;
  let at = i === 0 && field === undefined ? undefined : refs[i];
  if (typeof name !== 'string') {
    reasons.add(ir, { code: name.reason, field, at, span: name.span });
  } else if (!isSerializerName(name)) {
    reasons.add(ir, {
      code: 'unknown-serializer',
      field,
      at,
      span: cls.span,
    });
  }
}

// Whether a class is a card or field definition. A chain that reaches
// `BaseDef` always is. One that stops anywhere else is usually an ordinary
// class, such as a component, a command or an error, so it counts only when a
// class in it has members that belong to a definition; it is then a
// definition to reject.
export function isDefinition({ classes, end }: Lineage): boolean {
  return (
    end === 'base-def' ||
    classes.some((node) => hasDefinitionMembers(node, end))
  );
}

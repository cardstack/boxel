// The routes editor of the realm config card: the `hostRoutingRules` tree
// (ADR 036), edited in place.
//
// `HostRoutesEditor` renders the realm's routes as an ordered, numbered list,
// each route with its child routes nested inside it, and gives every route
// editor the state they share through a context: the position of each route,
// the warnings validation gives it, and what the order means for it.
//
// The warnings come from `validateHostRoutes`, the validation the server
// runs when it indexes realm.json, run here on the routes as the author edits
// them. The definitions of the card types that field-match routes name come
// from the loader, so the editor gives the same answer the next index will,
// before the realm is indexed again.

import GlimmerComponent from '@glimmer/component';
import { cached, tracked } from '@glimmer/tracking';
import { action } from '@ember/object';
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { guidFor } from '@ember/object/internals';
import { modifier } from 'ember-modifier';
import { consume, provide } from 'ember-provide-consume-context';
import { TrackedMap } from 'tracked-built-ins';
import {
  Component,
  getFields,
  getRelationshipMembershipState,
  primitive,
  realmURL,
  type BaseDef,
  type CardDef,
} from './card-api';
import {
  codeRefFromInternalKey,
  getAncestor,
  hostRouteParentLinkCandidates,
  hostRouteTypeRefs,
  hostRouteWhereProblem,
  identifyCard,
  internalKeyFor,
  isBaseDef,
  isCardDef,
  isLocalId,
  isUrlLike,
  joinRoutingPaths,
  normalizeRoutingPath,
  parseRoutePathPattern,
  REDIRECT_STATUS_CODES,
  DEFAULT_REDIRECT_STATUS,
  resolveRRIReference,
  rri,
  SupportedMimeType,
  typeLookupKey,
  validateHostRoutes,
  validateRedirectTarget,
  validateRoutingPath,
  type CodeRef,
  type HostRoute,
  type HostRouteTypeField,
  type HostRouteTypeInfo,
  type HostRouteWarning,
  type RawHostRoutingRule,
  type ResolvedCodeRef,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  BoxelInput,
  BoxelInputGroup,
  BoxelSelect,
  Button,
  IconButton,
  RadioInput,
} from '@cardstack/boxel-ui/components';
import { eq } from '@cardstack/boxel-ui/helpers';
import { IconPlus, IconTrash } from '@cardstack/boxel-ui/icons';
import ArrowDownIcon from '@cardstack/boxel-icons/arrow-down';
import ArrowUpIcon from '@cardstack/boxel-icons/arrow-up';
import { ignoredByPasswordManagers } from './components/password-managers';
import { PermissionsConsumer } from './field-component';
import type { RoutingRuleField } from './realm-config';

export const HostRoutesEditorContextName = 'host-routes-editor-context';

// The four forms a route can take (spec D3).
export type RouteKind = 'card' | 'redirect' | 'card-id' | 'field-match';

const KIND_LABELS: Record<RouteKind, string> = {
  card: 'Card',
  redirect: 'Redirect',
  'card-id': 'Card id template',
  'field-match': 'Field match',
};

// Which form a route has, from its data alone, as the server reads it: a
// redirect target wins, then a card id template, then a field match, and a
// route with none of these is a fixed card route. Switching form seeds the new
// form's key (an empty string or an empty map), so a route keeps the form the
// author picked before they fill it in.
export function routeKind(rule: RoutingRuleField): RouteKind {
  if (rule.redirectTo != null) {
    return 'redirect';
  }
  if (rule.card != null) {
    return 'card-id';
  }
  if (rule.type != null || rule.match != null || rule.where != null) {
    return 'field-match';
  }
  return 'card';
}

function isDynamicCardKind(kind: RouteKind | undefined): boolean {
  return kind === 'card-id' || kind === 'field-match';
}

function isBlank(value: unknown): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

// The `:name`s of a path, in order, as far as the path can be read.
function pathParamNames(path: string | undefined): string[] {
  return normalizeRoutingPath(path ?? '/')
    .split('/')
    .filter((segment) => segment.startsWith(':') && segment.length > 1)
    .map((segment) => segment.slice(1));
}

function pathSegments(path: string | undefined): string[] {
  return normalizeRoutingPath(path ?? '/')
    .split('/')
    .filter(Boolean);
}

// Whether one path could match both of two sibling routes' own paths.
function segmentsOverlap(a: string[], b: string[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (segment, i) =>
        segment.startsWith(':') || b[i]!.startsWith(':') || segment === b[i],
    )
  );
}

function positionKey(position: readonly number[]): string {
  return position.join('.');
}

function codeRefText(ref: { module?: string; name?: string } | undefined) {
  return ref?.module && ref?.name ? `${ref.module}/${ref.name}` : '';
}

// One route of the tree, where it is and what it is.
export interface RouteEntry {
  rule: RoutingRuleField;
  position: number[];
  key: string;
  // The 1-based number shown for the route: `2`, or `4.1` for a child.
  label: string;
  // The path from the realm root, joined with the parents' paths.
  fullPath: string;
  kind: RouteKind;
  parent: RouteEntry | undefined;
}

type TypeRead =
  | { status: 'loaded'; info: HostRouteTypeInfo; displayName: string }
  | { status: 'not-found' }
  | { status: 'failed'; error: string };

export interface RouteStatus {
  state: 'served' | 'warned' | 'dropped' | 'checking';
  warnings: HostRouteWarning[];
  notes: string[];
}

interface RouteAnalysis {
  statuses: Map<string, RouteStatus>;
  served: number;
  dropped: number;
  warned: number;
  checking: number;
}

interface RealmTypeOption {
  value: string;
  label: string;
}

// What a card type is to validation (`HostRouteTypeInfo`), read from the
// class the loader gives, as the index reads it from the type's definition:
// every field by name with the ones it inherits, the type a link points to,
// and the types it descends from.
async function readRouteType(
  ref: ResolvedCodeRef,
  virtualNetwork: VirtualNetwork,
): Promise<TypeRead> {
  try {
    // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
    let loader = import.meta.loader;
    let module = await loader.import<Record<string, unknown>>(ref.module);
    let def = module?.[ref.name];
    if (!isBaseDef(def)) {
      return { status: 'not-found' };
    }
    let keyFor = (codeRef: CodeRef) =>
      internalKeyFor(codeRef, undefined, virtualNetwork);
    let types: string[] = [];
    for (
      let current: typeof BaseDef | undefined = def;
      current;
      current = getAncestor(current) as typeof BaseDef | undefined
    ) {
      let id = identifyCard(current);
      if (!id) {
        break;
      }
      try {
        types.push(keyFor(id));
      } catch {
        break;
      }
    }
    let fields: Record<string, HostRouteTypeField> = {};
    for (let [name, field] of Object.entries(
      getFields(def, { includeComputeds: true }),
    )) {
      let entry: HostRouteTypeField = {
        type: field.fieldType,
        isPrimitive: primitive in field.card,
      };
      if (field.fieldType === 'linksTo' || field.fieldType === 'linksToMany') {
        let target = identifyCard(field.card);
        if (target) {
          try {
            entry.target = keyFor(target);
          } catch {
            // A target the key can't spell is a link to no type a route names.
          }
        }
        if (field.queryDefinition) {
          entry.isQueryBacked = true;
        }
      }
      fields[name] = entry;
    }
    let key = types[0] ?? keyFor(ref);
    return {
      status: 'loaded',
      displayName: def.displayName,
      info: {
        key,
        types: types.length > 0 ? types : [key],
        isCardType: isCardDef(def),
        fields,
      },
    };
  } catch (e: unknown) {
    return {
      status: 'failed',
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// The state every route editor of one realm config shares: where each route
// is, how validation judges it, and the card types the routes name.
export class HostRoutesEditorState {
  // The read of each card type a route names, by `typeLookupKey`. Written
  // only when a read finishes, never while a render reads it.
  private typeReads = new TrackedMap<string, TypeRead>();
  private requestedTypes = new Set<string>();
  @tracked private realmTypes: RealmTypeOption[] | undefined;
  private requestedRealmTypes = false;

  private read: () => {
    rules: RoutingRuleField[];
    configId: string | undefined;
    realmURL: URL | undefined;
  };

  constructor(
    read: () => {
      rules: RoutingRuleField[];
      configId: string | undefined;
      realmURL: URL | undefined;
    },
  ) {
    this.read = read;
  }

  private get virtualNetwork(): VirtualNetwork | undefined {
    try {
      // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
      return import.meta.loader.getVirtualNetwork();
    } catch {
      return undefined;
    }
  }

  get rules(): RoutingRuleField[] {
    return this.read().rules;
  }

  get realmURL(): URL | undefined {
    return this.read().realmURL;
  }

  // Every route, depth-first in authored order, by the route instance.
  @cached
  get entries(): Map<RoutingRuleField, RouteEntry> {
    let entries = new Map<RoutingRuleField, RouteEntry>();
    let visit = (
      rules: readonly RoutingRuleField[],
      parent: RouteEntry | undefined,
    ) => {
      rules.forEach((rule, index) => {
        if (!rule) {
          return;
        }
        let position = [...(parent?.position ?? []), index];
        let entry: RouteEntry = {
          rule,
          position,
          key: positionKey(position),
          label: position.map((i) => i + 1).join('.'),
          fullPath: joinRoutingPaths(parent?.fullPath ?? '/', rule.path ?? '/'),
          kind: routeKind(rule),
          parent,
        };
        entries.set(rule, entry);
        visit(rule.routes ?? [], entry);
      });
    };
    visit(this.rules ?? [], undefined);
    return entries;
  }

  entryFor(rule: RoutingRuleField): RouteEntry | undefined {
    return this.entries.get(rule);
  }

  // The card type a field-match route names, with a relative module
  // resolved against realm.json, as the index reads it.
  typeRefFor(rule: RoutingRuleField): ResolvedCodeRef | undefined {
    let type = rule.type;
    if (!type?.module || !type?.name) {
      return undefined;
    }
    let configId = this.read().configId;
    let module =
      isUrlLike(type.module) && configId
        ? resolveRRIReference(type.module, rri(configId))
        : type.module;
    return { module: rri(module), name: type.name };
  }

  typeReadFor(rule: RoutingRuleField): TypeRead | 'checking' | undefined {
    let ref = this.typeRefFor(rule);
    if (!ref) {
      return undefined;
    }
    this.requestType(ref);
    return this.typeReads.get(typeLookupKey(ref)) ?? 'checking';
  }

  typeInfoFor(rule: RoutingRuleField): HostRouteTypeInfo | undefined {
    let read = this.typeReadFor(rule);
    return read && read !== 'checking' && read.status === 'loaded'
      ? read.info
      : undefined;
  }

  private requestType(ref: ResolvedCodeRef): void {
    let key = typeLookupKey(ref);
    let virtualNetwork = this.virtualNetwork;
    if (this.requestedTypes.has(key) || !virtualNetwork) {
      return;
    }
    this.requestedTypes.add(key);
    void readRouteType(ref, virtualNetwork).then((read) =>
      this.typeReads.set(key, read),
    );
  }

  // A route as the server reads it from realm.json's search document
  // (`RawHostRoutingRule`): the linked card as `{ id }`, and the type's
  // module absolute.
  private rawRule(rule: RoutingRuleField): RawHostRoutingRule {
    let raw: RawHostRoutingRule = {};
    for (let key of [
      'path',
      'name',
      'card',
      'redirectTo',
      'statusCode',
      'parent',
      'where',
      'match',
    ] as const) {
      let value = rule[key];
      if (value != null) {
        raw[key] = value;
      }
    }
    let slot = getRelationshipMembershipState(
      rule as unknown as CardDef,
      'instance',
    ).membership?.[0];
    if (slot && slot.kind !== 'not-set' && slot.reference) {
      // A card the chooser has just created has a local id until its realm
      // saves it. The chooser creates it in this realm, so it stands in as
      // the realm's own URL until then.
      raw.instance = {
        id: isLocalId(slot.reference)
          ? (this.realmURL?.href ?? slot.reference)
          : slot.reference,
      };
    }
    let type = this.typeRefFor(rule);
    if (type) {
      raw.type = type;
    }
    let children = (rule.routes ?? []).filter(Boolean);
    if (children.length > 0) {
      raw.routes = children.map((child) => this.rawRule(child));
    }
    return raw;
  }

  // How validation judges each route, and what its place in the order means.
  @cached
  get analysis(): RouteAnalysis {
    let statuses = new Map<string, RouteStatus>();
    let realmURL = this.realmURL;
    let virtualNetwork = this.virtualNetwork;
    let entries = [...this.entries.values()];
    if (!realmURL || !virtualNetwork) {
      return { statuses, served: 0, dropped: 0, warned: 0, checking: 0 };
    }
    let raws = (this.rules ?? [])
      .filter(Boolean)
      .map((rule) => this.rawRule(rule));
    for (let ref of hostRouteTypeRefs(raws, { realmURL, virtualNetwork })) {
      this.requestType(ref);
    }
    let validation = validateHostRoutes(raws, {
      realmURL,
      virtualNetwork,
      lookupType: (ref) => {
        let read = this.typeReads.get(typeLookupKey(ref));
        if (!read || read.status === 'failed') {
          return 'unavailable';
        }
        return read.status === 'loaded' ? read.info : undefined;
      },
    });

    let byKey = new Map(entries.map((entry) => [entry.key, entry]));
    let kept = new Map<string, HostRoute>();
    let walk = (routes: readonly HostRoute[]) => {
      for (let route of routes) {
        kept.set(positionKey(route.position), route);
        walk(route.routes);
      }
    };
    walk(validation.routes);

    // A route whose type is still being read, and the routes under it, are
    // being checked rather than dropped.
    let checking = new Set<string>();
    for (let warning of validation.warnings) {
      if (warning.code !== 'type-unavailable') {
        continue;
      }
      let entry = byKey.get(positionKey(warning.position));
      let ref = entry ? this.typeRefFor(entry.rule) : undefined;
      if (ref && !this.typeReads.has(typeLookupKey(ref))) {
        checking.add(positionKey(warning.position));
      }
    }
    let isChecking = (position: readonly number[]) =>
      [...checking].some(
        (key) => positionKey(position.slice(0, key.split('.').length)) === key,
      );

    let warningsByKey = new Map<string, HostRouteWarning[]>();
    for (let warning of validation.warnings) {
      let key = positionKey(warning.position);
      let message = warning.message;
      if (warning.code === 'type-unavailable') {
        let entry = byKey.get(key);
        let ref = entry ? this.typeRefFor(entry.rule) : undefined;
        let read = ref ? this.typeReads.get(typeLookupKey(ref)) : undefined;
        if (ref && read?.status === 'failed') {
          message = `The definition of ${ref.name} from ${ref.module} could not be read: ${read.error}`;
        }
      }
      let list = warningsByKey.get(key) ?? [];
      list.push({ ...warning, message });
      warningsByKey.set(key, list);
    }

    let notes = this.orderNotes(entries, kept);
    let served = 0;
    let dropped = 0;
    let warned = 0;
    let checkingCount = 0;
    for (let entry of entries) {
      let warnings = warningsByKey.get(entry.key) ?? [];
      let state: RouteStatus['state'];
      if (isChecking(entry.position)) {
        state = 'checking';
        checkingCount++;
      } else if (!kept.has(entry.key)) {
        state = 'dropped';
        dropped++;
      } else if (warnings.length > 0) {
        state = 'warned';
        warned++;
        served++;
      } else {
        state = 'served';
        served++;
      }
      statuses.set(entry.key, {
        state,
        warnings: state === 'checking' ? [] : warnings,
        notes: notes.get(entry.key) ?? [],
      });
    }
    return {
      statuses,
      served,
      dropped,
      warned,
      checking: checkingCount,
    };
  }

  statusFor(rule: RoutingRuleField): RouteStatus | undefined {
    let entry = this.entryFor(rule);
    return entry ? this.analysis.statuses.get(entry.key) : undefined;
  }

  // What order means for each route (spec D2, D22, D23): the earlier
  // siblings tried before it for a path both match, and which cards it gives
  // their address to.
  private orderNotes(
    entries: RouteEntry[],
    kept: Map<string, HostRoute>,
  ): Map<string, string[]> {
    let notes = new Map<string, string[]>();
    let add = (key: string, note: string) => {
      let list = notes.get(key) ?? [];
      list.push(note);
      notes.set(key, list);
    };
    let labelOf = (route: HostRoute) =>
      entries.find((e) => e.key === positionKey(route.position))?.label ?? '?';
    let routeList = (labels: string[]) =>
      `${labels.length === 1 ? 'route' : 'routes'} ${labels.join(', ')}`;

    for (let entry of entries) {
      let route = kept.get(entry.key);
      if (!route) {
        continue;
      }
      let dynamic =
        route.kind === 'card-id' ||
        route.kind === 'field-match' ||
        (route.kind === 'redirect' && !!route.target);
      if (!dynamic) {
        continue;
      }
      let siblings = entries.filter(
        (other) =>
          other.parent === entry.parent &&
          other !== entry &&
          kept.has(other.key),
      );
      let own = pathSegments(entry.rule.path);
      let literalFirst: string[] = [];
      let triedBefore: string[] = [];
      for (let sibling of siblings) {
        let other = kept.get(sibling.key)!;
        if (!segmentsOverlap(own, pathSegments(sibling.rule.path))) {
          continue;
        }
        let otherDynamic =
          other.kind === 'card-id' ||
          other.kind === 'field-match' ||
          (other.kind === 'redirect' && !!other.target);
        if (!otherDynamic) {
          literalFirst.push(sibling.label);
        } else if (
          sibling.position[sibling.position.length - 1]! <
          entry.position[entry.position.length - 1]!
        ) {
          triedBefore.push(sibling.label);
        }
      }
      if (literalFirst.length > 0) {
        add(
          entry.key,
          `A path that ${routeList(literalFirst)} also ${literalFirst.length === 1 ? 'matches goes to it' : 'match goes to them'} first: a literal segment is tried before a :name.`,
        );
      }
      if (triedBefore.length > 0) {
        add(
          entry.key,
          `Tried after ${routeList(triedBefore)}, for a path that both match. It serves the path only when ${triedBefore.length === 1 ? 'that route finds' : 'those routes find'} no card.`,
        );
      }
    }

    // The canonical route (D23): the first route in depth-first order that
    // fits a card. A later route gives an address only to the cards the
    // earlier ones don't fit.
    let earlier: HostRoute[] = [];
    let infoOf = (route: HostRoute) => {
      if (route.kind !== 'field-match') {
        return undefined;
      }
      let read = this.typeReads.get(typeLookupKey(route.type));
      return read?.status === 'loaded' ? read : undefined;
    };
    let sameFamily = (a: HostRoute, b: HostRoute) => {
      if (a.kind !== 'field-match' || b.kind !== 'field-match') {
        return true;
      }
      let aInfo = infoOf(a)?.info;
      let bInfo = infoOf(b)?.info;
      return (
        a.typeKey === b.typeKey ||
        !!aInfo?.types.includes(b.typeKey) ||
        !!bInfo?.types.includes(a.typeKey)
      );
    };
    let visit = (routes: readonly HostRoute[]) => {
      for (let route of routes) {
        if (route.kind === 'card-id' || route.kind === 'field-match') {
          let key = positionKey(route.position);
          if (route.statusCode === 301) {
            add(
              key,
              "Alias: it answers 301 with the card's address, and serves the card only when the card has no other address.",
            );
          } else {
            let rivals = earlier
              .filter((other) => sameFamily(other, route))
              .map(labelOf);
            let cardPattern = entries
              .find((e) => e.key === key)
              ?.rule.card?.trim();
            let cards =
              route.kind === 'field-match'
                ? `${infoOf(route)?.displayName ?? route.type.name} cards`
                : `cards whose id fits ${cardPattern}`;
            add(
              key,
              rivals.length === 0
                ? `Gives ${cards} their address.`
                : `Gives ${cards} their address when ${routeList(rivals)} ${rivals.length === 1 ? 'does' : 'do'} not fit them.`,
            );
            earlier.push(route);
          }
        }
        visit(route.routes);
      }
    };
    let roots: HostRoute[] = [];
    for (let entry of entries) {
      if (entry.position.length === 1 && kept.has(entry.key)) {
        roots.push(kept.get(entry.key)!);
      }
    }
    visit(roots);
    return notes;
  }

  // The card types of this realm, for the type picker: what the realm's
  // `_types` lists, each as the code ref a route stores, with a module of
  // this realm written relative to realm.json (`./site/Post`), so the route
  // keeps working when the realm is published at another URL.
  get realmTypeOptions(): RealmTypeOption[] {
    if (!this.requestedRealmTypes) {
      this.requestedRealmTypes = true;
      void Promise.resolve().then(() => this.loadRealmTypes());
    }
    return this.realmTypes ?? [];
  }

  private async loadRealmTypes(): Promise<void> {
    let realmURL = this.realmURL;
    if (!realmURL) {
      return;
    }
    try {
      // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
      let response = await import.meta.loader.fetch(`${realmURL.href}_types`, {
        headers: { Accept: SupportedMimeType.CardTypeSummary },
      });
      if (!response.ok) {
        this.realmTypes = [];
        return;
      }
      let summaries = ((await response.json()).data ?? []) as {
        id: string;
        attributes?: { displayName?: string; kind?: string; total?: number };
      }[];
      let options: RealmTypeOption[] = [];
      for (let summary of summaries) {
        if (summary.attributes?.kind === 'file') {
          continue;
        }
        let ref = codeRefFromInternalKey(summary.id);
        if (
          !ref ||
          ['CardDef', 'CardsGrid', 'RealmConfig'].includes(ref.name) ||
          (ref.module as string).endsWith('/realm-config')
        ) {
          continue;
        }
        let module: string = ref.module;
        if (module.startsWith(realmURL.href)) {
          module = `./${module.slice(realmURL.href.length)}`;
        }
        let total = summary.attributes?.total;
        options.push({
          value: `${module}/${ref.name}`,
          label: `${summary.attributes?.displayName ?? ref.name}${
            total != null ? ` (${total} ${total === 1 ? 'card' : 'cards'})` : ''
          }`,
        });
      }
      this.realmTypes = options;
    } catch {
      this.realmTypes = [];
    }
  }
}

interface HostRoutesEditorSignature {
  Args: {
    config: {
      id?: string;
      hostRoutingRules?: RoutingRuleField[];
    };
    realmURL: URL | undefined;
    items: any;
    createRule: () => RoutingRuleField;
  };
}

// The `hostRoutingRules` field of the realm config card, in edit format.
export class HostRoutesEditor extends GlimmerComponent<HostRoutesEditorSignature> {
  private state = new HostRoutesEditorState(() => ({
    rules: this.args.config.hostRoutingRules ?? [],
    configId: this.args.config.id,
    realmURL: this.args.realmURL,
  }));

  @provide(HostRoutesEditorContextName)
  get routesEditor(): HostRoutesEditorState {
    return this.state;
  }

  private get rules(): RoutingRuleField[] {
    return this.args.config.hostRoutingRules ?? [];
  }

  private get analysis() {
    return this.state.analysis;
  }

  @action private setRules(rules: RoutingRuleField[]) {
    this.args.config.hostRoutingRules = rules;
  }

  <template>
    <div class='host-routes-editor' data-test-host-routes-editor>
      <div class='order-rules' data-test-route-order-rules>
        <p><strong>Order is important.</strong></p>
        <ol>
          <li>At each level, a literal segment is tried before a
            <code>:name</code>
            segment.</li>
          <li>Dynamic routes that match the same path are tried from top to
            bottom. The first one that finds a card serves it.</li>
          <li>A card's address is the first route that fits it. A route's child
            routes come before its later siblings. An alias (301) is never the
            address.</li>
        </ol>
      </div>
      {{#if this.state.entries.size}}
        <div class='summary' role='status' data-test-routes-summary>
          <span data-test-routes-count>
            {{this.state.entries.size}}
            {{if (eq this.state.entries.size 1) 'route' 'routes'}}
          </span>
          {{#if this.analysis.served}}
            <span class='chip served' data-test-routes-served>
              {{this.analysis.served}}
              served
            </span>
          {{/if}}
          {{#if this.analysis.dropped}}
            <span class='chip dropped' data-test-routes-dropped>
              {{this.analysis.dropped}}
              not served
            </span>
          {{/if}}
          {{#if this.analysis.warned}}
            <span class='chip warned' data-test-routes-warned>
              {{this.analysis.warned}}
              with
              {{if (eq this.analysis.warned 1) 'a warning' 'warnings'}}
            </span>
          {{/if}}
          {{#if this.analysis.checking}}
            <span class='chip checking' data-test-routes-checking>
              checking
              {{this.analysis.checking}}
            </span>
          {{/if}}
        </div>
      {{/if}}
      <RouteList
        @items={{@items}}
        @rules={{this.rules}}
        @onChange={{this.setRules}}
        @createRule={{@createRule}}
        @addLabel='Add route'
      />
    </div>
    <style scoped>
      .host-routes-editor {
        display: grid;
        gap: var(--boxel-sp-sm);
      }
      .order-rules {
        background-color: var(--muted, var(--boxel-100));
        border-radius: var(--boxel-border-radius-sm);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
      }
      .order-rules p {
        margin: 0 0 var(--boxel-sp-5xs);
      }
      .order-rules ol {
        margin: 0;
        padding-left: var(--boxel-sp);
        display: grid;
        gap: var(--boxel-sp-5xs);
      }
      .order-rules code {
        font-family: var(--boxel-font-family-mono, monospace);
      }
      .summary {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xxs);
        font-size: var(--boxel-font-size-sm);
      }
      .chip {
        border-radius: 999px;
        padding: 0 var(--boxel-sp-xs);
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
        white-space: nowrap;
      }
      .served {
        background: color-mix(
          in oklch,
          var(--success, var(--boxel-success-200)) 18%,
          transparent
        );
        color: var(--success-ink, var(--boxel-success-300));
      }
      .dropped {
        background: color-mix(
          in oklch,
          var(--destructive, var(--boxel-danger)) 12%,
          transparent
        );
        color: var(--destructive-ink, var(--boxel-danger));
      }
      .warned {
        background: color-mix(
          in oklch,
          var(--warning, var(--boxel-warning-100)) 25%,
          transparent
        );
        color: var(--warning-ink, var(--foreground));
      }
      .checking {
        background: var(--muted, var(--boxel-100));
        color: var(--muted-foreground, var(--boxel-450));
      }
    </style>
  </template>
}

interface RouteListSignature {
  Args: {
    items: any;
    rules: RoutingRuleField[];
    onChange: (rules: RoutingRuleField[]) => void;
    createRule: () => RoutingRuleField;
    addLabel: string;
  };
}

// One level of the route tree: its routes in order, each with buttons to
// move it up or down within the level or remove it, and a button to add one.
class RouteList extends GlimmerComponent<RouteListSignature> {
  private get lastIndex(): number {
    return (this.args.rules?.length ?? 0) - 1;
  }

  @action private move(index: number, by: number) {
    let rules = [...(this.args.rules ?? [])];
    let to = index + by;
    if (to < 0 || to >= rules.length) {
      return;
    }
    [rules[index], rules[to]] = [rules[to]!, rules[index]!];
    this.args.onChange(rules);
  }

  @action private remove(index: number) {
    this.args.onChange(
      (this.args.rules ?? []).filter((_rule, at) => at !== index),
    );
  }

  @action private add() {
    this.args.onChange([...(this.args.rules ?? []), this.args.createRule()]);
  }

  <template>
    <PermissionsConsumer as |permissions|>
      <div class='route-list'>
        {{#if @rules.length}}
          <ol class='routes' data-test-route-list>
            {{#each @items as |Item index|}}
              <li class='route-item' data-test-route-item={{index}}>
                {{#if permissions.canWrite}}
                  <div class='controls'>
                    <IconButton
                      @icon={{ArrowUpIcon}}
                      @width='14px'
                      @height='14px'
                      disabled={{eq index 0}}
                      {{on 'click' (fn this.move index -1)}}
                      aria-label='Move route up'
                      data-test-move-route-up={{index}}
                    />
                    <IconButton
                      @icon={{ArrowDownIcon}}
                      @width='14px'
                      @height='14px'
                      disabled={{eq index this.lastIndex}}
                      {{on 'click' (fn this.move index 1)}}
                      aria-label='Move route down'
                      data-test-move-route-down={{index}}
                    />
                    <IconButton
                      @icon={{IconTrash}}
                      @width='16px'
                      @height='16px'
                      {{on 'click' (fn this.remove index)}}
                      aria-label='Remove route'
                      data-test-remove-route={{index}}
                    />
                  </div>
                {{/if}}
                <div class='route-slot'>
                  <Item @format='edit' />
                </div>
              </li>
            {{/each}}
          </ol>
        {{/if}}
        {{#if permissions.canWrite}}
          <Button
            class='add-route'
            @kind='secondary'
            @size='small'
            {{on 'click' this.add}}
            data-test-add-route
          >
            <IconPlus width='12px' height='12px' role='presentation' />
            {{@addLabel}}
          </Button>
        {{/if}}
      </div>
    </PermissionsConsumer>
    <style scoped>
      .route-list {
        display: grid;
        gap: var(--boxel-sp-xs);
        justify-items: start;
      }
      .routes {
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        gap: var(--boxel-sp-xs);
        width: 100%;
      }
      .route-item {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        gap: var(--boxel-sp-xxs);
        align-items: start;
      }
      .controls {
        display: grid;
        gap: var(--boxel-sp-5xs);
        padding-top: var(--boxel-sp-xxs);
        --boxel-icon-button-width: 26px;
        --boxel-icon-button-height: 26px;
      }
      .controls :deep(button:disabled) {
        opacity: 0.3;
      }
      .route-slot {
        min-width: 0;
      }
      .route-slot:only-child {
        grid-column: 1 / -1;
      }
    </style>
  </template>
}

// What the author has typed into an input whose text is not yet a value
// the route can hold: a card type that is still being typed, or `where`
// JSON that doesn't parse yet. Kept by the route, so a reorder that hands
// a route editor another route never shows one route's draft on another.
class RouteDrafts {
  @tracked type: string | undefined;
  @tracked where: string | undefined;
}

const drafts = new WeakMap<RoutingRuleField, RouteDrafts>();

function draftsFor(rule: RoutingRuleField): RouteDrafts {
  let found = drafts.get(rule);
  if (!found) {
    found = new RouteDrafts();
    drafts.set(rule, found);
  }
  return found;
}

// The edit template of one route (`RoutingRuleField`).
export class RoutingRuleEditor extends Component<typeof RoutingRuleField> {
  @consume(HostRoutesEditorContextName)
  declare routesEditor: HostRoutesEditorState | undefined;

  private guid = guidFor(this);
  private typeListId = `route-types-${this.guid}`;
  private fieldListId = `route-fields-${this.guid}`;
  private parentListId = `route-parents-${this.guid}`;

  private kindItems: { id: RouteKind; text: string }[] = [
    { id: 'card', text: KIND_LABELS.card },
    { id: 'redirect', text: KIND_LABELS.redirect },
    { id: 'card-id', text: KIND_LABELS['card-id'] },
    { id: 'field-match', text: KIND_LABELS['field-match'] },
  ];

  private statusCodeOptions = [...REDIRECT_STATUS_CODES];

  // Bound rather than written inline: the template linter reads a JSON
  // string in an attribute as markup it should have been given as a binding.
  private wherePlaceholder = '{ "eq": { "status": "published" } }';

  constructor(owner: any, args: any) {
    super(owner, args);
    // The path input renders an empty input after a fixed `/`, so a route
    // with no path looks the same as one with `/`. Unset paths are set to
    // `/` on mount, so the data matches what the author sees, and the
    // duplicate-path warning treats two routes that look the same as the
    // conflict they are. The write waits past the current render, which has
    // already read the card's tracked state.
    if (this.args.model.path == null) {
      queueMicrotask(() => {
        if (this.isDestroying || this.isDestroyed) return;
        if (this.args.model.path == null) {
          this.args.model.path = '/';
        }
      });
    }
  }

  private get rule(): RoutingRuleField {
    return this.args.model as RoutingRuleField;
  }

  // Inputs are disabled only where the card says it can't be edited.
  private get readOnly(): boolean {
    return this.args.canEdit === false;
  }

  private get entry(): RouteEntry | undefined {
    return this.routesEditor?.entryFor(this.rule);
  }

  private get status(): RouteStatus | undefined {
    return this.routesEditor?.statusFor(this.rule);
  }

  get kind(): RouteKind {
    return routeKind(this.rule);
  }

  private get kindLabel(): string {
    return KIND_LABELS[this.kind];
  }

  private get parentEntry(): RouteEntry | undefined {
    return this.entry?.parent;
  }

  private get parentFullPath(): string {
    return this.parentEntry?.fullPath ?? '/';
  }

  private get fullPath(): string {
    return (
      this.entry?.fullPath ??
      joinRoutingPaths(this.parentFullPath, this.rule.path ?? '/')
    );
  }

  private get fullPathParts(): { text: string; isParam: boolean }[] {
    let parts: { text: string; isParam: boolean }[] = [];
    let segments = this.fullPath.split('/').filter(Boolean);
    if (segments.length === 0) {
      return [{ text: '/', isParam: false }];
    }
    for (let segment of segments) {
      parts.push({ text: '/', isParam: false });
      parts.push({ text: segment, isParam: segment.startsWith(':') });
    }
    return parts;
  }

  // The parent's full path, which a child's own path continues.
  private get pathPrefix(): string {
    let parent = this.parentFullPath;
    return parent === '/' ? '/' : `${parent}/`;
  }

  private get statusState(): RouteStatus['state'] | undefined {
    return this.status?.state;
  }

  private get statusLabel(): string | undefined {
    switch (this.statusState) {
      case 'served':
        return 'Served';
      case 'warned':
        return 'Served, with a warning';
      case 'dropped':
        return 'Not served';
      case 'checking':
        return 'Checking';
      default:
        return undefined;
    }
  }

  private get notes(): string[] {
    return this.status?.notes ?? [];
  }

  // The warnings validation gives this route, less a path warning the path
  // input already shows.
  private get routeWarnings(): HostRouteWarning[] {
    let warnings = this.status?.warnings ?? [];
    if (this.pathWarning) {
      warnings = warnings.filter((w) => w.code !== 'invalid-path');
    }
    return warnings;
  }

  // Whether the path is read as a pattern with `:name` segments. A top-level
  // fixed route or redirect keeps the path rules it always had, unless it is
  // a redirect whose target uses a `:name` too.
  private get isPatternPath(): boolean {
    if (this.parentEntry || isDynamicCardKind(this.kind)) {
      return true;
    }
    if (this.kind === 'redirect') {
      return (
        pathParamNames(this.rule.path).length > 0 &&
        /(^|\/):/.test(this.rule.redirectTo ?? '')
      );
    }
    return false;
  }

  get pathWarning(): string | undefined {
    if (!this.isPatternPath) {
      return validateRoutingPath(this.rule.path);
    }
    let path = this.rule.path;
    if (isBlank(path)) {
      return undefined;
    }
    let parentNames = this.parentEntry
      ? pathParamNames(this.parentEntry.fullPath)
      : [];
    let parsed = parseRoutePathPattern(normalizeRoutingPath(path!.trim()), {
      usedNames: parentNames,
    });
    return parsed.ok ? undefined : parsed.error.message;
  }

  // The stored path always starts with "/", which the input shows as a fixed
  // accessory in front of the text the author edits.
  get pathInputValue(): string {
    let raw = this.rule.path ?? '';
    return raw.startsWith('/') ? raw.slice(1) : raw;
  }

  @action
  setPathFromInput(value: string) {
    let trimmed = (value ?? '').replace(/^\/+/, '');
    this.args.model.path = `/${trimmed}`;
  }

  // Switching form clears every key of the other forms, so a route never
  // has two forms (validation drops a route that does), and seeds the new
  // form's own key, so the route reads as that form before it is filled in.
  @action
  setKind(kind: RouteKind) {
    if (kind === this.kind) {
      return;
    }
    let rule = this.args.model;
    if (kind !== 'card') {
      rule.instance = undefined;
    }
    rule.redirectTo = kind === 'redirect' ? (rule.redirectTo ?? '') : undefined;
    rule.card = kind === 'card-id' ? '' : undefined;
    if (kind === 'field-match') {
      rule.match = rule.match ?? {};
    } else {
      rule.type = undefined;
      rule.where = undefined;
      rule.match = undefined;
    }
    if (!isDynamicCardKind(kind)) {
      rule.parent = undefined;
    }
    rule.statusCode = undefined;
    let draft = draftsFor(this.rule);
    draft.type = undefined;
    draft.where = undefined;
  }

  // Redirect

  get redirectToValue(): string {
    return this.rule.redirectTo ?? '';
  }

  @action
  setRedirectTo(value: string) {
    this.args.model.redirectTo = value ?? '';
  }

  get redirectWarning(): string | undefined {
    return this.kind === 'redirect'
      ? validateRedirectTarget(this.rule.redirectTo)
      : undefined;
  }

  get selectedStatusCode(): number {
    return this.rule.statusCode ?? DEFAULT_REDIRECT_STATUS;
  }

  @action
  setStatusCode(code: number | null) {
    if (code == null) {
      return;
    }
    this.args.model.statusCode = code;
  }

  @action
  statusCodeLabel(code: number): string {
    return code === 301 ? '301 · permanent' : '302 · temporary';
  }

  // Card id template and field match

  get cardValue(): string {
    return this.rule.card ?? '';
  }

  @action
  setCard(value: string) {
    this.args.model.card = value ?? '';
  }

  get isAlias(): boolean {
    return this.args.model.statusCode === 301;
  }

  @action
  toggleAlias(event: Event) {
    this.args.model.statusCode = (event.target as HTMLInputElement).checked
      ? 301
      : undefined;
  }

  get typeText(): string {
    return draftsFor(this.rule).type ?? codeRefText(this.rule.type);
  }

  // A code ref as text, `<module>/<name>`: the module is everything before
  // the last `/`. Written to the route only once it has both parts.
  @action
  setTypeText(value: string) {
    let text = (value ?? '').trim();
    let draft = draftsFor(this.rule);
    draft.type = value;
    let slash = text.lastIndexOf('/');
    if (slash > 0 && slash < text.length - 1) {
      this.args.model.type = {
        module: rri(text.slice(0, slash)),
        name: text.slice(slash + 1),
      };
    } else {
      this.args.model.type = undefined;
      // The route stays a field match while its type is being typed.
      this.args.model.match = this.rule.match ?? {};
    }
  }

  private get realmTypeOptions() {
    return this.routesEditor?.realmTypeOptions ?? [];
  }

  private get typeRead() {
    return this.routesEditor?.typeReadFor(this.rule);
  }

  private get typeHint(): string | undefined {
    let read = this.typeRead;
    if (!read) {
      return undefined;
    }
    if (read === 'checking') {
      return 'Checking the card type…';
    }
    if (read.status === 'loaded') {
      return read.info.isCardType
        ? `${read.displayName}: a card type with ${Object.keys(read.info.fields).length} fields.`
        : undefined;
    }
    return undefined;
  }

  private get typeInfo(): HostRouteTypeInfo | undefined {
    return this.routesEditor?.typeInfoFor(this.rule);
  }

  // The fields a `:name` can match: the type's fields that hold a plain
  // value. A field of a link or a compound field is matched with a dotted
  // path, which the author types.
  private get matchFieldOptions(): string[] {
    let fields = this.typeInfo?.fields ?? {};
    return Object.entries(fields)
      .filter(([, field]) => field.isPrimitive && field.type === 'contains')
      .map(([name]) => name);
  }

  // The `:name`s of the route's own path, each with the field it matches.
  private get matchRows(): { param: string; field: string }[] {
    let match = (this.rule.match ?? {}) as Record<string, unknown>;
    return pathParamNames(this.rule.path).map((param) => ({
      param,
      field:
        Object.entries(match).find(
          ([, value]) =>
            typeof value === 'string' && value.trim() === `:${param}`,
        )?.[0] ?? '',
    }));
  }

  // Writes the field a `:name` matches. Entries for `:name`s the path no
  // longer has are dropped as the map is written.
  @action
  setMatchField(param: string, value: string) {
    let field = (value ?? '').trim();
    let params = pathParamNames(this.rule.path);
    let next: Record<string, string> = {};
    for (let row of this.matchRows) {
      if (row.param !== param && row.field && params.includes(row.param)) {
        next[row.field] = `:${row.param}`;
      }
    }
    if (field) {
      next[field] = `:${param}`;
    }
    this.args.model.match = next;
  }

  get whereText(): string {
    let draft = draftsFor(this.rule).where;
    if (draft !== undefined) {
      return draft;
    }
    let where = this.rule.where;
    return where && Object.keys(where).length > 0
      ? JSON.stringify(where, null, 2)
      : '';
  }

  // The `where` filter as JSON. Text that doesn't parse stays a draft and
  // isn't written, so the route keeps the last filter that parsed.
  @action
  setWhereText(value: string) {
    draftsFor(this.rule).where = value;
    let text = (value ?? '').trim();
    if (!text) {
      this.args.model.where = undefined;
      this.args.model.match = this.rule.match ?? {};
      return;
    }
    try {
      let parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.args.model.where = parsed;
      }
    } catch {
      // Still being typed.
    }
  }

  private get whereStatus(): { ok: boolean; message: string } | undefined {
    let text = this.whereText.trim();
    if (!text) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        message: 'Not valid JSON. The route keeps the last filter that was.',
      };
    }
    let problem = hostRouteWhereProblem(parsed);
    return problem
      ? { ok: false, message: problem }
      : { ok: true, message: 'The browser can check this filter.' };
  }

  // Parent link (spec D25)

  // A dynamic route under a dynamic route needs the link between their
  // cards.
  private get showParentLink(): boolean {
    return (
      isDynamicCardKind(this.kind) && isDynamicCardKind(this.parentEntry?.kind)
    );
  }

  private get parentRule(): RoutingRuleField | undefined {
    return this.parentEntry?.rule;
  }

  private get parentLinkCandidates(): {
    field: string;
    side: 'child' | 'parent';
    kind: 'linksTo' | 'linksToMany';
  }[] {
    let parent = this.parentRule;
    if (!parent || !this.routesEditor) {
      return [];
    }
    let childType = this.typeInfo;
    let parentType = this.routesEditor.typeInfoFor(parent);
    if (childType && parentType) {
      return hostRouteParentLinkCandidates(childType, parentType);
    }
    // Only one side's type is known: offer its stored link fields.
    let known = childType ?? parentType;
    let side: 'child' | 'parent' = childType ? 'child' : 'parent';
    return Object.entries(known?.fields ?? {})
      .filter(
        ([, field]) =>
          (field.type === 'linksTo' || field.type === 'linksToMany') &&
          !field.isQueryBacked,
      )
      .map(([field, def]) => ({
        field,
        side,
        kind: def.type as 'linksTo' | 'linksToMany',
      }));
  }

  private get parentLinkHint(): string {
    let candidates = this.parentLinkCandidates;
    if (candidates.length === 0) {
      return 'Name the link field between this route’s card and its parent route’s card.';
    }
    return `Links between the two cards: ${candidates
      .map(
        (c) =>
          `${c.field} (${c.kind}, on the ${c.side === 'child' ? 'child' : 'parent'} route’s card)`,
      )
      .join(', ')}.`;
  }

  // The link validation would infer, when there is exactly one, which the
  // editor writes into the route (D25).
  private get inferredParentField(): string | undefined {
    if (!this.showParentLink || !isBlank(this.rule.parent)) {
      return undefined;
    }
    let parent = this.parentRule;
    if (!parent || !this.typeInfo || !this.routesEditor?.typeInfoFor(parent)) {
      return undefined;
    }
    let candidates = this.parentLinkCandidates;
    return candidates.length === 1 ? candidates[0]!.field : undefined;
  }

  private writeInferredParent = modifier(
    (_element: Element, [field]: [string | undefined]) => {
      if (!field) {
        return;
      }
      queueMicrotask(() => {
        if (this.isDestroying || this.isDestroyed) return;
        if (isBlank(this.rule.parent) && this.showParentLink) {
          this.args.model.parent = field;
        }
      });
    },
  );

  get parentValue(): string {
    return this.rule.parent ?? '';
  }

  @action
  setParent(value: string) {
    this.args.model.parent = isBlank(value) ? undefined : value.trim();
  }

  // Name (spec D12)

  get nameValue(): string {
    return this.rule.name ?? '';
  }

  @action
  setName(value: string) {
    this.args.model.name = isBlank(value) ? undefined : value;
  }

  // Child routes

  // A redirect resolves no card, so it can't have child routes.
  private get canHaveChildren(): boolean {
    return this.kind !== 'redirect';
  }

  private get childRules(): RoutingRuleField[] {
    return this.rule.routes ?? [];
  }

  @action
  setChildren(rules: RoutingRuleField[]) {
    this.args.model.routes = rules;
  }

  // A child of a dynamic route is dynamic too: a fixed route can't be
  // under one. So it starts as a field match.
  @action
  createChild(): RoutingRuleField {
    let RuleClass = this.rule.constructor as typeof RoutingRuleField;
    return isDynamicCardKind(this.kind)
      ? new RuleClass({ path: '/', match: {} })
      : new RuleClass({ path: '/' });
  }

  // The chooser for a fixed route's card is locked to the realm the config
  // belongs to.
  get consumingRealm(): URL | undefined {
    return this.routesEditor?.realmURL ?? this.rule[realmURL];
  }

  <template>
    <div
      class='route {{this.statusState}}'
      data-test-routing-rule-edit
      data-test-route={{this.entry.label}}
      {{this.writeInferredParent this.inferredParentField}}
    >
      <header class='route-header'>
        {{#if this.entry}}
          <span class='order-number' data-test-route-number>
            {{this.entry.label}}
          </span>
        {{/if}}
        <code class='full-path' data-test-route-full-path>
          {{~#each this.fullPathParts as |part|~}}
            {{~#if part.isParam~}}
              <span class='param'>{{part.text}}</span>
            {{~else~}}
              {{part.text}}
            {{~/if~}}
          {{~/each~}}
        </code>
        <span class='form-chip' data-test-route-form>{{this.kindLabel}}</span>
        {{#if this.statusLabel}}
          <span
            class='status-chip {{this.statusState}}'
            data-test-route-status={{this.statusState}}
          >{{this.statusLabel}}</span>
        {{/if}}
      </header>
      {{#if this.notes.length}}
        <ul class='order-notes'>
          {{#each this.notes as |note|}}
            <li data-test-route-order-note>{{note}}</li>
          {{/each}}
        </ul>
      {{/if}}
      <div class='route-body'>
        <div class='kind-toggle' data-test-routing-rule-kind>
          {{! RadioInput names the group after itself when @name is absent,
              which is what keeps each route's radios independent. }}
          <RadioInput
            @items={{this.kindItems}}
            @groupDescription='Route form'
            @checkedId={{this.kind}}
            @spacing='compact'
            @hideBorder={{true}}
            @disabled={{this.readOnly}}
            as |item|
          >
            <item.component @onChange={{fn this.setKind item.data.id}}>
              {{item.data.text}}
            </item.component>
          </RadioInput>
        </div>
        <div class='row'>
          <div class='path-cell'>
            <BoxelInputGroup
              @value={{this.pathInputValue}}
              @onInput={{this.setPathFromInput}}
              @disabled={{this.readOnly}}
              @placeholder={{if this.isPatternPath 'posts/:slug'}}
              {{ignoredByPasswordManagers}}
              data-test-path-input
            >
              <:before as |Accessories|>
                <Accessories.Text>{{this.pathPrefix}}</Accessories.Text>
              </:before>
            </BoxelInputGroup>
          </div>
          <span class='arrow' aria-hidden='true'>→</span>
          {{#if (eq this.kind 'redirect')}}
            <div class='redirect-cell'>
              <BoxelInput
                @value={{this.redirectToValue}}
                @onInput={{this.setRedirectTo}}
                @placeholder='/path, /p/:id or https://example.com/page'
                @disabled={{this.readOnly}}
                {{ignoredByPasswordManagers}}
                data-test-redirect-input
              />
              <div class='status-code-cell'>
                <BoxelSelect
                  @options={{this.statusCodeOptions}}
                  @selected={{this.selectedStatusCode}}
                  @onChange={{this.setStatusCode}}
                  @disabled={{this.readOnly}}
                  data-test-status-code-select
                  as |code|
                >
                  {{this.statusCodeLabel code}}
                </BoxelSelect>
              </div>
            </div>
          {{else if (eq this.kind 'card-id')}}
            <div class='form-grid'>
              <label class='form-label' for='{{this.guid}}-card'>Card id</label>
              <div class='form-value'>
                <BoxelInput
                  @id='{{this.guid}}-card'
                  @value={{this.cardValue}}
                  @onInput={{this.setCard}}
                  @placeholder='./Post/:id'
                  @disabled={{this.readOnly}}
                  {{ignoredByPasswordManagers}}
                  data-test-route-card-input
                />
                <span class='hint'>The path's :names fill this card id, and the
                  card is loaded by its id.</span>
              </div>
              <span class='form-label'>Alias</span>
              <label class='checkbox-row'>
                <input
                  type='checkbox'
                  checked={{this.isAlias}}
                  disabled={{this.readOnly}}
                  {{on 'change' this.toggleAlias}}
                  data-test-route-alias
                />
                Answer 301 with the card's address.
              </label>
            </div>
          {{else if (eq this.kind 'field-match')}}
            <div class='form-grid'>
              <label class='form-label' for='{{this.guid}}-type'>Card type</label>
              <div class='form-value'>
                <BoxelInput
                  @id='{{this.guid}}-type'
                  @value={{this.typeText}}
                  @onInput={{this.setTypeText}}
                  @placeholder='./site/Post'
                  @disabled={{this.readOnly}}
                  list={{this.typeListId}}
                  {{ignoredByPasswordManagers}}
                  data-test-route-type-input
                />
                <datalist id={{this.typeListId}}>
                  {{#each this.realmTypeOptions as |typeOption|}}
                    <option
                      value={{typeOption.value}}
                    >{{typeOption.label}}</option>
                  {{/each}}
                </datalist>
                {{#if this.typeHint}}
                  <span class='hint' data-test-route-type-hint>
                    {{this.typeHint}}
                  </span>
                {{/if}}
              </div>
              <span class='form-label'>Match</span>
              <div class='form-value match-rows'>
                {{#each this.matchRows as |row|}}
                  <div class='match-row' data-test-route-match={{row.param}}>
                    <code class='param'>:{{row.param}}</code>
                    <span class='equals' aria-hidden='true'>=</span>
                    <BoxelInput
                      @value={{row.field}}
                      @onInput={{fn this.setMatchField row.param}}
                      @placeholder='slug'
                      @disabled={{this.readOnly}}
                      list={{this.fieldListId}}
                      aria-label='Field that :{{row.param}} matches'
                      {{ignoredByPasswordManagers}}
                      data-test-route-match-field={{row.param}}
                    />
                  </div>
                {{else}}
                  <span class='hint' data-test-route-match-empty>
                    Add a :name segment to the path, such as /posts/:slug.
                  </span>
                {{/each}}
                <datalist id={{this.fieldListId}}>
                  {{#each this.matchFieldOptions as |name|}}
                    <option value={{name}}></option>
                  {{/each}}
                </datalist>
              </div>
              <label class='form-label' for='{{this.guid}}-where'>Where</label>
              <div class='form-value'>
                <BoxelInput
                  @id='{{this.guid}}-where'
                  @type='textarea'
                  @value={{this.whereText}}
                  @onInput={{this.setWhereText}}
                  @placeholder={{this.wherePlaceholder}}
                  @disabled={{this.readOnly}}
                  class='where-input'
                  data-test-route-where-input
                />
                {{#if this.whereStatus}}
                  <span
                    class='hint {{if this.whereStatus.ok "ok" "bad"}}'
                    data-test-route-where-status={{if
                      this.whereStatus.ok
                      'ok'
                      'bad'
                    }}
                  >{{this.whereStatus.message}}</span>
                {{else}}
                  <span class='hint'>Optional. Only the cards that pass this
                    filter get the route.</span>
                {{/if}}
              </div>
              <span class='form-label'>Alias</span>
              <label class='checkbox-row'>
                <input
                  type='checkbox'
                  checked={{this.isAlias}}
                  disabled={{this.readOnly}}
                  {{on 'change' this.toggleAlias}}
                  data-test-route-alias
                />
                Answer 301 with the card's address.
              </label>
            </div>
          {{else}}
            <div class='instance-cell'>
              <@fields.instance
                @lockConsumingRealm={{true}}
                @consumingRealm={{this.consumingRealm}}
              />
            </div>
          {{/if}}
        </div>
        {{#if this.showParentLink}}
          <div class='form-grid parent-link' data-test-route-parent>
            <label class='form-label' for='{{this.guid}}-parent'>Parent link</label>
            <div class='form-value'>
              <BoxelInput
                @id='{{this.guid}}-parent'
                @value={{this.parentValue}}
                @onInput={{this.setParent}}
                @placeholder='category'
                @disabled={{this.readOnly}}
                list={{this.parentListId}}
                {{ignoredByPasswordManagers}}
                data-test-route-parent-input
              />
              <datalist id={{this.parentListId}}>
                {{#each this.parentLinkCandidates as |candidate|}}
                  <option value={{candidate.field}}></option>
                {{/each}}
              </datalist>
              <span class='hint'>{{this.parentLinkHint}}
                The link is saved in the route, so a later change to the card
                types cannot change what the route means.</span>
            </div>
          </div>
        {{/if}}
        <div class='form-grid'>
          <label class='form-label' for='{{this.guid}}-name'>Name</label>
          <div class='form-value name-value'>
            <BoxelInput
              @id='{{this.guid}}-name'
              @value={{this.nameValue}}
              @onInput={{this.setName}}
              @placeholder='Optional, such as home'
              @disabled={{this.readOnly}}
              {{ignoredByPasswordManagers}}
              data-test-route-name-input
            />
          </div>
        </div>
        {{#if this.pathWarning}}
          <div class='path-warning' role='status' data-test-path-warning>
            {{this.pathWarning}}
          </div>
        {{/if}}
        {{#if this.redirectWarning}}
          <div class='path-warning' role='status' data-test-redirect-warning>
            {{this.redirectWarning}}
          </div>
        {{/if}}
        {{#if this.routeWarnings.length}}
          <ul class='route-warnings' role='status'>
            {{#each this.routeWarnings as |warning|}}
              <li
                class='route-warning {{if warning.dropped "dropped"}}'
                data-test-route-warning={{warning.code}}
              >
                {{if warning.dropped 'Not served: '}}{{warning.message}}
              </li>
            {{/each}}
          </ul>
        {{/if}}
      </div>
      {{#if this.canHaveChildren}}
        <div class='children' data-test-child-routes>
          {{#if this.childRules.length}}
            <span class='children-label'>Child routes of
              <code>{{this.fullPath}}</code></span>
          {{/if}}
          <RouteList
            @items={{@fields.routes}}
            @rules={{this.childRules}}
            @onChange={{this.setChildren}}
            @createRule={{this.createChild}}
            @addLabel='Add child route'
          />
        </div>
      {{/if}}
    </div>
    <style scoped>
      .route {
        border: 1px solid var(--border, var(--boxel-300));
        border-radius: var(--boxel-border-radius);
        background-color: var(--background, var(--boxel-light));
      }
      .route.dropped {
        border-color: var(--destructive, var(--boxel-danger));
      }
      .route-header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xxs) var(--boxel-sp-xs);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-bottom: 1px solid var(--border, var(--boxel-200));
      }
      .order-number {
        font: 500 var(--boxel-font-xs);
        font-family: var(--boxel-font-family-mono, monospace);
        background-color: var(--foreground, var(--boxel-dark));
        color: var(--background, var(--boxel-light));
        border-radius: var(--boxel-border-radius-xs);
        padding: 0 var(--boxel-sp-xxs);
      }
      .full-path {
        font-family: var(--boxel-font-family-mono, monospace);
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        overflow-wrap: anywhere;
      }
      .param {
        color: var(--foreground, var(--boxel-dark));
        background-color: color-mix(
          in oklch,
          var(--boxel-highlight) 35%,
          transparent
        );
        border-radius: 3px;
        padding: 0 2px;
        font-family: var(--boxel-font-family-mono, monospace);
      }
      .form-chip,
      .status-chip {
        border-radius: 999px;
        padding: 0 var(--boxel-sp-xs);
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
        white-space: nowrap;
      }
      .form-chip {
        border: 1px solid var(--border, var(--boxel-300));
      }
      .status-chip.served {
        background: color-mix(
          in oklch,
          var(--success, var(--boxel-success-200)) 18%,
          transparent
        );
        color: var(--success-ink, var(--boxel-success-300));
      }
      .status-chip.warned {
        background: color-mix(
          in oklch,
          var(--warning, var(--boxel-warning-100)) 25%,
          transparent
        );
        color: var(--warning-ink, var(--foreground));
      }
      .status-chip.dropped {
        background: color-mix(
          in oklch,
          var(--destructive, var(--boxel-danger)) 12%,
          transparent
        );
        color: var(--destructive-ink, var(--boxel-danger));
      }
      .status-chip.checking {
        background: var(--muted, var(--boxel-100));
        color: var(--muted-foreground, var(--boxel-450));
      }
      .order-notes {
        list-style: none;
        margin: 0;
        padding: var(--boxel-sp-xxs) var(--boxel-sp-sm) 0;
        display: grid;
        gap: var(--boxel-sp-5xs);
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        color: var(--muted-foreground, var(--boxel-450));
      }
      .route-body {
        display: grid;
        gap: var(--boxel-sp-xs);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm) var(--boxel-sp-sm);
      }
      .row {
        display: grid;
        grid-template-columns: minmax(8rem, 14rem) auto minmax(0, 1fr);
        align-items: start;
        gap: var(--boxel-sp-sm);
      }
      .arrow {
        color: var(--boxel-450);
        font-size: var(--boxel-font-size);
        user-select: none;
        padding-top: var(--boxel-sp-xxs);
      }
      /* The fixed accessory holds the "/" (or the parent's path) in front of
         the editable text. It is set in the same mono face so the two read as
         one path. */
      .path-cell :deep(.text-accessory) {
        padding-right: 0;
        font-family: var(--boxel-font-family-mono, monospace);
        max-width: 12rem;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .path-cell :deep(.form-control) {
        padding-left: var(--boxel-sp-xxs);
      }
      .path-cell :deep(input) {
        font-family: var(--boxel-font-family-mono, monospace);
      }
      .instance-cell {
        min-width: 0;
      }
      /* The status picker stacks below the target input: side by side, their
         combined minimum width overflows a narrow stack item. */
      .redirect-cell {
        display: grid;
        gap: var(--boxel-sp-xxs);
        min-width: 0;
      }
      .redirect-cell :deep(input) {
        font-family: var(--boxel-font-family-mono, monospace);
        min-width: 0;
      }
      .status-code-cell {
        justify-self: start;
        min-width: 9rem;
        max-width: 100%;
      }
      .form-grid {
        display: grid;
        grid-template-columns: 6.5rem minmax(0, 1fr);
        gap: var(--boxel-sp-xxs) var(--boxel-sp-xs);
        align-items: start;
        min-width: 0;
      }
      .form-label {
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
        color: var(--muted-foreground, var(--boxel-450));
        padding-top: var(--boxel-sp-xxs);
      }
      .form-value {
        display: grid;
        gap: var(--boxel-sp-5xs);
        min-width: 0;
      }
      .form-value :deep(input),
      .form-value :deep(textarea) {
        font-family: var(--boxel-font-family-mono, monospace);
        min-width: 0;
      }
      .name-value {
        max-width: 18rem;
      }
      .where-input :deep(textarea),
      :deep(.where-input) {
        min-height: 4.5rem;
      }
      .match-rows {
        gap: var(--boxel-sp-xxs);
      }
      .match-row {
        display: grid;
        grid-template-columns: auto auto minmax(0, 1fr);
        align-items: center;
        gap: var(--boxel-sp-xxs);
      }
      .equals {
        color: var(--boxel-450);
      }
      .checkbox-row {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xxs);
        font-size: var(--boxel-font-size-sm);
        padding-top: var(--boxel-sp-5xs);
      }
      .hint {
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        color: var(--muted-foreground, var(--boxel-450));
        padding-left: var(--boxel-sp-xxs);
      }
      .hint.ok {
        color: var(--success-ink, var(--boxel-success-300));
      }
      .hint.bad {
        color: var(--destructive-ink, var(--boxel-danger));
      }
      .path-warning {
        font-size: var(--boxel-font-size-xs);
        color: var(--warning-ink, var(--foreground));
        padding-left: var(--boxel-sp-xxs);
      }
      .route-warnings {
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        gap: var(--boxel-sp-5xs);
      }
      .route-warning {
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        border-radius: var(--boxel-border-radius-sm);
        padding: var(--boxel-sp-xxs) var(--boxel-sp-xs);
        background: color-mix(
          in oklch,
          var(--warning, var(--boxel-warning-100)) 25%,
          transparent
        );
        color: var(--warning-ink, var(--foreground));
      }
      .route-warning.dropped {
        background: color-mix(
          in oklch,
          var(--destructive, var(--boxel-danger)) 12%,
          transparent
        );
        color: var(--destructive-ink, var(--boxel-danger));
      }
      .children {
        display: grid;
        gap: var(--boxel-sp-xs);
        border-top: 1px dashed var(--border, var(--boxel-300));
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm) var(--boxel-sp-sm)
          var(--boxel-sp);
        background: linear-gradient(
          90deg,
          var(--muted, var(--boxel-100)) 0 3px,
          transparent 3px
        );
      }
      .children-label {
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
        color: var(--muted-foreground, var(--boxel-450));
      }
      .children-label code {
        font-family: var(--boxel-font-family-mono, monospace);
      }
      @container (max-width: 520px) {
        .row {
          grid-template-columns: minmax(0, 1fr);
        }
        .arrow {
          display: none;
        }
      }
    </style>
  </template>
}

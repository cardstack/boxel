import Service, { service } from '@ember/service';
import { waitForPromise } from '@ember/test-waiters';

import { TrackedMap } from 'tracked-built-ins';

import type { MenuItemOptions } from '@cardstack/boxel-ui/helpers';

import {
  getMenuItems,
  isFileDefInstance,
  logger,
  ri,
  rri,
  type RealmIdentifier,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';
import type { Loader } from '@cardstack/runtime-common/loader';

import type LoaderService from './loader-service';
import type NetworkService from './network';
import type RealmService from './realm';
import type {
  CardDef,
  FileDef,
  GetMenuItemParams,
} from '@cardstack/base/card-api';
import type { RealmExtension } from '@cardstack/base/realm-extension';

const log = logger('realm-extensions');

type LoadedExtension =
  | { state: 'loaded'; extension: RealmExtension }
  | { state: 'failed' };

// Loads the extensions a realm lists in its `realm.json` and asks them for
// what they add to the realm's cards and files (ADR 050).
export default class RealmExtensionsService extends Service {
  @service declare private loaderService: LoaderService;
  @service declare private network: NetworkService;
  @service declare private realm: RealmService;

  // Keyed by loader: a code change replaces the loader, and an extension
  // loaded by the old one must not answer for the new one.
  private loaded = new WeakMap<Loader, TrackedMap<string, LoadedExtension>>();
  private loading = new WeakMap<Loader, Set<string>>();
  // Menus rebuild on every render, so each problem is logged once per loader.
  private warned = new WeakMap<Loader, Set<string>>();

  // The menu for a card or file instance: its own items, then the items its
  // realm's extensions provide, placed before the first dangerous item so
  // Delete stays last.
  menuItems(
    instance: CardDef | FileDef,
    params: GetMenuItemParams,
  ): MenuItemOptions[] {
    let own = instance[getMenuItems]?.(params) ?? [];
    let extensionItems = this.extensionMenuItems(instance, params);
    if (extensionItems.length === 0) {
      return own;
    }
    let firstDangerous = own.findIndex((item) => item.dangerous);
    if (firstDangerous === -1) {
      return [...own, ...extensionItems];
    }
    return [
      ...own.slice(0, firstDangerous),
      ...extensionItems,
      ...own.slice(firstDangerous),
    ];
  }

  // Never throws: a menu must render whatever its realm's extensions do.
  private extensionMenuItems(
    instance: CardDef | FileDef,
    params: GetMenuItemParams,
  ): MenuItemOptions[] {
    // A new card that hasn't been saved belongs to no realm yet.
    if (!instance.id) {
      return [];
    }
    let isFile = isFileDefInstance(instance);
    let realm: RealmIdentifier;
    let refs: ResolvedCodeRef[] | null | undefined;
    try {
      refs = this.realm.info(instance.id).realmExtensionModules;
      if (!refs?.length) {
        return [];
      }
      let realmKey = this.realm.realmOf(rri(instance.id));
      if (!realmKey) {
        return [];
      }
      realm = ri(this.network.virtualNetwork.unresolveURL(realmKey));
    } catch (error) {
      log.warn(
        `could not find the realm extensions for ${instance.id}: ${error}`,
      );
      return [];
    }
    let hookName: keyof RealmExtension = isFile
      ? 'provideFileMenuItems'
      : 'provideMenuItems';
    let items: MenuItemOptions[] = [];
    for (let ref of refs) {
      let extension = this.extensionFor(ref);
      let name = `${ref.module}#${ref.name}`;
      // One broken extension costs only its own items, whether its hook, its
      // result or the list it returns throws.
      try {
        if (!extension?.[hookName]) {
          continue;
        }
        let result: unknown = isFile
          ? extension.provideFileMenuItems!(instance as FileDef, {
              ...params,
              realm,
            })
          : extension.provideMenuItems!(instance as CardDef, {
              ...params,
              realm,
            });
        if (!Array.isArray(result)) {
          this.warnOnce(
            `realm extension ${name} returned ${typeof result} from ${hookName} rather than a list of menu items`,
          );
          continue;
        }
        let extensionItems: MenuItemOptions[] = [];
        for (let entry of result) {
          let item: MenuItemOptions | undefined;
          try {
            item = toMenuItem(entry);
          } catch (error) {
            this.warnOnce(
              `ignoring an entry from realm extension ${name}'s ${hookName} whose fields threw when read: ${error}`,
            );
            continue;
          }
          if (item) {
            extensionItems.push(item);
          } else {
            this.warnOnce(
              `ignoring an entry from realm extension ${name}'s ${hookName} that is not a menu item with a string label and a function action`,
            );
          }
        }
        items.push(...extensionItems);
      } catch (error) {
        this.warnOnce(
          `realm extension ${name} failed in ${hookName}: ${error}`,
        );
      }
    }
    return items;
  }

  private warnOnce(message: string) {
    let loader = this.loaderService.loader;
    let warned = this.warned.get(loader);
    if (!warned) {
      warned = new Set();
      this.warned.set(loader, warned);
    }
    if (!warned.has(message)) {
      warned.add(message);
      log.warn(message);
    }
  }

  // The extension `ref` names, once its module has loaded. Until then this
  // starts the load and answers undefined; the tracked map re-runs the caller
  // when the load settles.
  private extensionFor(ref: ResolvedCodeRef): RealmExtension | undefined {
    let loader = this.loaderService.loader;
    let loaded = this.loaded.get(loader);
    if (!loaded) {
      loaded = new TrackedMap();
      this.loaded.set(loader, loaded);
    }
    let key = `${ref.module}#${ref.name}`;
    let entry = loaded.get(key);
    if (entry) {
      return entry.state === 'loaded' ? entry.extension : undefined;
    }
    let loading = this.loading.get(loader);
    if (!loading) {
      loading = new Set();
      this.loading.set(loader, loading);
    }
    if (!loading.has(key)) {
      loading.add(key);
      waitForPromise(this.load(loader, ref, loaded, key));
    }
    return undefined;
  }

  private async load(
    loader: Loader,
    ref: ResolvedCodeRef,
    loaded: TrackedMap<string, LoadedExtension>,
    key: string,
  ): Promise<void> {
    try {
      let module = await loader.import<Record<string, unknown>>(ref.module);
      let extension = module[ref.name];
      if (isRealmExtension(extension)) {
        loaded.set(key, { state: 'loaded', extension });
      } else {
        log.warn(
          `${ref.module}#${ref.name} is listed as a realm extension but provides no extension hooks`,
        );
        loaded.set(key, { state: 'failed' });
      }
    } catch (error) {
      log.warn(
        `failed to load realm extension ${ref.module}#${ref.name}: ${error}`,
      );
      loaded.set(key, { state: 'failed' });
    }
  }
}

function isRealmExtension(value: unknown): value is RealmExtension {
  return (
    (typeof value === 'function' ||
      (typeof value === 'object' && value !== null)) &&
    (typeof (value as RealmExtension).provideMenuItems === 'function' ||
      typeof (value as RealmExtension).provideFileMenuItems === 'function')
  );
}

// An extension's menu item, rebuilt from only the fields whose JavaScript type
// is the one the menu expects. That keeps out a mistake such as a string
// `icon`, though an `icon` that is some other function or object still gets
// through. Undefined unless it has a string label and a function action.
function toMenuItem(value: unknown): MenuItemOptions | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  // Each field is read once, so a getter can't pass the check with one value
  // and hand the menu another.
  let source = value as Record<string, unknown>;
  let label = source.label;
  let action = source.action;
  if (typeof label !== 'string' || typeof action !== 'function') {
    return undefined;
  }
  let item: MenuItemOptions = {
    label,
    action: action as MenuItemOptions['action'],
  };
  for (let key of Object.keys(MENU_ITEM_FIELDS) as OptionalMenuItemField[]) {
    copyField(item, key, source[key]);
  }
  return item;
}

type OptionalMenuItemField = Exclude<keyof MenuItemOptions, 'label' | 'action'>;

// The value of each optional field to keep, or undefined to drop it. Typed
// against MenuItemOptions, so a field added there fails the typecheck until it
// has an entry here.
const MENU_ITEM_FIELDS: {
  [K in OptionalMenuItemField]: (value: unknown) => MenuItemOptions[K];
} = {
  checked: asBoolean,
  dangerous: asBoolean,
  disabled: asBoolean,
  header: asBoolean,
  inactive: asBoolean,
  iconURL: asString,
  id: asString,
  postscript: asString,
  subtext: asString,
  icon: (value) =>
    isComponent(value) ? (value as MenuItemOptions['icon']) : undefined,
  subtextComponent: (value) =>
    isComponent(value)
      ? (value as MenuItemOptions['subtextComponent'])
      : undefined,
  tags: asStringList,
};

function copyField<K extends OptionalMenuItemField>(
  item: MenuItemOptions,
  key: K,
  value: unknown,
) {
  let kept = MENU_ITEM_FIELDS[key](value);
  if (kept !== undefined) {
    item[key] = kept;
  }
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// Checks a copy, so a list changed after the check can't reach the menu.
function asStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  let list = [...value];
  return list.every((entry) => typeof entry === 'string') ? list : undefined;
}

// A template-only component is an object, a class component a function.
function isComponent(value: unknown): boolean {
  return (
    typeof value === 'function' || (typeof value === 'object' && value !== null)
  );
}

declare module '@ember/service' {
  interface Registry {
    'realm-extensions': RealmExtensionsService;
  }
}

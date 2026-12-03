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
    let items: MenuItemOptions[] = [];
    for (let ref of refs) {
      let extension = this.extensionFor(ref);
      let hookName: keyof RealmExtension = isFile
        ? 'provideFileMenuItems'
        : 'provideMenuItems';
      if (!extension?.[hookName]) {
        continue;
      }
      let name = `${ref.module}#${ref.name}`;
      let result: unknown;
      try {
        result = isFile
          ? extension.provideFileMenuItems!(instance as FileDef, {
              ...params,
              realm,
            })
          : extension.provideMenuItems!(instance as CardDef, {
              ...params,
              realm,
            });
      } catch (error) {
        // One broken extension costs only its own items.
        this.warnOnce(
          `realm extension ${name} failed in ${hookName}: ${error}`,
        );
        continue;
      }
      if (!Array.isArray(result)) {
        this.warnOnce(
          `realm extension ${name} returned ${typeof result} from ${hookName} rather than a list of menu items`,
        );
        continue;
      }
      for (let entry of result) {
        if (isMenuItem(entry)) {
          items.push(entry);
        } else {
          this.warnOnce(
            `ignoring an entry from realm extension ${name}'s ${hookName} that is not a menu item with a string label and a function action`,
          );
        }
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

function isMenuItem(value: unknown): value is MenuItemOptions {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as MenuItemOptions).label === 'string' &&
    typeof (value as MenuItemOptions).action === 'function'
  );
}

declare module '@ember/service' {
  interface Registry {
    'realm-extensions': RealmExtensionsService;
  }
}

import { service } from '@ember/service';

import { TrackedSet } from 'tracked-built-ins';

import {
  isCardInstance,
  type PatchData,
  type CardErrorJSONAPI,
} from '@cardstack/runtime-common';

import type CardService from '@cardstack/host/services/card-service';
import StoreService from '@cardstack/host/services/store';

import type { BaseDef, CardDef } from '@cardstack/base/card-api';

// The kernel store's switches. Each is a named setting of the kernel rather
// than an assumption about where it runs, so another user of the kernel (Host
// Mode first) can set them differently. The defaults are the widget's.
export interface KernelStoreSettings {
  // Save a card's own changes as they happen.
  autosave: boolean;
  // Send writes to realms at all. When false, `add`, `patch`, `save` and
  // `delete` never send a request, and a card's changes stay in memory,
  // marked unsaved.
  persistence: boolean;
  // Listen for the realm events that reload a card when its realm re-indexes
  // it.
  liveRealmEvents: boolean;
  // Resolve query-backed relationships as their owner deserializes.
  queryFields: boolean;
}

export const widgetKernelStoreSettings: Readonly<KernelStoreSettings> =
  Object.freeze({
    autosave: false,
    persistence: false,
    liveRealmEvents: false,
    queryFields: true,
  });

export const KERNEL_DIRTY_EVENT = 'boxel-kernel-dirty';

export interface KernelDirtyEventDetail {
  card: string;
}

export default class KernelStore extends StoreService {
  @service('card-service') declare private kernelCardService: CardService;

  settings: KernelStoreSettings = { ...widgetKernelStoreSettings };

  // Cards changed in memory since they were loaded, by id.
  readonly unsaved = new TrackedSet<string>();

  protected override renderContextBlocksPersistence() {
    return !this.settings.persistence;
  }

  protected override autoSaves() {
    return this.settings.persistence && this.settings.autosave;
  }

  protected override subscribesToRealmEvents() {
    return this.settings.liveRealmEvents;
  }

  protected override resolvesQueryFieldsEagerly() {
    return this.settings.queryFields;
  }

  // A card's timers run as they do in the app: the kernel renders live, not
  // a one-shot capture.
  protected override stubsRenderTimers() {
    return false;
  }

  override async patch(
    id: string,
    patch: PatchData,
    opts?: {
      doNotPersist?: true;
      doNotWaitForPersist?: true;
      clientRequestId?: string;
    },
  ): Promise<CardDef | CardErrorJSONAPI | undefined> {
    if (this.settings.persistence) {
      return await super.patch(id, patch, opts);
    }
    // eslint-disable-next-line ember/classic-decorator-no-classic-methods
    let instance = await this.get(id);
    if (!instance || !isCardInstance(instance)) {
      return;
    }
    await this.applyPatch(instance, patch);
    this.markUnsaved(instance);
    return instance;
  }

  override save(id: string) {
    if (this.settings.persistence) {
      super.save(id);
    }
  }

  override async delete(
    id: string,
    opts?: Parameters<StoreService['delete']>[1],
  ): Promise<void> {
    if (this.settings.persistence) {
      return await super.delete(id, opts);
    }
    throw new Error(`The kernel does not delete cards (${id})`);
  }

  // Marks the card unsaved whenever it changes itself, through a field it
  // sets or a template's edit. Autosave's subscription is off wherever
  // persistence is, so the kernel subscribes to the cards it shows. Returns
  // the unsubscribe.
  async watch(card: CardDef): Promise<() => void> {
    let api = await this.kernelCardService.getAPI();
    let onChange = (instance: BaseDef, fieldName: string) => {
      if (fieldName !== 'id' && isCardInstance(instance)) {
        this.markUnsaved(instance);
      }
    };
    api.subscribeToChanges(card, onChange);
    return () => api.unsubscribeFromChanges(card, onChange);
  }

  isUnsaved(card: CardDef): boolean {
    return this.unsaved.has(card.id);
  }

  // Fires `boxel-kernel-dirty` on `document` each time a card changes, so the
  // bridge learns of every change whatever format the card is in.
  private markUnsaved(card: CardDef) {
    this.unsaved.add(card.id);
    document.dispatchEvent(
      new CustomEvent<KernelDirtyEventDetail>(KERNEL_DIRTY_EVENT, {
        detail: { card: card.id },
      }),
    );
  }
}

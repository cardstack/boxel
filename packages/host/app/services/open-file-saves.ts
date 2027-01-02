import type Owner from '@ember/owner';
import { schedule } from '@ember/runloop';
import Service, { service } from '@ember/service';

import { TrackedMap } from 'tracked-built-ins';

import {
  decodedLastSegmentOfIdentifier,
  SupportedMimeType,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';

import type ActionFailuresService from './action-failures';
import type CardService from './card-service';
import type { SaveSourceOptions, SaveType } from './card-service';
import type NetworkService from './network';
import type OperatorModeStateService from './operator-mode-state-service';
import type SessionService from './session';

// The version of a file that a loaded text is based on. One object is shared
// by everything saving edits of that text, and each save moves it on to the
// version it stored. Without an `etag` a save is unconditional.
export interface FileVersion {
  etag: string | undefined;
}

// A save the realm refused because the file no longer holds the version the
// saved text was based on.
export class SourceChangedError extends Error {
  readonly status = 412;

  constructor(id: RealmResourceIdentifier) {
    super(`${id} changed after it was opened, so it was not saved`);
    this.name = 'SourceChangedError';
  }
}

interface SaveOptions extends Omit<SaveSourceOptions, 'ifMatch'> {
  saveType?: SaveType;
  // Saves over whatever the file holds now, ending a refusal.
  overwrite?: boolean;
  // Runs once the save lands, before a refusal it ends is forgotten, so an
  // editor goes straight from the kept text to the saved one.
  onSaved?: (response: Response) => void;
}

// An editor showing a file.
interface FileEditor {
  // Forgets an edit not yet sent to be saved.
  dropUnsavedEdit(): void;
}

// Saves the files people edit in code mode. It outlives the editor, so a save
// made as a file closes still follows the ones before it, and text the realm
// refused is kept until its author decides what to do with it.
export default class OpenFileSavesService extends Service {
  @service declare private actionFailures: ActionFailuresService;
  @service declare private cardService: CardService;
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private session: SessionService;

  // The last save queued for each file. It settles when that save does, and
  // never rejects.
  private lastSaves = new Map<RealmResourceIdentifier, Promise<void>>();
  // The text of each file whose save was refused, by the file's identifier.
  private refusedTexts = new TrackedMap<RealmResourceIdentifier, string>();
  // The editor showing each file.
  private editors = new Map<RealmResourceIdentifier, FileEditor>();

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
    window.addEventListener('beforeunload', this.confirmUnload);
  }

  willDestroy() {
    super.willDestroy();
    window.removeEventListener('beforeunload', this.confirmUnload);
  }

  // Refused text is kept only in memory, so the browser asks before the page
  // goes away with it.
  private confirmUnload = (event: BeforeUnloadEvent) => {
    if (this.refusedTexts.size > 0) {
      event.preventDefault();
    }
  };

  resetState() {
    this.lastSaves.clear();
    this.refusedTexts.clear();
  }

  lastSave(id: RealmResourceIdentifier): Promise<void> | undefined {
    return this.lastSaves.get(id);
  }

  refusedText(id: RealmResourceIdentifier): string | undefined {
    return this.refusedTexts.get(id);
  }

  keepRefusedText(id: RealmResourceIdentifier, content: string) {
    this.refusedTexts.set(id, content);
  }

  // Ends a refusal without saving the text, and offers to bring the text back.
  // `isDeleted` says the file is gone, rather than replaced by a newer version.
  // `onRestored` runs once the text is refused text again.
  discardRefusedText(
    id: RealmResourceIdentifier,
    isDeleted: boolean,
    onRestored: () => void,
  ) {
    let content = this.refusedTexts.get(id);
    if (content === undefined) {
      return;
    }
    this.refusedTexts.delete(id);
    let name = decodedLastSegmentOfIdentifier(id);
    this.actionFailures.toasts.show({
      id: restoreToastId(id),
      title: `Boxel discarded your edits to ${name}`,
      message: isDeleted
        ? `${name} no longer exists, and you chose to discard your edits.`
        : `${name} changed after you opened the file, and you chose to load the newer version.`,
      // The toast holds the only copy of the edits, so it stays until dismissed.
      duration: 0,
      actionLabel: 'Restore edits',
      onAction: () => void this.restore(id, content, onRestored),
    });
  }

  private async restore(
    id: RealmResourceIdentifier,
    content: string,
    onRestored: () => void,
  ) {
    // A save sent after the text is back would be refused, and its text kept
    // instead.
    this.editors.get(id)?.dropUnsavedEdit();
    await this.lastSaves.get(id);
    this.refusedTexts.set(id, content);
    onRestored();
    await this.operatorModeStateService.openFileInCodeMode(id);
  }

  // Saves of one file run one at a time, in order, so each names the version
  // the one before it stored.
  save(
    id: RealmResourceIdentifier,
    content: string,
    version: FileVersion,
    opts: SaveOptions = {},
  ): Promise<void> {
    let saving = (this.lastSaves.get(id) ?? Promise.resolve()).then(() =>
      this.send(id, content, version, opts),
    );
    this.lastSaves.set(
      id,
      saving.catch(() => undefined),
    );
    return saving;
  }

  private async send(
    id: RealmResourceIdentifier,
    content: string,
    version: FileVersion,
    { saveType = 'editor', overwrite, onSaved, ...options }: SaveOptions,
  ) {
    if (this.refusedTexts.has(id) && !overwrite) {
      this.refuse(id, content);
      throw new SourceChangedError(id);
    }
    let response: Response;
    try {
      response = await this.cardService.saveSource(id, content, saveType, {
        ...options,
        ifMatch: overwrite ? undefined : version.etag,
      });
    } catch (error) {
      if (error instanceof SourceChangedError) {
        this.refuse(id, content);
      }
      throw error;
    }
    // Read before the next save is sent, so that save is checked too. When the
    // version can't be read, the older one stays: the realm then refuses the
    // next save, where a save naming no version would replace anything.
    version.etag =
      response.headers.get('etag') ??
      (await this.readVersion(id)) ??
      version.etag;
    onSaved?.(response);
    if (overwrite) {
      this.refusedTexts.delete(id);
    }
  }

  private async readVersion(
    id: RealmResourceIdentifier,
  ): Promise<string | undefined> {
    try {
      let response = await this.network.authedFetch(
        this.network.virtualNetwork.toURL(id).href,
        { method: 'HEAD', headers: { Accept: SupportedMimeType.CardSource } },
      );
      return (response.ok && response.headers.get('etag')) || undefined;
    } catch (error) {
      console.warn(`could not read the version of ${id}`, error);
      return undefined;
    }
  }

  private refuse(id: RealmResourceIdentifier, content: string) {
    this.refusedTexts.set(id, content);
    // Restoring older edits would replace these.
    this.actionFailures.toasts.dismiss(restoreToastId(id));
    if (!this.editors.has(id)) {
      this.notify(id);
    }
  }

  editorOpened(id: RealmResourceIdentifier, editor: FileEditor) {
    this.editors.set(id, editor);
    // An editor opens as it renders, after the toasts have.
    schedule('afterRender', () =>
      this.actionFailures.toasts.dismiss(toastId(id)),
    );
  }

  editorClosed(id: RealmResourceIdentifier, editor: FileEditor) {
    if (this.editors.get(id) !== editor) {
      return;
    }
    this.editors.delete(id);
    if (this.refusedTexts.has(id)) {
      this.notify(id);
    }
  }

  // With no editor showing the file, a toast says its edits aren't saved.
  private notify(id: RealmResourceIdentifier) {
    let name = decodedLastSegmentOfIdentifier(id);
    this.actionFailures.toasts.show({
      id: toastId(id),
      title: `Boxel hasn't saved your edits to ${name}`,
      message: `${name} changed after you opened the file. Boxel keeps your edits until you reload the page.`,
      tone: 'warning',
      icon: true,
      priority: 'high',
      duration: 0,
      actionLabel: 'Review edits',
      onAction: () => void this.operatorModeStateService.openFileInCodeMode(id),
    });
  }
}

const DISCARDED = 'discarded-edits:';
const REFUSED = 'refused-save:';

function restoreToastId(id: RealmResourceIdentifier) {
  return `${DISCARDED}${id}`;
}

function toastId(id: RealmResourceIdentifier) {
  return `${REFUSED}${id}`;
}

/** Whether a toast is about edits that exist nowhere but in this tab. */
export function isAboutUnsavedEdits(toastId: string): boolean {
  return toastId.startsWith(DISCARDED) || toastId.startsWith(REFUSED);
}

declare module '@ember/service' {
  interface Registry {
    'open-file-saves': OpenFileSavesService;
  }
}

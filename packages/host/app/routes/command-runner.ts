import { registerDestructor } from '@ember/destroyable';
import { getOwner, setOwner } from '@ember/owner';
import Route from '@ember/routing/route';
import type RouterService from '@ember/routing/router-service';
import { service } from '@ember/service';
import { isTesting } from '@embroider/macros';
import { tracked } from '@glimmer/tracking';

import type {
  Command,
  ToolContext,
  CommandInvocation,
  ResolvedCodeRef,
} from '@cardstack/runtime-common';
import {
  ToolContextStamp,
  getClass,
  isCardInstance,
  parseBoxelHostCommandSpecifier,
  rri,
} from '@cardstack/runtime-common';

import {
  COMMAND_REQUEST_STORAGE_KEY_PREFIX,
  COMMAND_REQUEST_TTL_MS,
} from '@cardstack/runtime-common/command-request-storage';

import { armRunEnd, takeDeliveredRunRequest } from '../lib/run-channel';
import { registerBoxelTransitionTo } from '../utils/register-boxel-transition';

import type CardService from '../services/card-service';
import type LoaderService from '../services/loader-service';
import type RealmService from '../services/realm';
import type StoreService from '../services/store';
import type { CardDef, CardDefConstructor } from '@cardstack/base/card-api';

interface StoredCommandRequest {
  command: string;
  input?: unknown;
  nonce?: string;
  createdAt?: number;
}

type GenericCommand = Command<
  CardDefConstructor | undefined,
  CardDefConstructor
>;
type GenericCommandConstructor = {
  new (context: ToolContext): GenericCommand;
};

class CommandRunState implements CommandInvocation<CardDefConstructor> {
  @tracked status: CommandInvocation<CardDefConstructor>['status'] = 'pending';
  @tracked cardResult: CardDef | null = null;
  @tracked error: Error | null = null;
  @tracked cardResultString: string | null = null;

  constructor(readonly nonce: string) {}

  get isSuccess() {
    return this.status === 'success';
  }

  get isLoading() {
    return this.status === 'pending';
  }

  get prerenderStatus(): 'ready' | 'error' | undefined {
    if (this.status === 'success') {
      return 'ready';
    }
    if (this.status === 'error') {
      return 'error';
    }
    return undefined;
  }
}

export type CommandRunnerModel = CommandRunState;

export default class CommandRunnerRoute extends Route<CommandRunnerModel> {
  @service declare router: RouterService;
  @service declare loaderService: LoaderService;
  @service declare cardService: CardService;
  @service declare realm: RealmService;
  @service declare store: StoreService;

  async beforeModel() {
    registerBoxelTransitionTo(this.router, this);
    (globalThis as any).__boxelRenderContext = true;
    // Unlike the render routes, a command is expected to write. This flag is
    // what tells the store's card-write path to mark its requests so the realm
    // indexes them deferred — the tab holds a prerender render slot until the
    // command returns, and a write that waited for indexing would wait on a
    // job needing that slot. Narrower than `__boxelRenderContext`, which host
    // tests also raise around in-browser index renders that run alongside an
    // interactive app whose saves must keep their indexed echo.
    (globalThis as any).__boxelHeadlessCommand = true;
    // `__boxelPrerenderApp` marks the app as the dedicated prerender app for
    // its whole lifetime, and blocks persistence on every store while it is
    // raised (see `renderContextBlocksPersistence`). This route is the one
    // exception: a command is expected to write, and its writes are
    // deadlock-safe through the deferred indexing `__boxelHeadlessCommand`
    // asks for. So drop the block here rather than leave it standing.
    //
    // It has to be dropped rather than merely never raised: a pool tab that
    // has served a card render carries the flag, and the pool can retag that
    // tab from its realm affinity onto the user affinity a command runs on.
    // Under the block a command's save resolves to an instance with no id,
    // which every caller reads as success.
    //
    // Deliberately not restored on teardown. The render route raises the flag
    // itself in `beforeModel`, and that hook runs before the exit hooks of
    // the route being left — so a restore of a never-raised value would lower
    // the block for the whole of the next render's model hook.
    (globalThis as any).__boxelPrerenderApp = undefined;
    registerDestructor(this, () => {
      (globalThis as any).__boxelHeadlessCommand = undefined;
      if (isTesting()) {
        (globalThis as any).__boxelRenderContext = undefined;
      }
    });
    this.realm.restoreSessionsFromStorage({ startingVisit: true });
  }

  deactivate() {
    (globalThis as any).__boxelHeadlessCommand = undefined;
    if (isTesting()) {
      (globalThis as any).__boxelRenderContext = undefined;
    }
  }

  model(params: { request_id: string; nonce: string }): CommandRunnerModel {
    let model = new CommandRunState(params.nonce);
    // An automation run's request comes through the run channel, which page
    // code can't reach; any other command's comes through localStorage.
    let delivered = takeDeliveredRunRequest(params.request_id);
    let request = delivered
      ? delivered.nonce === params.nonce
        ? validRequest(delivered.request, params.nonce)
        : undefined
      : this.#consumeStoredCommandRequest(params.request_id, params.nonce);
    let command = parseCommandParam(request?.command);
    let toolInput = parseCommandInputValue(request?.input);

    if (!command) {
      model.error = new Error('Missing, expired, or invalid command request');
      this.#answer(model, 'error');
      return model;
    }

    this.#startFromCurrentModules();
    void this.#runCommand(
      model,
      command,
      toolInput,
      delivered ? params.request_id : undefined,
    );
    return model;
  }

  // A pooled tab serves one command after another, and nothing tells it that
  // a realm's modules changed in between: render visits reset on the realm's
  // loader epoch, which commands don't carry, and no realm events reach a
  // prerender tab. A loader kept from an earlier command answers with the
  // modules it evaluated then — one whose evaluation threw stays `broken`, and
  // an edited one keeps its old code — so every command gets a fresh loader.
  // Clearing the fetch cache is what makes the reset unconditional:
  // `resetLoader` skips a reset that comes within 250 ms of the last one
  // unless it is asked to clear it.
  //
  // Every command also gets an empty store, and not only because the
  // instances it held were built from the old loader's classes. The store
  // answers a read from an instance it already holds without asking the
  // realm, and nothing else empties it in this tab, so a card an earlier
  // command loaded would hide every later write to it, even when no module
  // changed.
  //
  // This relies on the pool leasing a tab to one command at a time. Running
  // several commands in one tab at once would replace the loader under the
  // ones already running. A command that times out is the exception: the pool
  // takes its tab back without waiting for it, and only a command whose
  // sessions are held in memory loses the tab. Any other keeps running into
  // the next command on that tab, which resets the loader and store under it.
  #startFromCurrentModules() {
    this.loaderService.resetLoader({
      clearFetchCache: true,
      reason: 'command-runner: each command loads current modules',
    });
    this.store.resetCache();
  }

  get toolContext(): ToolContext {
    let result = {
      [ToolContextStamp]: true,
    } as ToolContext;
    setOwner(result, getOwner(this)!);
    return result;
  }

  async #runCommand(
    model: CommandRunState,
    command: ResolvedCodeRef,
    toolInput: Record<string, unknown> | undefined,
    // Set for a request delivered through the run channel: the tool this
    // route runs is the only one whose report of how its run ended counts.
    runRequestId: string | undefined,
  ) {
    try {
      let ToolConstructor = (await getClass(
        command,
        this.loaderService.loader,
      )) as GenericCommandConstructor | undefined;
      if (!ToolConstructor) {
        throw new Error('Command not found for provided CodeRef');
      }

      let toolInstance = new ToolConstructor(this.toolContext);
      if (runRequestId !== undefined) {
        armRunEnd(toolInstance, runRequestId);
      }
      let resultCard: CardDef | undefined;
      if (toolInput) {
        let InputType = await toolInstance.getInputType();
        let resolvedInput = InputType
          ? await this.#resolveLinkedInputs(InputType, toolInput)
          : toolInput;
        resultCard = await toolInstance.execute(resolvedInput);
      } else {
        resultCard = await toolInstance.execute();
      }

      model.cardResult = resultCard ?? null;
      let serialized = resultCard
        ? await this.cardService.serializeCard(resultCard)
        : null;
      model.cardResultString = serialized
        ? JSON.stringify(serialized, null, 2)
        : '';
      this.#answer(model, 'success');
    } catch (error) {
      console.error('Command runner failed', {
        command,
        error,
      });
      model.error = error instanceof Error ? error : new Error(String(error));
      this.#answer(model, 'error');
    }
  }

  // The status is the command's answer: the prerender server reads it from
  // the page. Sessions the tab holds in memory (an automation run's token, or
  // an OAuth app's tab tokens) go before it, so none is left in the tab once
  // it answers.
  #answer(model: CommandRunState, status: 'success' | 'error') {
    this.realm.dropInMemorySessions();
    model.status = status;
  }

  // The stored input arrives as raw JSON (e.g. from `run-command --input`), so
  // a `linksTo`/`linksToMany` field is expressed as a card ID string (or array
  // of them) rather than a card instance. `Tool.execute` assigns each value
  // straight onto its field via `new InputType(...)`, which can't turn an ID
  // into a card — so we resolve those IDs to instances here first, matching how
  // `LinksTo.deserialize` resolves a relationship through the store.
  async #resolveLinkedInputs(
    InputType: CardDefConstructor,
    toolInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let cardApi = await this.cardService.getAPI();
    let fields = cardApi.getFields(InputType, {
      usedLinksToFieldsOnly: false,
      includeComputeds: false,
    });
    let resolved: Record<string, unknown> = { ...toolInput };
    for (let [fieldName, value] of Object.entries(toolInput)) {
      let field = fields[fieldName];
      if (!field) {
        continue;
      }
      if (field.fieldType === 'linksTo' && typeof value === 'string') {
        resolved[fieldName] = await this.#resolveCardId(value, fieldName);
      } else if (
        field.fieldType === 'linksToMany' &&
        Array.isArray(value) &&
        value.every((entry) => typeof entry === 'string')
      ) {
        resolved[fieldName] = await Promise.all(
          (value as string[]).map((id) => this.#resolveCardId(id, fieldName)),
        );
      }
    }
    return resolved;
  }

  async #resolveCardId(id: string, fieldName: string): Promise<CardDef> {
    let instance = await this.store.get(id);
    if (!instance || !isCardInstance<CardDef>(instance)) {
      let detail = instance ? ` (${instance.status}: ${instance.message})` : '';
      throw new Error(
        `Could not resolve card "${id}" for input field "${fieldName}"${detail}`,
      );
    }
    return instance;
  }

  #consumeStoredCommandRequest(
    requestId: string | undefined,
    expectedNonce: string,
  ): StoredCommandRequest | undefined {
    if (typeof window === 'undefined' || !window.localStorage) {
      return undefined;
    }
    if (!requestId || typeof requestId !== 'string') {
      return undefined;
    }
    let key = `${COMMAND_REQUEST_STORAGE_KEY_PREFIX}${requestId}`;
    let raw = window.localStorage.getItem(key);
    if (!raw) {
      return undefined;
    }
    window.localStorage.removeItem(key);

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }
    return validRequest(parsed, expectedNonce);
  }
}

// The request, if it is one for the command-runner visit with
// `expectedNonce` and not past the age the host reads.
function validRequest(
  parsed: unknown,
  expectedNonce: string,
): StoredCommandRequest | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  let request = parsed as StoredCommandRequest;
  if (
    typeof request.nonce === 'string' &&
    request.nonce.trim() !== expectedNonce
  ) {
    return undefined;
  }
  if (typeof request.createdAt === 'number') {
    let ageMs = Date.now() - request.createdAt;
    if (ageMs > COMMAND_REQUEST_TTL_MS) {
      return undefined;
    }
  }
  return request;
}

function parseCommandParam(
  raw: string | undefined | unknown,
): ResolvedCodeRef | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  let value = safeDecodeURIComponent(raw).trim();
  if (!value) {
    return undefined;
  }

  let specifier = parseBoxelHostCommandSpecifier(value);
  if (specifier) {
    return specifier;
  }
  if (isBoxelHostCommandSpecifierWithoutExport(value)) {
    return undefined;
  }

  try {
    let url = new URL(value);
    let pathname = url.pathname.replace(/\/+$/, '');
    let index = pathname.lastIndexOf('/');
    if (index <= 0 || index >= pathname.length - 1) {
      return undefined;
    }
    return {
      module: rri(`${url.origin}${pathname.slice(0, index)}`),
      name: pathname.slice(index + 1),
    };
  } catch {
    // Accept module specifier forms like "<module>/<exportName>".
  }

  let index = value.lastIndexOf('/');
  if (index <= 0 || index >= value.length - 1) {
    return undefined;
  }
  return {
    module: rri(value.slice(0, index)),
    name: value.slice(index + 1),
  };
}

function isBoxelHostCommandSpecifierWithoutExport(value: string): boolean {
  return /^@?cardstack\/boxel-host\/commands\/[^/?#\s]+$/.test(value);
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseCommandInputValue(
  parsed: unknown,
): Record<string, unknown> | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

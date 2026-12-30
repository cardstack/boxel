import { getOwner } from '@ember/owner';

import type Owner from '@ember/owner';

import {
  cleanCapturedHTML,
  Deferred,
  loadCardDef,
  rri,
  type DefinitionIconPrerenderModel,
  type RenderRouteOptions,
} from '@cardstack/runtime-common';

import { rerender, render, teardown } from '../lib/isolated-render';
import { isBenignResizeObserverError } from '../lib/window-error-handler';

import { waitForRenderLoadStability } from '../utils/render-load-stability';

import {
  modelWithAuthError,
  modelWithError,
  moduleErrorDeps,
  ModuleRenderRoute,
  prepareModuleRender,
  type Model as ModuleModel,
  type ModuleModelContext,
} from './module';

import type { CardOrFieldTypeIcon } from '@cardstack/base/card-api';
import type { SimpleElement } from '@simple-dom/interface';

// How many times an icon may change what it renders after settling.
const MAX_ICON_RENDER_PASSES = 20;

interface RouteParams {
  // The definition's code ref: its module, and the name it is exported as.
  id: string;
  name: string;
  nonce: string;
  options?: string;
}

// Renders the icon a card, field or file definition declares, from the class
// alone. The icon is mounted apart from the app's own DOM, so one that throws
// fails its own render and leaves the tab able to serve the next.
export default class DefinitionIconRoute extends ModuleRenderRoute<
  DefinitionIconPrerenderModel,
  RouteParams
> {
  protected async buildModel(
    { id, name, nonce }: RouteParams,
    renderOptions: RenderRouteOptions,
    context: ModuleModelContext,
  ): Promise<DefinitionIconPrerenderModel> {
    let params = { id, nonce, renderOptions };
    let failed = ({ error }: ModuleModel): DefinitionIconPrerenderModel => ({
      id,
      name,
      nonce,
      status: 'error',
      iconHTML: null,
      error,
    });
    prepareModuleRender(params, context);

    try {
      return await context.authGuard.race(async () => {
        let step = 'loading';
        try {
          let definition = await loadCardDef(
            { module: rri(id), name },
            { loader: context.loaderService.loader },
          );
          step = 'rendering the icon of';
          let icon = definition.icon as CardOrFieldTypeIcon | undefined;
          if (!icon) {
            throw new Error(
              `static icon of ${name} is undefined — check that the import resolves to a valid icon component`,
            );
          }
          let iconHTML = await renderIcon(icon, {
            label: `${id}/${name}`,
            owner: getOwner(this)!,
            store: context.store,
          });
          return { id, name, nonce, status: 'ready' as const, iconHTML };
        } catch (err: any) {
          let message = `encountered error ${step} definition "${id}/${name}": ${err?.message ?? err}`;
          console.warn(message);
          return failed(
            modelWithError({
              id,
              nonce,
              deps: await moduleErrorDeps(id, err, context),
              message,
              err,
            }),
          );
        }
      });
    } catch (err: any) {
      if (context.authGuard.isAuthError(err)) {
        return failed(modelWithAuthError(params, err));
      }
      throw err;
    }
  }
}

// The markup of the first element the icon renders, once it has settled. A
// card's icon is read from the same element, settled by the same rule and
// cleaned the same way.
async function renderIcon(
  icon: CardOrFieldTypeIcon,
  {
    label,
    owner,
    store,
  }: { label: string; owner: Owner; store: ModuleModelContext['store'] },
): Promise<string> {
  let container = document.createElement('div');
  document.body.appendChild(container);
  let element = container as unknown as SimpleElement;
  let uncaught = watchForUncaughtErrors();

  let readMarkup = () =>
    cleanCapturedHTML(container.firstElementChild?.outerHTML ?? '');
  let settledMarkup = async () => {
    render(icon, element, owner);
    let markup = readMarkup();
    for (let pass = 0; pass < MAX_ICON_RENDER_PASSES; pass++) {
      let { gaveUp } = await waitForRenderLoadStability(store, label);
      if (gaveUp) {
        break;
      }
      rerender(element, owner);
      let next = readMarkup();
      if (next === markup) {
        if (!markup) {
          throw new Error('the icon rendered no element');
        }
        return markup;
      }
      markup = next;
    }
    throw new Error('the icon never settled');
  };

  try {
    return await Promise.race([settledMarkup(), uncaught.error]);
  } finally {
    uncaught.stop();
    teardown(element);
    container.remove();
  }
}

// An icon can fail outside the render that mounts it, such as in a promise its
// constructor starts. Only the window hears about that.
function watchForUncaughtErrors(): { error: Promise<never>; stop(): void } {
  let deferred = new Deferred<never>();
  let onError = (event: ErrorEvent) => {
    if (!isBenignResizeObserverError(event)) {
      deferred.reject(event.error ?? new Error(event.message));
    }
  };
  let onRejection = (event: PromiseRejectionEvent) =>
    deferred.reject(event.reason);
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return {
    error: deferred.promise,
    stop() {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    },
  };
}

import type ApplicationInstance from '@ember/application/instance';

import { isVisitorPreview } from '../lib/visitor-preview';
import {
  isServiceWorkerSupported,
  registerAuthServiceWorker,
  stopWorkerAuthorizingThisTab,
} from '../utils/auth-service-worker-registration';

import type MatrixService from '../services/matrix-service';
import type RealmService from '../services/realm';

// Register the auth service worker eagerly at app boot, before any lazy
// services are instantiated. This ensures realm tokens are synced to the
// SW before card rendering triggers image requests to authenticated realms.
export function initialize(appInstance: ApplicationInstance): void {
  // Gate before lookup so we don't force eager instantiation of matrix /
  // realm services in tests or non-SW environments.
  if (!isServiceWorkerSupported()) {
    return;
  }
  let matrixService = appInstance.lookup('service:matrix-service') as
    | MatrixService
    | undefined;
  let realmService = appInstance.lookup('service:realm') as
    | RealmService
    | undefined;
  if (!matrixService || !realmService) {
    return;
  }
  registerAuthServiceWorker({ matrixService, realmService });
  // The worker holds the author's sessions, which a visitor preview frame's
  // requests should go without. The frame comes under the worker either now
  // or when the worker first takes control. The worker keeps the hold only in
  // memory, so it doesn't cover requests the frame makes before this runs
  // (such as images in the stored HTML), and it's lost when the browser
  // restarts the worker, which fires no 'controllerchange'. Those requests
  // can carry the author's realm tokens, so the preview can show images a
  // visitor couldn't load.
  if (isVisitorPreview()) {
    stopWorkerAuthorizingThisTab();
    navigator.serviceWorker.addEventListener(
      'controllerchange',
      stopWorkerAuthorizingThisTab,
    );
  }
}

export default {
  initialize,
};

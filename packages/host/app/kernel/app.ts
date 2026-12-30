// The kernel's application. kernel.html boots it; nothing here runs on
// import beyond what app/app.ts also imports, because the Boxel app's
// compat-modules loads every module under app/, this one included.
// The imports before the application's keep the Boxel app's boot order.
import 'decorator-transforms/globals';
import '../lib/public-path';
import '../lib/setup-globals';
import '@cardstack/boxel-ui/styles/global.css';
import '@cardstack/boxel-ui/styles/fonts.css';
import '@cardstack/boxel-ui/styles/variables.css';
import '@cardstack/boxel-ui/styles/theme.css';
import 'katex/dist/katex.min.css';

import Application from '@ember/application';
import type ApplicationInstance from '@ember/application/instance';
import { renderComponent } from '@ember/renderer';

import Resolver from 'ember-resolver';

import config from '@cardstack/host/config/environment';
import BoxelConnectService from '@cardstack/host/services/boxel-connect';
import CardService from '@cardstack/host/services/card-service';
import EnvironmentService from '@cardstack/host/services/environment-service';
import HostURLService from '@cardstack/host/services/host-url-service';
import LoaderService from '@cardstack/host/services/loader-service';
import MessageService from '@cardstack/host/services/message-service';
import NetworkService from '@cardstack/host/services/network';
import RealmService from '@cardstack/host/services/realm';
import RealmInfoService from '@cardstack/host/services/realm-info-service';
import RealmServerService from '@cardstack/host/services/realm-server';
import SessionService from '@cardstack/host/services/session';

import KernelExternalsService from './externals';
import KernelRoot from './kernel-root';
import KernelOperationsTransport from './operations-transport';
import {
  HostModeServiceStandIn,
  MatrixServiceStandIn,
  OperatorModeStateServiceStandIn,
  ToolServiceStandIn,
} from './stand-ins';

const prefix = config.modulePrefix;

// Everything the kernel's application can resolve. The Boxel app resolves
// every module it has (compat-modules); the kernel names each service it
// uses, so a module it never names stays out of its bundle.
const modules: Record<string, { default: unknown }> = {
  // The Boxel app's own services, as they are.
  [`${prefix}/services/network`]: { default: NetworkService },
  [`${prefix}/services/loader-service`]: { default: LoaderService },
  [`${prefix}/services/card-service`]: { default: CardService },
  [`${prefix}/services/realm-info-service`]: { default: RealmInfoService },
  [`${prefix}/services/environment-service`]: { default: EnvironmentService },
  [`${prefix}/services/realm-server`]: { default: RealmServerService },
  [`${prefix}/services/realm`]: { default: RealmService },
  // Services the ones above inject, also as they are.
  [`${prefix}/services/session`]: { default: SessionService },
  [`${prefix}/services/message-service`]: { default: MessageService },
  [`${prefix}/services/boxel-connect`]: { default: BoxelConnectService },
  [`${prefix}/services/host-url-service`]: { default: HostURLService },
  // The kernel's own versions of services the app has: card code's imports
  // without Matrix and with a stand-in for every app tool, and an operations
  // transport that refuses writes.
  [`${prefix}/services/externals`]: { default: KernelExternalsService },
  [`${prefix}/services/operations`]: { default: KernelOperationsTransport },
  // Inert stand-ins for what the kernel has no use for.
  [`${prefix}/services/matrix-service`]: { default: MatrixServiceStandIn },
  [`${prefix}/services/tool-service`]: { default: ToolServiceStandIn },
  [`${prefix}/services/host-mode-service`]: {
    default: HostModeServiceStandIn,
  },
  [`${prefix}/services/operator-mode-state-service`]: {
    default: OperatorModeStateServiceStandIn,
  },
};

export class KernelApplication extends Application {
  modulePrefix = prefix;
  Resolver = Resolver.withModules(modules);
  autoboot = false;
}

export interface KernelOptions {
  // The URL of the card to render.
  cardURL: string | undefined;
  // fitted, embedded, isolated or edit; isolated when absent.
  format: string | undefined;
}

// Boots the kernel's application and renders its root into `into`.
export async function bootKernel(
  into: Element,
  options: KernelOptions,
): Promise<ApplicationInstance> {
  let app = KernelApplication.create({ rootElement: into });
  await app.boot();
  let instance = app.buildInstance();
  await instance.boot();
  // Constructing the operations transport registers it where card code looks
  // for one, so it has to exist before any card renders.
  instance.lookup('service:operations');
  renderComponent(KernelRoot, {
    into,
    owner: instance,
    args: { cardURL: options.cardURL, format: options.format },
  });
  return instance;
}

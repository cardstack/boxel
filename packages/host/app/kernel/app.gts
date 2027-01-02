// The kernel's application. kernel.html boots it. The Boxel app's
// compat-modules loads every module under app/, this one included, so
// importing it must not change the Boxel app: its imports are ones
// app/app.ts makes too, and it configures only KernelApplication.
// The imports before the application's keep the Boxel app's boot order.
// app/app.ts also imports lib/run-channel, the prerender server's channel
// into a tab, and the deprecation workflow; the kernel serves neither.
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

import * as eaMotion from 'ember-animated/services/-ea-motion';
// @ts-expect-error ember-keyboard ships no type declarations for its service
import * as keyboard from 'ember-keyboard/services/keyboard.js';
import loadInitializers from 'ember-load-initializers';
import * as glimmerOverrides from 'ember-provide-consume-context/initializers/glimmer-overrides';
import Resolver from 'ember-resolver';

import config from '@cardstack/host/config/environment';
import { installContentLoaders } from '@cardstack/host/lib/content-loaders';
import BoxelConnectService from '@cardstack/host/services/boxel-connect';
import CardService from '@cardstack/host/services/card-service';
// @ts-expect-error ember-sortable is boxel-ui's dependency, not host's: its
// service reaches host only through Embroider's merge of addon app-js into
// the app's module namespace, which the type checker doesn't see.
import * as sortableState from '@cardstack/host/services/ember-sortable-internal-state';
import EnvironmentService from '@cardstack/host/services/environment-service';
import HostURLService from '@cardstack/host/services/host-url-service';
import LoaderService from '@cardstack/host/services/loader-service';
import MessageService from '@cardstack/host/services/message-service';
import NetworkService from '@cardstack/host/services/network';
import PolicyAuditConfirmationService from '@cardstack/host/services/policy-audit-confirmation';
import RealmService from '@cardstack/host/services/realm';
import RealmInfoService from '@cardstack/host/services/realm-info-service';
import RealmServerService from '@cardstack/host/services/realm-server';
import SessionService from '@cardstack/host/services/session';

import KernelRoot from './kernel-root';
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
  [`${prefix}/services/policy-audit-confirmation`]: {
    default: PolicyAuditConfirmationService,
  },
  // Inert stand-ins for what the kernel has no use for.
  [`${prefix}/services/matrix-service`]: { default: MatrixServiceStandIn },
  [`${prefix}/services/tool-service`]: { default: ToolServiceStandIn },
  [`${prefix}/services/host-mode-service`]: {
    default: HostModeServiceStandIn,
  },
  [`${prefix}/services/operator-mode-state-service`]: {
    default: OperatorModeStateServiceStandIn,
  },
  // Addon services that card code reaches: the plural-field editors sort
  // with ember-sortable, Pret UI components bind keys with ember-keyboard,
  // and image cards animate with ember-animated.
  [`${prefix}/services/ember-sortable-internal-state`]: sortableState,
  [`${prefix}/services/keyboard`]: keyboard,
  [`${prefix}/services/-ea-motion`]: eaMotion,
  // Patches the Glimmer runtime so the contexts CardRenderer provides, such
  // as the format to render in, reach the card's components.
  [`${prefix}/initializers/glimmer-overrides`]: glimmerOverrides,
};

export class KernelApplication extends Application {
  modulePrefix = prefix;
  Resolver = Resolver.withModules(modules);
  autoboot = false;
}

loadInitializers(KernelApplication, prefix, modules);

export interface KernelOptions {
  // The URL of the card to render.
  cardURL: string | undefined;
  // fitted, embedded, isolated or edit; isolated when absent.
  format: string | undefined;
}

// Boots the kernel's application and renders its root into `into`, as the
// application template of the one route Ember's own router has with no map.
// The root renders the way the Boxel app's routes do: rendered with
// `renderComponent` instead, the format CardRenderer provides never reached
// the card, which rendered isolated in every format.
export async function bootKernel(
  into: Element,
  options: KernelOptions,
): Promise<ApplicationInstance> {
  let { cardURL, format } = options;
  installContentLoaders();
  let app = KernelApplication.create({ ...config.APP, rootElement: into });
  app.register(
    'template:application',
    <template><KernelRoot @cardURL={{cardURL}} @format={{format}} /></template>,
  );
  return (await app.visit('/', { location: 'none' })) as ApplicationInstance;
}

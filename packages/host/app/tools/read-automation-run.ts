import { service } from '@ember/service';

import {
  AUTOMATION_COST_PATH,
  AUTOMATION_ROUTE_AUTOMATION_PARAM,
  AUTOMATION_ROUTE_REALM_PARAM,
  AUTOMATION_ROUTE_RUN_PARAM,
  AUTOMATION_ROUTE_SPAN_PARAM,
  AUTOMATION_RUN_REPORT_PATH,
  AUTOMATION_STORAGE_PATH,
} from '@cardstack/runtime-common/automation-routes';
import { automationRunLogURL } from '@cardstack/runtime-common/automation-run-log-follow';

import HostBaseTool from '../lib/host-base-tool';

import type RealmServerService from '../services/realm-server';
import type * as BaseToolModule from '@cardstack/base/command';

// What a card asks for: one run's report, one page of the run's log, the
// storage the automation's runs keep, or what the automation cost.
//
// - `{ realm, run, read: 'report' }` reads `GET /_automation-run-report`.
// - `{ realm, run, read: 'log', after?, limit?, levels? }` reads one page of
//   `GET /_automation-run-log`, past the `seq` in `after`, keeping only the
//   levels in `levels`. Without `levels` the page keeps every level; an
//   empty `levels` is refused, since the route can't keep no level.
// - `{ realm, automation, read: 'storage' }` reads `GET /_automation-storage`:
//   the files the automation's runs created that still exist, their sizes,
//   what a day of that storage costs, the storage charges so far, and why
//   and since when Boxel isn't charging for the storage while the automation
//   isn't active.
// - `{ realm, automation, read: 'cost', span? }` reads
//   `GET /_automation-cost`: what the automation was charged on each recent
//   day and month, by kind, beside its daily and monthly caps. With
//   `span: 'days'` it reads the days alone, which is all a 30-day spark needs.
export interface ReadAutomationRunInput {
  realm: string;
  run?: string;
  automation?: string;
  read: 'report' | 'log' | 'storage' | 'cost';
  after?: number;
  limit?: number;
  levels?: string[];
  span?: 'days';
}

// What the tool answers: whether the realm server answered with success,
// its status, and the JSON:API document it served (`{}` for a refusal).
export interface ReadAutomationRunOutput {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

function inputOf(json: unknown): ReadAutomationRunInput {
  let input = (json ?? {}) as Partial<ReadAutomationRunInput>;
  if (typeof input.realm !== 'string' || !URL.canParse(input.realm)) {
    throw new Error('Reading an automation run needs the realm’s URL');
  }
  if (
    input.read !== 'report' &&
    input.read !== 'log' &&
    input.read !== 'storage' &&
    input.read !== 'cost'
  ) {
    throw new Error(
      'Reading an automation run reads its report, its log, or the automation’s storage or cost',
    );
  }
  if (input.read === 'storage' || input.read === 'cost') {
    if (
      typeof input.automation !== 'string' ||
      !URL.canParse(input.automation)
    ) {
      throw new Error(
        `Reading an automation’s ${input.read} needs the automation’s URL`,
      );
    }
  } else if (typeof input.run !== 'string' || input.run === '') {
    throw new Error('Reading an automation run needs the run’s id');
  }
  if (input.span !== undefined && input.span !== 'days') {
    throw new Error('`span` is `days` or left out');
  }
  for (let key of ['after', 'limit'] as const) {
    if (input[key] !== undefined && !Number.isInteger(input[key])) {
      throw new Error(`\`${key}\` must be a whole number`);
    }
  }
  if (
    input.levels !== undefined &&
    (!Array.isArray(input.levels) ||
      input.levels.length === 0 ||
      input.levels.some((level) => typeof level !== 'string'))
  ) {
    throw new Error('`levels` must be a list of one or more log levels');
  }
  return input as ReadAutomationRunInput;
}

// Reads what the automations console shows of one run, from the realm
// server's console routes, with the viewer's realm-server session: the run's
// report (timings, milestones, calls, writes and cost), a page of the run's
// log, or the automation's storage or cost. A card's own fetch carries realm sessions only, so a card reaches
// these realm-server routes through this tool. The routes answer only a
// direct writer of the run's realm, so the tool reads nothing the viewer
// couldn't read with the viewer's own session.
export default class ReadAutomationRunTool extends HostBaseTool<
  typeof BaseToolModule.JsonCard,
  typeof BaseToolModule.JsonCard
> {
  @service declare private realmServer: RealmServerService;

  description =
    "Read an automation run's report, a page of the run's log, or the automation's storage or cost, as a direct writer of the run's realm";

  async getInputType() {
    let commandModule = await this.loadToolModule();
    return commandModule.JsonCard;
  }

  requireInputFields = ['json'];

  protected async run(
    input: BaseToolModule.JsonCard,
  ): Promise<BaseToolModule.JsonCard> {
    let { realm, run, automation, read, after, limit, levels, span } = inputOf(
      input.json,
    );
    let realmServerURL = this.realmServer.url.href;
    let url: string;
    if (read === 'storage' || read === 'cost') {
      let automationURL = new URL(
        (read === 'storage'
          ? AUTOMATION_STORAGE_PATH
          : AUTOMATION_COST_PATH
        ).slice(1),
        realmServerURL,
      );
      automationURL.searchParams.set(AUTOMATION_ROUTE_REALM_PARAM, realm);
      automationURL.searchParams.set(
        AUTOMATION_ROUTE_AUTOMATION_PARAM,
        automation!,
      );
      if (read === 'cost' && span) {
        automationURL.searchParams.set(AUTOMATION_ROUTE_SPAN_PARAM, span);
      }
      url = automationURL.href;
    } else if (read === 'report') {
      let reportURL = new URL(
        AUTOMATION_RUN_REPORT_PATH.slice(1),
        realmServerURL,
      );
      reportURL.searchParams.set(AUTOMATION_ROUTE_REALM_PARAM, realm);
      reportURL.searchParams.set(AUTOMATION_ROUTE_RUN_PARAM, run!);
      url = reportURL.href;
    } else {
      url = automationRunLogURL({
        realmServerURL,
        realm,
        runId: run!,
        after,
        limit,
        levels,
      });
    }
    let response = await this.realmServer.authedFetch(url, {
      headers: { Accept: 'application/json' },
    });
    let body: Record<string, unknown> = {};
    if (response.ok) {
      try {
        body = await response.json();
      } catch {
        body = {};
      }
    }
    let commandModule = await this.loadToolModule();
    let output: ReadAutomationRunOutput = {
      ok: response.ok,
      status: response.status,
      body,
    };
    return new commandModule.JsonCard({ json: output });
  }
}

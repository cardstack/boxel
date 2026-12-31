import { service } from '@ember/service';

import {
  CODEMOD_REPORT_PATH,
  CODEMOD_REPORT_REALM_PARAM,
} from '@cardstack/runtime-common/codemod-notices';

import type { CodemodReport } from '@cardstack/runtime-common/codemod-notices';

import HostBaseTool from '../lib/host-base-tool';

import type RealmServerService from '../services/realm-server';
import type * as BaseToolModule from '@cardstack/base/command';

export interface ReadCodemodReportInput {
  // The realm's URL.
  realm: string;
}

export interface ReadCodemodReportOutput {
  status: number;
  // Null unless the realm server answered with a report.
  report: CodemodReport | null;
}

// Reads the BXL codemod's report on a realm from the realm server, with the
// viewer's realm-server session. A card's own fetch carries realm sessions
// only, so a card reaches this realm-server route through this tool. The route
// answers only an administrator of the realm, and only once an operator has
// released the report.
export default class ReadCodemodReportTool extends HostBaseTool<
  typeof BaseToolModule.JsonCard,
  typeof BaseToolModule.JsonCard
> {
  @service declare private realmServer: RealmServerService;

  description =
    "Read the report on a realm's computed fields that are being rewritten as formulas, as an administrator of the realm";

  async getInputType() {
    let commandModule = await this.loadToolModule();
    return commandModule.JsonCard;
  }

  requireInputFields = ['json'];

  protected async run(
    input: BaseToolModule.JsonCard,
  ): Promise<BaseToolModule.JsonCard> {
    let { realm } = (input.json ?? {}) as Partial<ReadCodemodReportInput>;
    if (typeof realm !== 'string' || !URL.canParse(realm)) {
      throw new Error('Reading a codemod report needs the realm’s URL');
    }
    let url = new URL(CODEMOD_REPORT_PATH.slice(1), this.realmServer.url);
    url.searchParams.set(CODEMOD_REPORT_REALM_PARAM, realm);
    let response = await this.realmServer.authedFetch(url.href, {
      headers: { Accept: 'application/vnd.api+json' },
    });
    let output: ReadCodemodReportOutput = {
      status: response.status,
      report: response.ok ? (await response.json()).data.attributes : null,
    };
    let commandModule = await this.loadToolModule();
    return new commandModule.JsonCard({ json: output });
  }
}

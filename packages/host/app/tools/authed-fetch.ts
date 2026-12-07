import { service } from '@ember/service';

import HostBaseTool from '../lib/host-base-tool';

import type NetworkService from '../services/network';
import type * as BaseToolModule from '@cardstack/base/command';

export default class AuthedFetchTool extends HostBaseTool<
  typeof BaseToolModule.AuthedFetchInput,
  typeof BaseToolModule.AuthedFetchResult
> {
  @service declare private network: NetworkService;

  description = 'Perform an authenticated HTTP fetch';

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { AuthedFetchInput } = commandModule;
    return AuthedFetchInput;
  }

  requireInputFields = ['url'];

  protected async run(
    input: BaseToolModule.AuthedFetchInput,
  ): Promise<BaseToolModule.AuthedFetchResult> {
    let commandModule = await this.loadToolModule();
    const { AuthedFetchResult } = commandModule;
    const headers: Record<string, string> = {};
    if (input.acceptHeader) {
      headers['Accept'] = input.acceptHeader;
    }
    // An empty body is no body, so a GET given one still sends none.
    let hasBody = typeof input.body === 'string' && input.body !== '';
    if (hasBody && input.contentType) {
      headers['Content-Type'] = input.contentType;
    }
    const response = await this.network.authedFetch(input.url, {
      method: input.method ?? 'GET',
      headers,
      ...(hasBody ? { body: input.body } : {}),
    });
    let body: Record<string, any> = {};
    if (response.ok) {
      let text = await response.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = { rawText: text };
      }
    }
    return new AuthedFetchResult({
      ok: response.ok,
      status: response.status,
      body,
    });
  }
}

// Pre-rename spellings: realm content references these classes by named
// export in imports and codeRefs, so the old names stay importable.
export { AuthedFetchTool as AuthedFetchCommand };

import { service } from '@ember/service';

import { rri, uint8ArrayToBase64 } from '@cardstack/runtime-common';

import HostBaseTool from '../lib/host-base-tool';

import WriteBinaryFileTool from './write-binary-file';

import type NetworkService from '../services/network';
import type RealmService from '../services/realm';
import type RealmServerService from '../services/realm-server';
import type * as BaseToolModule from '@cardstack/base/command';

export default class DownloadFileToRealmTool extends HostBaseTool<
  typeof BaseToolModule.DownloadFileToRealmInput,
  typeof BaseToolModule.DownloadFileToRealmResult
> {
  @service declare private network: NetworkService;
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;

  static actionVerb = 'Download';
  description =
    "Download a file from a URL and write it into a realm. Give the destination a path with the right extension (e.g. 'Captures/card.png') — the realm infers the file type from it. `realm` selects the target realm; when omitted, the default writable realm is used.";

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { DownloadFileToRealmInput } = commandModule;
    return DownloadFileToRealmInput;
  }

  requireInputFields = ['sourceUrl', 'path'];

  protected async run(
    input: BaseToolModule.DownloadFileToRealmInput,
  ): Promise<BaseToolModule.DownloadFileToRealmResult> {
    let { sourceUrl, realm, path, useNonConflictingFilename } = input;
    if (!sourceUrl) {
      throw new Error('A sourceUrl is required to download a file.');
    }
    if (!path) {
      throw new Error('A destination path is required.');
    }
    // The input's documented default. Resolved here — before the download —
    // because the binary-write path has no default of its own: handing it an
    // undefined realm would surface as an opaque `Invalid URL` TypeError
    // after the whole body had already been fetched.
    if (!realm) {
      let fallback = this.realm.defaultWritableRealm?.path;
      if (!fallback) {
        throw new Error(
          'No realm provided and no writable realm is available.',
        );
      }
      realm = fallback;
    }

    // `authedFetch` attaches the per-realm token when the URL belongs to a
    // known realm (so a gated realm's `_capture/` URL downloads). For external
    // URLs blocked by browser CORS, fall back to the realm server's SSRF-guarded
    // `/_download-external` proxy.
    let response: Response;
    try {
      response = await this.network.authedFetch(sourceUrl, { method: 'GET' });
    } catch (directError) {
      let isExternalHttpUrl = false;
      try {
        let parsed = new URL(sourceUrl);
        isExternalHttpUrl =
          (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
          !this.realm.realmOf(rri(sourceUrl));
      } catch {
        isExternalHttpUrl = false;
      }
      if (!isExternalHttpUrl) {
        throw directError;
      }
      response = await this.realmServer.downloadExternal({ url: sourceUrl });
    }
    if (!response.ok) {
      let text = await response.text().catch(() => '');
      throw new Error(
        `Failed to download ${sourceUrl} (${response.status} ${response.statusText}): ${text}`,
      );
    }

    let bytes = new Uint8Array(await response.arrayBuffer());
    let base64Content = uint8ArrayToBase64(bytes);

    // Persist through the existing binary-write path so the non-conflicting
    // filename handling, upload plumbing, and indexer promotion all stay in one
    // place — the caller never has to touch the bytes.
    // No content type is forwarded: the binary-write path always posts
    // octet-stream and the realm infers the file type from the destination
    // path's extension — which is why the description asks for one.
    let writeResult = await new WriteBinaryFileTool(this.toolContext).execute({
      path,
      realm,
      base64Content,
      useNonConflictingFilename,
    });

    let commandModule = await this.loadToolModule();
    const { DownloadFileToRealmResult } = commandModule;
    return new DownloadFileToRealmResult({
      fileIdentifier: writeResult.fileIdentifier,
    });
  }
}

// Pre-rename spelling parity with the other tools' command aliases.
export { DownloadFileToRealmTool as DownloadFileToRealmCommand };

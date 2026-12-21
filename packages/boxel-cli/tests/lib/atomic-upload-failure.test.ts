import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RealmSyncBase,
  formatUploadFailure,
} from '../../src/lib/realm-sync-base.ts';

const REALM_URL = 'https://realms.example.test/example-user/example-realm/';

class Uploader extends RealmSyncBase {
  async sync(): Promise<void> {}
  upload(files: Map<string, string>) {
    return this.uploadFilesAtomic(files, new Set(files.keys()));
  }
}

describe('an atomic upload the realm refuses over one card', () => {
  let dir: string;
  let detail = `Resource ${REALM_URL}Ghost/haunted.json uses Ghost from "${REALM_URL}ghost", which this realm can't load: Module entry not found for URL: ${REALM_URL}ghost.`;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-atomic-refusal-'));
    for (let name of ['Note/ok.json', 'Ghost/haunted.json']) {
      fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), '{}');
    }
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('names the card and says why it was refused', async () => {
    let uploader = new Uploader(
      { realmUrl: REALM_URL, localDir: dir },
      {
        authedRealmFetch: async () =>
          new Response(
            JSON.stringify({
              errors: [
                {
                  status: 422,
                  title: 'Invalid card document',
                  message: detail,
                  detail,
                },
              ],
            }),
            { status: 422, statusText: 'Unprocessable Entity' },
          ),
      },
    );

    let result = await uploader.upload(
      new Map(
        ['Note/ok.json', 'Ghost/haunted.json'].map((name) => [
          name,
          path.join(dir, name),
        ]),
      ),
    );

    expect(result.succeeded).toEqual([]);
    expect(result.error?.perFile).toEqual([
      {
        path: 'Ghost/haunted.json',
        status: 422,
        title: 'Invalid card document',
        detail,
      },
    ]);
    expect(formatUploadFailure(result.error!.perFile[0])).toBe(
      `Ghost/haunted.json: Invalid card document\n    ${detail}`,
    );
  });

  it('prints only the title when the realm says no more than that', () => {
    expect(
      formatUploadFailure({
        path: 'rival.gts',
        status: 409,
        title: 'Resource already exists',
      }),
    ).toBe('rival.gts: Resource already exists');
    expect(
      formatUploadFailure({ path: '', status: 500, title: 'Write Error' }),
    ).toBe('Write Error');
  });
});

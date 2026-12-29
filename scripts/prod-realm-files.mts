// Reads the source files of a deployed server's realms from its read-only EFS
// file browser, into memory. `prod-readonly-tunnels.sh` opens the tunnel to it.
import { basename } from 'node:path';

export const SOURCE_FILE = /\.(gts|gjs|ts|js)$/;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface RegisteredRealm {
  url: string;
  kind: 'source' | 'published' | 'bootstrap';
  // The name of its directory, which for a bootstrap realm is the realm's.
  name: string;
  // Where its files are in the file browser.
  diskPath: string;
}

// The realm a `url, kind, disk_id` row of `realm_registry` is for.
export function registeredRealm([url, kind, diskId]: (string | null)[]):
  | RegisteredRealm
  | undefined {
  if (!url || !kind || !diskId) {
    return undefined;
  }
  let realm = { url: withSlash(url), name: basename(diskId) };
  switch (kind) {
    case 'source':
      return { ...realm, kind, diskPath: `realms/${diskId}/` };
    case 'published':
      return { ...realm, kind, diskPath: `realms/_published/${diskId}/` };
    default:
      return {
        ...realm,
        kind: 'bootstrap',
        diskPath: withSlash(diskId.replace(/^\/persistent\//, '')),
      };
  }
}

export function withSlash(url: string) {
  return url.endsWith('/') ? url : `${url}/`;
}

export class RealmFiles {
  // What couldn't be read, so an incomplete run can't pass for a complete one.
  readonly gaps = {
    'missing realm directories': 0,
    'unlistable directories': 0,
    'files over 2 MB skipped': 0,
    'requests failed after retries': 0,
  };
  #url: string;
  #pool: Pool;

  constructor(url: string, concurrency: number) {
    this.#url = url.replace(/\/$/, '');
    this.#pool = new Pool(concurrency);
  }

  // Calls `onModule` with the path in the realm and the text of each module.
  async read(
    diskPath: string,
    onModule: (path: string, text: string) => void,
    dir = '',
  ): Promise<void> {
    let listing = await this.#fetchText(`${diskPath}${dir}`, {
      headers: { Accept: 'application/json' },
    });
    if (listing === undefined) {
      if (dir === '') {
        this.gaps['missing realm directories']++;
      }
      return;
    }
    let entries: { name: string; size: number; is_dir: boolean }[];
    try {
      entries = JSON.parse(listing) ?? [];
    } catch {
      // a directory with an index.html is served as that page, not a listing
      this.gaps['unlistable directories']++;
      return;
    }
    let work: Promise<void>[] = [];
    for (let entry of entries) {
      let name = entry.name.replace(/\/$/, '');
      if (name.startsWith('.') || name === 'node_modules') {
        continue;
      }
      let path = `${dir}${name}`;
      if (entry.is_dir) {
        work.push(this.read(diskPath, onModule, `${path}/`));
      } else if (!SOURCE_FILE.test(name)) {
        continue;
      } else if (entry.size > MAX_FILE_BYTES) {
        this.gaps['files over 2 MB skipped']++;
      } else {
        work.push(
          this.#fetchText(`${diskPath}${path}`).then((text) => {
            if (text !== undefined) {
              onModule(path, text);
            }
          }),
        );
      }
    }
    for (let result of await Promise.allSettled(work)) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
  }

  async #fetchText(path: string, init?: RequestInit) {
    return await this.#pool.run(async () => {
      let url = `${this.#url}/${path.split('/').map(encodeURIComponent).join('/')}`;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          let response = await fetch(url, init);
          if (response.status === 404) {
            await response.body?.cancel();
            return undefined;
          }
          if (response.ok) {
            return await response.text();
          }
          await response.body?.cancel();
        } catch {
          // retried below
        }
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
      this.gaps['requests failed after retries']++;
      return undefined;
    });
  }
}

class Pool {
  #active = 0;
  #queue: (() => void)[] = [];
  #size: number;
  constructor(size: number) {
    this.#size = size;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#active >= this.#size) {
      await new Promise<void>((r) => this.#queue.push(r));
    }
    this.#active++;
    try {
      return await fn();
    } finally {
      this.#active--;
      this.#queue.shift()?.();
    }
  }
}

import * as fs from 'fs';
import http from 'http';
import * as os from 'os';
import { join } from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { ProfileManager } from '../../src/lib/profile-manager.ts';
import {
  automationsApprove,
  automationsChanges,
  type WaitingApprovals,
} from '../../src/commands/automations.ts';

const USER = '@bob:stack.cards';
const REALM_SERVER = 'https://realms.example.test/';
const REALM = 'https://realms.example.test/bob/bots/';
const SECURE_ORIGIN = 'https://secure.example.test/';

function automation(n: number) {
  return {
    id: `${REALM}Automation/${n}`,
    title: `Bot ${n}`,
    version: `v${n}`,
    changes: { first: false, script: true, params: [] },
  };
}

function waiting(ids: number[]): WaitingApprovals {
  return {
    realm: REALM,
    automations: ids.map(automation),
    changes: ids.length
      ? {
          lines: [
            'New call: Issue create',
            'GitHub calls per run: 40 (was 20)',
          ],
          code: 'K7-4QF',
          digest: 'abc',
        }
      : null,
    operations: [
      {
        card: 'Issue',
        label: 'Create issue',
        method: 'POST',
        path: '/repos/{owner}/{repo}/issues',
        status: 'new',
      },
    ],
    remaining: 0,
  };
}

interface Recorded {
  method: string;
  path: string;
}

// A realm server answering the waiting route from `answers` in turn.
function stubServer(answers: WaitingApprovals[]) {
  let requests: Recorded[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      let parsed = new URL(url);
      let path = `${parsed.pathname}${parsed.search}`;
      requests.push({ method: init.method ?? 'GET', path });
      if (parsed.pathname === '/_secure-origin') {
        return new Response(
          JSON.stringify({ data: { attributes: { url: SECURE_ORIGIN } } }),
        );
      }
      if (parsed.pathname === '/_key-bindings/waiting') {
        let next = answers.shift();
        if (!next) {
          throw new Error('no more answers');
        }
        return new Response(
          JSON.stringify({
            data: { type: 'waiting-automation-approvals', attributes: next },
          }),
        );
      }
      throw new Error(`unexpected ${path}`);
    }),
  );
  return requests;
}

// Stands in for the browser: the approve page, once its person has
// answered, tells the CLI's listener how it ended.
function browserEnding(outcome: 'done' | 'cancelled') {
  let opened: string[] = [];
  return {
    opened,
    openBrowserFn: async (url: string) => {
      opened.push(url);
      let fragment = new URLSearchParams(new URL(url).hash.slice(1));
      let body = new URLSearchParams({
        state: fragment.get('cli_state')!,
        window_outcome: outcome,
      }).toString();
      setTimeout(() => {
        let req = http.request({
          host: '127.0.0.1',
          port: Number(fragment.get('cli_port')),
          path: '/callback',
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
        req.on('response', (res) => res.resume());
        req.end(body);
      }, 0);
      return true;
    },
  };
}

function captureOutput() {
  let out = '';
  vi.spyOn(console, 'log').mockImplementation((...args) => {
    out += `${args.join(' ')}\n`;
  });
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    out += `${args.join(' ')}\n`;
  });
  return { text: () => out };
}

describe('boxel automations', () => {
  let configDir: string;
  let manager: ProfileManager;

  beforeEach(() => {
    configDir = fs.mkdtempSync(join(os.tmpdir(), 'boxel-cli-automations-'));
    manager = new ProfileManager(configDir);
    manager.addPasswordProfile(USER, {
      matrixUrl: 'https://matrix-staging.stack.cards',
      realmServerUrl: REALM_SERVER,
    });
    manager.setRealmServerToken(
      jwt.sign({ user: USER }, 'a secret', { expiresIn: '1h' }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('changes prints what changed and the code the Boxel page will show', async () => {
    let requests = stubServer([waiting([1, 2, 3, 4, 5])]);
    let output = captureOutput();
    await automationsChanges({ profileManager: manager, realm: REALM });
    expect(requests.map((r) => r.path)).toEqual([
      `/_key-bindings/waiting?realm=${encodeURIComponent(REALM)}`,
    ]);
    let text = output.text();
    expect(text).toContain(
      '5 automations wait for your approval · code K7-4QF',
    );
    expect(text).toContain('• New call: Issue create');
    expect(text).toContain('• GitHub calls per run: 40 (was 20)');
    expect(text).toContain('Bot 5');
  });

  it('approve opens the approve page once for every waiting automation, and reports the ones it approved', async () => {
    stubServer([waiting([1, 2, 3, 4, 5]), waiting([])]);
    let browser = browserEnding('done');
    let output = captureOutput();
    let shownBeforeOpening = '';
    let result = await automationsApprove({
      profileManager: manager,
      realm: REALM,
      openBrowserFn: async (url) => {
        shownBeforeOpening = output.text();
        return await browser.openBrowserFn(url);
      },
    });
    expect(shownBeforeOpening).toContain('• New call: Issue create');
    expect(shownBeforeOpening).toContain('• GitHub calls per run: 40 (was 20)');
    expect(shownBeforeOpening).toContain(
      'Approve only if the Boxel page shows these changes and code K7-4QF.',
    );
    expect(browser.opened).toHaveLength(1);
    let page = new URL(browser.opened[0]);
    expect(`${page.origin}${page.pathname}`).toBe(`${SECURE_ORIGIN}approve`);
    expect(
      new URLSearchParams(page.hash.slice(1))
        .get('automations')
        ?.split(',')
        .map(decodeURIComponent),
    ).toEqual([1, 2, 3, 4, 5].map((n) => automation(n).id));
    expect(result).toEqual({
      approved: [1, 2, 3, 4, 5].map((n) => automation(n).id),
      stillWaiting: [],
      code: 'K7-4QF',
    });
    expect(output.text()).toContain(
      'Approved on the Boxel page: 5 automations, code K7-4QF.',
    );
  });

  it('approve reports a closed page as not approved, with the automations still waiting', async () => {
    stubServer([waiting([1, 2]), waiting([1, 2])]);
    let browser = browserEnding('cancelled');
    captureOutput();
    await expect(
      automationsApprove({
        profileManager: manager,
        realm: REALM,
        openBrowserFn: browser.openBrowserFn,
      }),
    ).rejects.toThrow(
      'Not approved: you closed the Boxel page. The 2 automations keep waiting',
    );
  });

  it('approve opens nothing when no automation waits', async () => {
    stubServer([waiting([])]);
    let browser = browserEnding('done');
    let output = captureOutput();
    let result = await automationsApprove({
      profileManager: manager,
      realm: REALM,
      openBrowserFn: browser.openBrowserFn,
    });
    expect(browser.opened).toEqual([]);
    expect(result.approved).toEqual([]);
    expect(output.text()).toContain('No automation in this workspace waits');
  });
});

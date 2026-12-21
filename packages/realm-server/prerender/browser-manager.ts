import { logger } from '@cardstack/runtime-common';
import {
  CHROME_NO_SANDBOX_ARGS,
  chromeSandboxEnabled,
} from '@cardstack/runtime-common/chrome-sandbox';
import { isHttpsLoopback } from '@cardstack/runtime-common/is-https-loopback';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import puppeteer, { type Browser, type LaunchOptions } from 'puppeteer';
import { execFile } from 'child_process';
import { promisify } from 'util';

import {
  v8ProfEnabled,
  v8ProfJsFlags,
  prepareV8ProfForLaunch,
} from './v8-prof.ts';
import { BROWSER_PROTOCOL_TIMEOUT_MS } from './prerender-constants.ts';

const log = logger('prerenderer');
const PUPPETEER_PROFILE_PREFIX = 'puppeteer_dev_chrome_profile-';
const USER_DATA_MAX_AGE_MS = 60 * 60 * 1000;
const execFileAsync = promisify(execFile);
// How long `puppeteer.launch` may take to start Chrome. This is Puppeteer's
// own default, passed explicitly because a standby creation that launches
// the browser includes it in its deadline.
export const BROWSER_LAUNCH_TIMEOUT_MS = 30_000;

// Browser-UI WebUI surfaces a headless prerender browser never shows. See the
// launch args below.
const CHROME_DISABLED_UI_FEATURES = [
  'WebUIOmniboxPopup',
  'WebUIOmniboxAimPopup',
].join(',');

export class BrowserManager {
  #browser: Browser | null = null;
  #browserUserDataDir: string | undefined;
  // A launch that has not finished. Concurrent callers share it, so only one
  // Chrome starts, and a close waits for it so that the Chrome it starts is
  // the one that gets closed. Without this, a close that runs during a launch
  // finds no browser, and the next caller starts a second Chrome that nothing
  // tracks.
  #launching: Promise<Browser> | undefined;
  #launchChrome: (options: LaunchOptions) => Promise<Browser>;

  constructor(options?: {
    // Replaces `puppeteer.launch`. Tests use it to control when a launch
    // finishes.
    launchChrome?: (options: LaunchOptions) => Promise<Browser>;
  }) {
    this.#launchChrome =
      options?.launchChrome ??
      ((launchOptions) => puppeteer.launch(launchOptions));
  }

  async getBrowser(): Promise<Browser> {
    if (this.#browser) {
      return this.#browser;
    }
    if (!this.#launching) {
      this.#launching = this.#launch().finally(() => {
        this.#launching = undefined;
      });
    }
    return await this.#launching;
  }

  async #launch(): Promise<Browser> {
    await this.cleanupUserDataDirs();

    let launchArgs: string[] = [];
    // The renderer runs card code from any realm, so the sandbox stays on
    // except in two cases:
    // - On Linux, for the reasons `chromeSandboxEnabled` gives. The deployed
    //   prerenderer is a Linux ECS task, and there the boundary is the task
    //   itself: a separate ECS task, isolated from the realm-server.
    // - Whenever the V8 `--prof` diagnostic is on. The renderer has to write its
    //   log to disk, which the sandbox blocks.
    if (!chromeSandboxEnabled() || v8ProfEnabled()) {
      launchArgs.push(...CHROME_NO_SANDBOX_ARGS);
    }

    // When the realm-server speaks HTTPS (local dev with a mkcert leaf
    // cert), Chromium needs to be told to accept it. mkcert's root CA
    // may or may not be in the system trust store depending on whether
    // the dev ran `mkcert -install`. Puppeteer's bundled Chromium uses
    // its own NSS DB that mkcert doesn't always touch, so we relax cert
    // checks unconditionally for the prerender path. Safe: the origin
    // is fixed by REALM_BASE_URL and the connection is loopback-only.
    //
    // Chrome 144+ silently demotes `--ignore-certificate-errors` to a
    // dev-only flag unless paired with `--allow-insecure-localhost`.
    // Without the pair, every TLS connection to localhost gets
    // terminated with ERR_CONNECTION_CLOSED (visible upstream as a
    // hung wait-for-host-standby probe).
    //
    // Gated on https + a loopback hostname so the relaxation only
    // fires in local dev / CI. Production hits real hostnames with
    // real CA-signed certs and must keep strict validation.
    if (isHttpsLoopback(process.env.REALM_BASE_URL)) {
      launchArgs.push(
        '--ignore-certificate-errors',
        '--allow-insecure-localhost',
      );
    }

    // Chrome 157 hosts each window's omnibox popup in its own WebUI renderer
    // (`--type=renderer --top-chrome-webui`, target
    // `chrome://omnibox-popup.top-chrome/`), one per BrowserContext window,
    // so every pooled context carries a renderer that serves no page.
    // Puppeteer adds both features to its default `--disable-features` from
    // 25.5.0 on; below that, this flag is what turns them off. Puppeteer
    // merges it into its own `--disable-features` list.
    launchArgs.push(`--disable-features=${CHROME_DISABLED_UI_FEATURES}`);

    // WebGL renders on SwiftShader, Chrome's software rasterizer, chosen
    // explicitly. Captures such as the 3D model still need a WebGL context,
    // and a headless Chrome from 159 on gives a page none at all unless a
    // renderer is named: it no longer falls back to SwiftShader by itself.
    // `swiftshader-webgl`, not `swiftshader`: the latter moves compositing
    // onto SwiftShader as well, which changes every capture's pixels and
    // makes a clip differ from the same region of a fullPage capture. This
    // deliberately lets card code reach SwiftShader WebGL, as Chrome's
    // fallback did before 159; the ECS task is the boundary (see above).
    launchArgs.push('--use-angle=swiftshader-webgl');

    let extraArgs =
      process.env.PUPPETEER_CHROME_ARGS?.split(/\s+/).filter(Boolean);
    if (extraArgs && extraArgs.length > 0) {
      launchArgs.push(...extraArgs);
    }

    // Diagnostic (off by default): arm V8's kernel-signal CPU sampler
    // (`--prof`) in the renderer at launch. The SIGPROF timer preempts the
    // thread on a schedule it can't refuse, so it samples a CPU-pegged
    // loop — even one stuck in a non-yielding NATIVE call where
    // `Debugger.pause` can't get a back-edge — and it never needs the
    // pegged thread to service a CDP `stop`. The cost: it samples EVERY
    // render, so it can perturb a timing-sensitive wedge; enable it only
    // for a run that needs the native-peg fallback. Per-pid logfile so
    // concurrent renderer processes don't clobber one another; the timeout
    // path post-processes the log into the prerender-server logs.
    // Always sweep stale --prof logs from the container's ephemeral /tmp
    // (no EFS here — the only filesystem is the container's), even when
    // disabled, so flipping the flag off + restarting cleans up the prior
    // "on" period's logs. Arm the sampler itself only when enabled.
    await prepareV8ProfForLaunch();
    if (v8ProfEnabled()) {
      launchArgs.push(`--js-flags=${v8ProfJsFlags()}`);
    }

    this.#browser = await this.#launchChrome({
      timeout: BROWSER_LAUNCH_TIMEOUT_MS,
      protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
      headless: process.env.BOXEL_SHOW_PRERENDER !== 'true',
      ...(launchArgs.length > 0 ? { args: launchArgs } : {}),
      ...(process.env.PUPPETEER_EXECUTABLE_PATH
        ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH }
        : {}),
    });

    this.#browserUserDataDir = this.#extractUserDataDir(this.#browser);
    await this.#logBrowserVersion(this.#browser);
    return this.#browser;
  }

  // Records which browser binary, at which version, a running prerenderer
  // actually launched. The installed Chrome can differ from both the Puppeteer
  // release and the Dockerfile (a cached image layer keeps an older browser),
  // so this log line is the record of what a deployment runs.
  async #logBrowserVersion(browser: Browser): Promise<void> {
    let executable = browser.process()?.spawnfile ?? 'unknown executable';
    try {
      log.info(`Launched browser ${await browser.version()} (${executable})`);
    } catch (e) {
      log.warn(
        `Launched browser (${executable}) but could not read its version:`,
        e,
      );
    }
  }

  // The running Chrome's browser-process pid, without launching one. Undefined
  // before the first launch, between a close and the relaunch, and when
  // Puppeteer connected to a browser it didn't spawn.
  browserPid(): number | undefined {
    return this.#browser?.process()?.pid;
  }

  // SIGKILLs the running Chrome without waiting on it. Used when Chrome has
  // stopped answering CDP, where a graceful close would wait out the protocol
  // timeout. The browser handle stays until `restartBrowser` replaces it, and
  // its close then has no live process to wait on.
  killBrowserProcess(): void {
    let proc = this.#browser?.process();
    if (proc && proc.exitCode === null && !proc.killed) {
      try {
        proc.kill('SIGKILL');
      } catch (e) {
        log.warn('Error killing browser process:', e);
      }
    }
  }

  // Whether the running Chrome answers a browser-level CDP call within
  // `timeoutMs`. `Browser.getVersion` is served by the browser process, not a
  // renderer, so a tab pegged by card code does not make it late; a browser
  // that stops answering it stops answering the `Target.*` calls a teardown
  // needs as well. The command is sent on a session of its own rather than
  // through `browser.version()`, which answers from Puppeteer's cache after
  // its first call and so never reaches Chrome again. With no browser running
  // there is nothing to answer, and nothing to kill, so that reads as
  // responsive.
  async answersWithin(timeoutMs: number): Promise<boolean> {
    let browser = this.#browser;
    if (!browser) {
      return true;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        browser
          .target()
          .createCDPSession()
          .then((session) =>
            session
              .send('Browser.getVersion')
              .finally(() => void session.detach().catch(() => undefined)),
          )
          .then(
            () => true,
            () => false,
          ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async restartBrowser(): Promise<void> {
    await this.#closeBrowser();
    await this.cleanupUserDataDirs();
  }

  async stop(): Promise<void> {
    await this.#closeBrowser();
    await this.cleanupUserDataDirs();
  }

  async cleanupUserDataDirs(): Promise<void> {
    let activeDir = this.#browserUserDataDir;
    if (!activeDir && this.#browser) {
      // If Puppeteer is running but we cannot locate its profile, avoid deleting.
      log.warn(
        'Cannot locate active browser user data directory; skipping cleanup to avoid deleting active profile',
      );
      return;
    }

    await this.#terminateOrphanedChromeProcesses(activeDir);

    let tmpRoot: string;
    try {
      tmpRoot = tmpdir();
    } catch (_e) {
      return;
    }

    let entries;
    try {
      entries = await fs.readdir(tmpRoot, { withFileTypes: true });
    } catch (_e) {
      return;
    }

    let now = Date.now();
    for (let entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!entry.name.startsWith(PUPPETEER_PROFILE_PREFIX)) continue;

      let dirPath = path.join(tmpRoot, entry.name);
      if (activeDir && path.resolve(dirPath) === path.resolve(activeDir)) {
        continue;
      }

      let stat;
      try {
        stat = await fs.stat(dirPath);
      } catch (_e) {
        continue;
      }
      if (now - stat.mtimeMs < USER_DATA_MAX_AGE_MS) continue;

      try {
        await fs.rm(dirPath, { recursive: true, force: true });
      } catch (e) {
        log.debug('Unable to remove user data dir %s:', dirPath, e);
      }
    }
  }

  async #terminateOrphanedChromeProcesses(activeDir?: string): Promise<void> {
    let orphaned = await this.#findOrphanedChromeProcesses(activeDir);
    if (orphaned.length === 0) {
      return;
    }
    log.warn(
      'Terminating %s orphaned Chrome process(es) tied to stale Puppeteer profiles',
      orphaned.length,
    );
    for (let { pid } of orphaned) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch (_e) {
        // best-effort; process may have already exited
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    for (let { pid } of orphaned) {
      if (this.#isProcessAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (_e) {
          // best-effort; process may have already exited
        }
      }
    }
  }

  async #findOrphanedChromeProcesses(
    activeDir?: string,
  ): Promise<Array<{ pid: number; userDataDir: string }>> {
    let procEntries: string[];
    try {
      procEntries = await fs.readdir('/proc');
    } catch (_e) {
      // /proc traversal is Linux-only; use `ps` table parsing on macOS and
      // other platforms that don't expose procfs.
      return this.#findOrphanedChromeProcessesViaPs(activeDir);
    }
    let orphaned: Array<{ pid: number; userDataDir: string }> = [];
    let tmpRoot = tmpdir();
    for (let entry of procEntries) {
      if (!/^\d+$/.test(entry)) continue;
      let pid = Number(entry);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      let cmdline = await this.#readProcessCmdline(pid);
      if (!cmdline) continue;
      let userDataDir = this.#extractUserDataDirFromCmdline(cmdline);
      if (!userDataDir) continue;
      if (!path.basename(userDataDir).startsWith(PUPPETEER_PROFILE_PREFIX)) {
        continue;
      }
      if (!path.resolve(userDataDir).startsWith(path.resolve(tmpRoot))) {
        continue;
      }
      if (activeDir && path.resolve(userDataDir) === path.resolve(activeDir)) {
        continue;
      }
      let ppid = await this.#readParentPid(pid);
      if (ppid === undefined) continue;
      if (await this.#isOrphanedParent(ppid)) {
        orphaned.push({ pid, userDataDir });
      }
    }
    return orphaned;
  }

  async #findOrphanedChromeProcessesViaPs(
    activeDir?: string,
  ): Promise<Array<{ pid: number; userDataDir: string }>> {
    let processTable = await this.#readProcessTableViaPs();
    if (processTable.length === 0) {
      return [];
    }

    let processByPid = new Map<number, { ppid: number; cmdline: string }>();
    for (let processInfo of processTable) {
      processByPid.set(processInfo.pid, {
        ppid: processInfo.ppid,
        cmdline: processInfo.cmdline,
      });
    }

    let orphaned: Array<{ pid: number; userDataDir: string }> = [];
    let tmpRoot = tmpdir();
    for (let { pid, ppid, cmdline } of processTable) {
      if (!cmdline) continue;
      let userDataDir = this.#extractUserDataDirFromCmdline(cmdline);
      if (!userDataDir) continue;
      if (!path.basename(userDataDir).startsWith(PUPPETEER_PROFILE_PREFIX)) {
        continue;
      }
      if (!path.resolve(userDataDir).startsWith(path.resolve(tmpRoot))) {
        continue;
      }
      if (activeDir && path.resolve(userDataDir) === path.resolve(activeDir)) {
        continue;
      }
      if (this.#isOrphanedParentFromProcessTable(ppid, processByPid)) {
        orphaned.push({ pid, userDataDir });
      }
    }
    return orphaned;
  }

  async #readProcessTableViaPs(): Promise<
    Array<{ pid: number; ppid: number; cmdline: string }>
  > {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,command=']));
    } catch (_e) {
      return [];
    }
    let rows = stdout.split('\n');
    let processTable: Array<{ pid: number; ppid: number; cmdline: string }> =
      [];
    for (let row of rows) {
      let trimmed = row.trim();
      if (!trimmed) continue;
      let match = trimmed.match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!match) continue;
      let pid = Number(match[1]);
      let ppid = Number(match[2]);
      let cmdline = match[3];
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (!Number.isInteger(ppid) || ppid < 0) continue;
      processTable.push({ pid, ppid, cmdline });
    }
    return processTable;
  }

  #isOrphanedParentFromProcessTable(
    ppid: number,
    processByPid: Map<number, { ppid: number; cmdline: string }>,
  ): boolean {
    if (ppid <= 1) {
      return true;
    }
    let parent = processByPid.get(ppid);
    if (!parent || !parent.cmdline) {
      return true;
    }
    return parent.cmdline.includes('systemd --user');
  }

  async #readProcessCmdline(pid: number): Promise<string | undefined> {
    try {
      let raw = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
      if (!raw) {
        return undefined;
      }
      return raw.split('\0').join(' ').trim();
    } catch (_e) {
      return undefined;
    }
  }

  async #readParentPid(pid: number): Promise<number | undefined> {
    try {
      let status = await fs.readFile(`/proc/${pid}/status`, 'utf8');
      let match = status.match(/^PPid:\s+(\d+)$/m);
      if (!match) {
        return undefined;
      }
      return Number(match[1]);
    } catch (_e) {
      return undefined;
    }
  }

  async #isOrphanedParent(ppid: number): Promise<boolean> {
    if (ppid <= 1) {
      return true;
    }
    let parentCmdline = await this.#readProcessCmdline(ppid);
    if (!parentCmdline) {
      return true;
    }
    return parentCmdline.includes('systemd --user');
  }

  #isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (_e) {
      return false;
    }
  }

  #extractUserDataDirFromCmdline(cmdline: string): string | undefined {
    let split = cmdline.split(/\s+/);
    for (let i = 0; i < split.length; i++) {
      let arg = split[i];
      let match = arg.match(/^--user-data-dir=(.*)$/);
      if (match?.[1]) {
        return match[1];
      }
      if (arg === '--user-data-dir' && split[i + 1]) {
        return split[i + 1];
      }
    }
    return undefined;
  }

  #extractUserDataDir(browser: Browser | null): string | undefined {
    let args = browser?.process()?.spawnargs;
    if (!args) {
      return undefined;
    }
    for (let i = 0; i < args.length; i++) {
      let arg = args[i];
      if (typeof arg !== 'string') continue;
      let match = arg.match(/^--user-data-dir=(.*)$/);
      if (match?.[1]) {
        return match[1];
      }
      if (arg === '--user-data-dir' && typeof args[i + 1] === 'string') {
        return args[i + 1];
      }
    }
    return undefined;
  }

  async #closeBrowser(): Promise<void> {
    if (this.#launching) {
      try {
        await this.#launching;
      } catch (_e) {
        // A launch that failed left no browser to close.
      }
    }
    if (!this.#browser) {
      return;
    }
    let proc = this.#browser.process();
    try {
      await this.#browser.close();
    } catch (e) {
      log.warn('Error closing browser:', e);
    } finally {
      if (proc && proc.exitCode === null && !proc.killed) {
        try {
          proc.kill('SIGKILL');
        } catch (_e) {
          // best-effort cleanup
        }
      }
      this.#browser = null;
      this.#browserUserDataDir = undefined;
    }
  }
}

// Where realm-historian runs, and how the harness runs a step there: over
// ECS Exec on the staging historian task, or as a local process beside the
// dev stack. Both run `remote.ts` and the package's scripts from the
// realm-historian package directory, with that environment's database.

import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const REMOTE = join(here, '..', 'remote.ts');

export interface Target {
  name: 'local' | 'staging';
  // Runs a shell script where realm-historian runs, from its package
  // directory, and returns its output.
  sh(script: string): Promise<string>;
  // Runs remote.ts with these arguments and returns its result document.
  remote<T = unknown>(args: string[]): Promise<T>;
  // Runs remote.ts and returns everything it printed.
  remoteOutput(args: string[]): Promise<string>;
}

function run(
  command: string,
  args: string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env ?? process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    let timer = options.timeoutMs
      ? setTimeout(() => child.kill('SIGTERM'), options.timeoutMs)
      : undefined;
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export function aws(
  profile: string,
  args: string[],
  timeoutMs = 120_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'aws',
      ['--profile', profile, '--region', 'us-east-1', ...args],
      { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs },
      (error, stdout, stderr) =>
        error
          ? reject(
              new Error(
                `aws ${args.slice(0, 2).join(' ')}: ${stderr || error.message}`,
              ),
            )
          : resolve(stdout),
    );
  });
}

function parseResult<T>(output: string): T {
  let line = output
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.startsWith('RH-RESULT '));
  if (!line) {
    throw new Error(`no result in output:\n${output.slice(-2000)}`);
  }
  let value = JSON.parse(line.slice('RH-RESULT '.length));
  if (value && typeof value === 'object' && 'error' in value) {
    throw new Error(`remote step failed: ${value.error}`);
  }
  return value as T;
}

// Local: the dev stack's database through `mise exec`, and the history root
// the dev stack's realm-historian records into.
export function localTarget(options: {
  checkout: string;
  realmsRoot: string;
}): Target {
  let packageDir = join(options.checkout, 'packages/realm-historian');
  let env = {
    ...process.env,
    RH_PACKAGE_DIR: packageDir,
    RH_REALMS_ROOT: options.realmsRoot,
    RH_HISTORY_ROOT: join(
      homedir(),
      '.local/share/boxel/realm-history/localhost_4201',
    ),
  };
  let sh = async (script: string) => {
    let { code, stdout, stderr } = await run(
      'mise',
      ['exec', '--', 'sh', '-c', `cd '${packageDir}' && ${script}`],
      { env },
    );
    if (code !== 0) {
      throw new Error(`local step exited ${code}: ${stderr}\n${stdout}`);
    }
    return stdout + stderr;
  };
  return {
    name: 'local',
    sh,
    async remoteOutput(args) {
      let quoted = args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
      return await sh(`NODE_NO_WARNINGS=1 node '${REMOTE}' ${quoted} || true`);
    },
    async remote(args) {
      return parseResult(await this.remoteOutput(args));
    },
  };
}

// Staging: ECS Exec into the running historian task. Each call looks the
// task up again, since a deploy replaces it. Scripts travel inline, gzipped
// and base64-encoded, because ECS Exec has no file copy.
export function stagingTarget(options: { awsProfile: string }): Target {
  let cluster = 'staging';
  let service = 'boxel-realm-historian-staging';
  let container = 'boxel-realm-historian';
  let packageDir = '/realm-server/packages/realm-historian';

  async function taskArn(): Promise<string> {
    let out = await aws(options.awsProfile, [
      'ecs',
      'list-tasks',
      '--cluster',
      cluster,
      '--service-name',
      service,
      '--desired-status',
      'RUNNING',
      '--output',
      'json',
    ]);
    let arns = JSON.parse(out).taskArns as string[];
    if (arns.length !== 1) {
      throw new Error(
        `expected one running historian task, found ${arns.length}`,
      );
    }
    return arns[0];
  }

  let sh = async (script: string) => {
    let payload = gzipSync(
      `cd ${packageDir} && export RH_PACKAGE_DIR=${packageDir}\n${script}\n`,
    ).toString('base64');
    let task = await taskArn();
    let { code, stdout, stderr } = await run(
      'script',
      [
        '-q',
        '/dev/null',
        'aws',
        '--profile',
        options.awsProfile,
        '--region',
        'us-east-1',
        'ecs',
        'execute-command',
        '--cluster',
        cluster,
        '--task',
        task,
        '--container',
        container,
        '--interactive',
        '--command',
        `sh -c 'echo ${payload} | base64 -d | gunzip | sh'`,
      ],
      { timeoutMs: 15 * 60_000 },
    );
    if (code !== 0 && !stdout.includes('RH-RESULT')) {
      throw new Error(
        `ECS Exec exited ${code}: ${stderr}\n${stdout.slice(-2000)}`,
      );
    }
    return stdout;
  };

  return {
    name: 'staging',
    sh,
    async remoteOutput(args) {
      let source = gzipSync(readFileSync(REMOTE)).toString('base64');
      let quoted = args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
      // The file goes to /tmp and is removed once it has run; it resolves
      // the package's dependencies through RH_PACKAGE_DIR.
      return await sh(
        `echo ${source} | base64 -d | gunzip > /tmp/rh-remote.ts && ` +
          `NODE_NO_WARNINGS=1 node /tmp/rh-remote.ts ${quoted}; rm -f /tmp/rh-remote.ts`,
      );
    },
    async remote(args) {
      return parseResult(await this.remoteOutput(args));
    },
  };
}

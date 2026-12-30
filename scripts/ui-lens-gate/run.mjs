// Runs the UI lens over one UI diff in a separate, read-only Claude Code or
// Codex on the person's own subscription, checks that the run is complete, and
// saves the result under the diff's key.

import { spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';

import { missingAnswers, RESULT_SCHEMA, toolOutput, unread } from './check.mjs';
import { run } from './diff.mjs';
import { numberHits } from './hits.mjs';
import { CACHE, loadRules } from './rules.mjs';

const TIME_LIMIT = 10 * 60 * 1000;

// Anything that would bill an API key or another provider in place of the
// signed-in subscription.
const BILLING_VARIABLE =
  /^(?:ANTHROPIC_|OPENAI_|CODEX_API_KEY$|CODEX_ACCESS_TOKEN$|CLAUDE_CODE_USE_|AWS_BEARER_TOKEN_BEDROCK$)/;

export function subscriptionEnv(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !BILLING_VARIABLE.test(name)),
  );
}

// Stops every CLI in progress, for when the plugin unloads. They run in process
// groups of their own, so nothing else would end them.
const stops = new Set();
let stopped = false;
export function stopRuns() {
  stopped = true;
  for (let stop of stops) {
    stop();
  }
}

// Runs a CLI to its end. `timedOut` says it was stopped at the limit.
async function execute(
  command,
  args,
  { cwd, stdin = '', timeout = TIME_LIMIT },
) {
  if (stopped) {
    throw new Error('the plugin unloaded');
  }
  return new Promise((resolve) => {
    let child = spawn(command, args, {
      cwd,
      env: subscriptionEnv(process.env),
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let signal = (name) => {
      try {
        // The group, so commands the CLI started stop too.
        process.kill(-child.pid, name);
      } catch {
        // It ended on its own.
      }
    };
    let stop = () => signal('SIGKILL');
    stops.add(stop);
    let forced;
    let timer = setTimeout(() => {
      timedOut = true;
      signal('SIGTERM');
      forced = setTimeout(() => signal('SIGKILL'), 5000);
    }, timeout);
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      stops.delete(stop);
      resolve({ code: -1, stdout, stderr: String(error), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(forced);
      stops.delete(stop);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

const CLIS = {
  claude: {
    signIn: 'run `claude auth login` and sign in with a Claude subscription',
    async signedIn() {
      let { stdout } = await execute('claude', ['auth', 'status'], {
        timeout: 20_000,
      });
      try {
        let status = JSON.parse(stdout);
        return Boolean(
          status.loggedIn &&
          status.authMethod === 'claude.ai' &&
          status.apiProvider === 'firstParty' &&
          status.subscriptionType,
        );
      } catch {
        return false;
      }
    },
    async review(prompt, { cwd }) {
      let args = [
        '-p',
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--output-format',
        'stream-json',
        '--verbose',
        '--json-schema',
        JSON.stringify(RESULT_SCHEMA),
        '--add-dir',
        CACHE,
        '--tools',
        'Read,Grep,Glob,Bash',
        // No Bash rule: Claude Code runs only the read-only git calls it knows,
        // and `git diff:*` would also allow `git diff --output=<file>`.
        '--allowedTools',
        'Read,Grep,Glob',
      ];
      let done = await execute('claude', args, { cwd, stdin: prompt });
      let final = done.stdout
        .split('\n')
        .filter((line) => line.includes('"type":"result"'))
        .map((line) => JSON.parse(line))
        .at(-1);
      return {
        ...done,
        result: final?.is_error ? undefined : final?.structured_output,
        message: final?.is_error ? String(final.result) : done.stderr,
      };
    },
  },
  codex: {
    signIn: 'run `codex login` and sign in with ChatGPT',
    async signedIn() {
      let { stdout, stderr } = await execute('codex', ['login', 'status'], {
        timeout: 20_000,
      });
      return /Logged in using ChatGPT/.test(stdout + stderr);
    },
    async review(prompt, { cwd, scratch }) {
      let schema = join(scratch, 'schema.json');
      let out = join(scratch, 'out.json');
      await writeFile(schema, JSON.stringify(RESULT_SCHEMA));
      let args = [
        'exec',
        '--ignore-user-config',
        '-s',
        'read-only',
        '--ephemeral',
        '--no-subagents',
        '--json',
        '--output-schema',
        schema,
        '-o',
        out,
        '-C',
        cwd,
        '-',
      ];
      let done = await execute('codex', args, { cwd, stdin: prompt });
      let result;
      try {
        result = JSON.parse(await readFile(out, 'utf8'));
      } catch {
        // No final answer.
      }
      let errors = done.stdout
        .split('\n')
        .filter((line) => /"type":"(?:error|turn\.failed)"/.test(line));
      return { ...done, result, message: errors.at(-1) ?? done.stderr };
    },
  },
};

const AT_LIMIT = /usage limit|rate limit|limit reached|hit your limit/i;

export function buildPrompt({ base, head }, files, hits, rules) {
  let rule = (name) => rules.files[name];
  let named = (names) => names.map((name) => `- ${rule(name)}`).join('\n');
  let contracts = Object.keys(rules.files).filter(
    (name) =>
      name !== 'gts-component-conventions' ||
      files.some((file) => file.endsWith('.gts')),
  );
  return `Run the full UI lens on one UI diff. You are a read-only reviewer: never edit files, post anything, use the web, run a server, or start other agents.

Diff: git diff ${base} ${head} -- <path>. The working tree may be another commit, so read the reviewed code only with git show ${head}:<path>, git diff, and git grep <pattern> ${head} -- <path>.

UI files to review:
${files.map((file) => `- ${file}`).join('\n')}

First read each of these in full, in as many parts as it takes. They are the rule book:
${named(contracts)}

ui-lens.md says how to run the review. Use the copies above wherever it names a skill, a plugin or a token file, and skip its installation steps.

Then read every UI file listed in full at ${head}, and run steps 0-9 of the UI review procedure and all six better-interface domains over it, plus the removed side of the diff. No app is running: list each check that needs a rendered page under unverified.

A search already found these step-0 hits. Answer every number with its disposition: the finding it is, or why it is left. Add hits the search can't find to the findings.
${hits.map(({ number, path, line, pattern, text }) => `${number}. ${path}:${line} [${pattern}] ${text}`).join('\n') || '(none)'}

Return the structured result: every file by its exact path, every step 0-9, every domain by its skill name (such as better-layout), every hit number, and the findings. Where there is no finding, say what you checked. Set introduced to false for a problem the diff didn't write.`;
}

async function review(cli, diff, files, rules) {
  let sources = await Promise.all(
    files.map(async (path) => ({
      path,
      source: await run('git', ['show', `${diff.head}:${path}`], diff.cwd),
    })),
  );
  let hits = numberHits(sources);
  let scratch = await mkdtemp(join(tmpdir(), 'ui-lens-'));
  try {
    let prompt = buildPrompt(diff, files, hits, rules);
    let done = await CLIS[cli].review(prompt, { cwd: diff.cwd, scratch });
    if (done.timedOut) {
      return { reason: 'the run took longer than 10 minutes' };
    }
    if (!done.result) {
      let message = done.message.trim().slice(0, 300);
      return {
        reason: `${cli} stopped: ${message}`,
        atLimit: AT_LIMIT.test(done.message),
      };
    }
    let texts = Object.fromEntries(
      sources.map(({ path, source }) => [path, source]),
    );
    for (let [name, path] of Object.entries(rules.files)) {
      if (prompt.includes(path)) {
        texts[name] = await readFile(path, 'utf8');
      }
    }
    let notRead = unread(texts, toolOutput(done.stdout));
    let problems = missingAnswers(done.result, { files, hits });
    if (notRead.length) {
      problems.push(`didn't read ${notRead.join(', ')} in full`);
    }
    if (problems.length) {
      return { reason: problems.join('; ') };
    }
    let answers = new Map(
      done.result.hits.map((hit) => [hit.number, hit.disposition]),
    );
    return {
      result: {
        ...done.result,
        hits: hits.map((hit) => ({
          ...hit,
          disposition: answers.get(hit.number),
        })),
      },
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// One CLI run over a group of files, with the reason when it isn't complete.
async function attempt(...args) {
  try {
    return await review(...args);
  } catch (error) {
    // Kept as a failed run, or every review would start another.
    return { reason: `the run failed: ${error.message}` };
  }
}

function merge(results) {
  let all = (name) => results.flatMap((result) => result[name]);
  return {
    files: all('files'),
    steps: all('steps'),
    domains: all('domains'),
    hits: all('hits').map((hit, i) => ({ ...hit, number: i + 1 })),
    findings: all('findings'),
    unverified: [...new Set(all('unverified'))],
  };
}

function resultPath(key) {
  return join(CACHE, 'runs', `${key}.json`);
}

export async function savedRun(key) {
  try {
    return JSON.parse(await readFile(resultPath(key), 'utf8'));
  } catch {
    return undefined;
  }
}

async function save(record) {
  let path = resultPath(record.key);
  await mkdir(join(CACHE, 'runs'), { recursive: true });
  await writeFile(`${path}.${process.pid}`, JSON.stringify(record, null, 2));
  await rename(`${path}.${process.pid}`, path);
  return record;
}

// The full run for a UI diff: every signed-in CLI in turn, each with one retry
// in two smaller groups. Returns the saved record, `complete` or not.
export async function runLens(diff) {
  let started = Date.now();
  // An earlier failure isn't this run's answer.
  await rm(resultPath(diff.key), { force: true });
  let record = {
    key: diff.key,
    repo: diff.repo,
    head: diff.head,
    files: diff.files,
  };
  // A run cut short by an unload isn't a failed one: the next review starts over.
  let finish = async (outcome) =>
    stopped ||
    save({
      ...record,
      ...outcome,
      seconds: Math.round((Date.now() - started) / 1000),
    });
  let rules;
  try {
    rules = await loadRules();
  } catch (error) {
    return finish({
      complete: false,
      reason: `the rules couldn't be loaded: ${error.message}`,
    });
  }
  let reasons = [];
  for (let cli of Object.keys(CLIS)) {
    if (!(await CLIS[cli].signedIn())) {
      reasons.push(
        `${cli} has no subscription signed in (${CLIS[cli].signIn})`,
      );
      continue;
    }
    let first = await attempt(cli, diff, diff.files, rules);
    if (first.result) {
      return finish({
        complete: true,
        cli,
        versions: rules.versions,
        result: first.result,
      });
    }
    reasons.push(first.reason);
    if (first.atLimit) {
      continue;
    }
    let half = Math.ceil(diff.files.length / 2);
    let groups = [diff.files.slice(0, half), diff.files.slice(half)].filter(
      (g) => g.length,
    );
    let retries = await Promise.all(
      groups.map((group) => attempt(cli, diff, group, rules)),
    );
    if (retries.every(({ result }) => result)) {
      let result = merge(retries.map((retry) => retry.result));
      return finish({ complete: true, cli, versions: rules.versions, result });
    }
    reasons.push(
      ...retries.flatMap(({ reason }) => (reason ? [`retry: ${reason}`] : [])),
    );
  }
  return finish({ complete: false, reason: reasons.join('. ') });
}

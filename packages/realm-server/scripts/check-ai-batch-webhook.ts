// Checks that a deployed realm server verifies OpenRouter's batch completion
// webhook with the right signing secret, end to end: it submits a one-request
// probe batch to OpenRouter with a `callback_url` on the environment's
// callback route that OpenRouter has never seen, waits for
// the batch to end, and reads the realm server's log for the delivery's
// outcome. It reports one of:
//
//   verified            the stored secret verifies OpenRouter's signature
//   signature mismatch  the delivery was refused, with the check that failed
//   no secret           the platform secret isn't set
//   no delivery seen    no log line names the probe batch
//
// A probe batch has no `ai_batches` row, so the settle job's reconcile pass in
// every environment that shares the OpenRouter workspace reports it about 30
// minutes later. The script prints the commands that dismiss it; `dismiss`
// runs them.
//
//   check <staging|production>
//     OPENROUTER_API_KEY  a key of the OpenRouter workspace the platform
//                         submits batches through
//     AWS_PROFILE         a profile that can read the environment's
//                         realm-server log group
//     --model <id>        the probe's model (default openai/gpt-4.1-mini). A
//                         batch that fails or expires sends a webhook too.
//
//   dismiss <staging|production> <batch id>...
//     GRAFANA_SECRET      the environment's Grafana secret
//
//   capture <callback url> [--model <id>]
//     OPENROUTER_API_KEY  as for `check`
//     Submits a probe batch whose `callback_url` is a request inbox (such as
//     webhook.site) instead of a realm server, so the inbox shows the
//     delivery's exact header and body for `verify-capture`. The probe needs
//     the same cleanup as `check`'s.
//
//   verify-capture <header> <body file>
//     Checks a captured delivery against a secret typed at a hidden prompt,
//     offline, and prints which check fails.

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { readFileSync } from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  AI_BATCH_CALLBACK_PROBE_PARAM,
  AI_BATCH_WEBHOOK_LOG,
  OPENROUTER_BATCHES_URL,
  UNRECORDED_AI_BATCH_MESSAGE,
  aiBatchCallbackURL,
  describeSignatureRefusal,
  openRouterBatchSubmitBody,
  openRouterBatchURL,
  readOpenRouterBatch,
  verifyOpenRouterSignature,
} from '../lib/openrouter-batches.ts';

const ENVIRONMENTS = {
  staging: {
    serverURL: 'https://realms-staging.stack.cards',
    logGroup: 'ecs-boxel-realm-server-staging',
  },
  production: {
    serverURL: 'https://app.boxel.ai',
    logGroup: 'ecs-boxel-realm-server-production',
  },
} as const;
type Environment = keyof typeof ENVIRONMENTS;

const FINAL_STATES = new Set(['completed', 'failed', 'expired', 'cancelled']);
const BATCH_POLL_MS = 10_000;
const BATCH_WAIT_MS = 30 * 60_000;
const LOG_POLL_MS = 15_000;
// OpenRouter delivers within seconds of the batch ending; the log reaches
// CloudWatch a little after that.
const LOG_WAIT_MS = 5 * 60_000;

const run = promisify(execFile);

function usage(): never {
  console.error(
    [
      'usage:',
      '  check-ai-batch-webhook.ts check <staging|production> [--model <id>]',
      '  check-ai-batch-webhook.ts capture <https callback url> [--model <id>]',
      '  check-ai-batch-webhook.ts dismiss <staging|production> <batch id>...',
      '  check-ai-batch-webhook.ts verify-capture <header> <body file>',
    ].join('\n'),
  );
  process.exit(2);
}

function environment(name: string | undefined): Environment {
  if (name !== 'staging' && name !== 'production') {
    usage();
  }
  return name;
}

function required(name: string): string {
  let value = process.env[name];
  if (!value) {
    console.error(`${name} is required`);
    process.exit(2);
  }
  return value;
}

function sleep(ms: number) {
  return new Promise((wake) => setTimeout(wake, ms));
}

async function submitProbe(
  apiKey: string,
  model: string,
  callbackURL: string,
): Promise<string> {
  let response = await fetch(OPENROUTER_BATCHES_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: openRouterBatchSubmitBody({
      model,
      callbackURL,
      requests: [
        {
          customId: 'webhook-probe',
          body: {
            messages: [{ role: 'user', content: 'Reply with OK.' }],
            max_tokens: 5,
          },
        },
      ],
    }),
  });
  let json = await response.json().catch(() => undefined);
  let batch = readOpenRouterBatch(json);
  if (!response.ok || !batch) {
    throw new Error(
      `OpenRouter refused the probe batch: ${response.status} ${JSON.stringify(json)}`,
    );
  }
  return batch.id;
}

async function waitForFinalStatus(
  apiKey: string,
  batchId: string,
): Promise<string> {
  let giveUpAt = Date.now() + BATCH_WAIT_MS;
  for (;;) {
    let response = await fetch(openRouterBatchURL(batchId), {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    let batch = response.ok
      ? readOpenRouterBatch(await response.json())
      : undefined;
    if (batch && FINAL_STATES.has(batch.status)) {
      return batch.status;
    }
    if (Date.now() > giveUpAt) {
      throw new Error(
        `batch ${batchId} didn't end within ${BATCH_WAIT_MS / 60_000} minutes (last read: ${batch?.status ?? response.status})`,
      );
    }
    console.log(`  batch is ${batch?.status ?? `unread (${response.status})`}`);
    await sleep(BATCH_POLL_MS);
  }
}

async function logLines(
  logGroup: string,
  batchId: string,
  since: number,
): Promise<string[]> {
  let { stdout } = await run('aws', [
    'logs',
    'filter-log-events',
    '--log-group-name',
    logGroup,
    '--start-time',
    String(since),
    '--filter-pattern',
    `"${batchId}"`,
    '--query',
    'events[].message',
    '--output',
    'json',
  ]);
  return JSON.parse(stdout || '[]') as string[];
}

type Outcome =
  | { kind: 'verified'; line: string }
  | { kind: 'signature mismatch'; line: string }
  | { kind: 'no secret'; line: string }
  | { kind: 'no delivery seen' };

function classify(lines: string[]): Outcome | undefined {
  for (let line of lines) {
    if (
      line.includes(AI_BATCH_WEBHOOK_LOG.verified) ||
      line.includes(AI_BATCH_WEBHOOK_LOG.noRecord)
    ) {
      return { kind: 'verified', line };
    }
    if (line.includes(AI_BATCH_WEBHOOK_LOG.refused)) {
      return { kind: 'signature mismatch', line };
    }
    if (line.includes(AI_BATCH_WEBHOOK_LOG.noSecret)) {
      return { kind: 'no secret', line };
    }
  }
  return undefined;
}

async function waitForDelivery(
  logGroup: string,
  batchId: string,
  since: number,
): Promise<Outcome> {
  let giveUpAt = Date.now() + LOG_WAIT_MS;
  for (;;) {
    let outcome = classify(await logLines(logGroup, batchId, since));
    if (outcome) {
      return outcome;
    }
    if (Date.now() > giveUpAt) {
      return { kind: 'no delivery seen' };
    }
    await sleep(LOG_POLL_MS);
  }
}

function dismissCommand(env: Environment, batchId: string): string {
  let url = new URL(
    '/_grafana-dismiss-unrecorded-ai-batch',
    ENVIRONMENTS[env].serverURL,
  );
  url.searchParams.set('batch', batchId);
  url.searchParams.set('reason', 'webhook signing-secret probe');
  return `curl -X POST -H "Authorization: Bearer $GRAFANA_SECRET" '${url.href}'`;
}

function printCleanup(batchId: string) {
  console.log(
    [
      '',
      `Clean up probe batch ${batchId}. About 30 minutes after it was submitted, the`,
      'reconcile pass in each environment that shares the OpenRouter workspace',
      'records it in unrecorded_ai_batches and reports it to Sentry. Then, from',
      'packages/realm-server:',
      '',
      ...(['staging', 'production'] as const).map(
        (env) =>
          `  GRAFANA_SECRET=<${env} Grafana secret> pnpm check-ai-batch-webhook dismiss ${env} ${batchId}`,
      ),
      '',
      `The Sentry issue "${UNRECORDED_AI_BATCH_MESSAGE}"`,
      `gets an event tagged ai-batch-id:${batchId} in each environment. That`,
      'issue holds every unrecorded batch, so resolve it only once the',
      "Automations dashboard's OpenRouter Batched AI with no record panel lists",
      'no other unresolved batch in that environment.',
    ].join('\n'),
  );
}

async function check(env: Environment, model: string) {
  let apiKey = required('OPENROUTER_API_KEY');
  let { serverURL, logGroup } = ENVIRONMENTS[env];
  let baseURL = aiBatchCallbackURL(serverURL);
  if (!baseURL) {
    throw new Error(`${serverURL} has no public callback URL`);
  }
  // OpenRouter signs a callback URL's deliveries with the workspace secret it
  // held when it first saw that URL, so the probe goes to a URL it has never
  // seen and is signed with the workspace's current secret. The server's own
  // submits name the stored secret in their URL for the same reason
  // (`callbackURLNamingSecret`), and a probe that verifies shows the
  // stored secret is the workspace's current one.
  let probeURL = new URL(baseURL);
  probeURL.searchParams.set(
    AI_BATCH_CALLBACK_PROBE_PARAM,
    randomBytes(6).toString('hex'),
  );
  let callbackURL = probeURL.href;
  // CloudWatch's clock and this one can differ a little.
  let since = Date.now() - 60_000;

  console.log(
    `Submitting a probe batch (${model}) with callback ${callbackURL}`,
  );
  let batchId = await submitProbe(apiKey, model, callbackURL);
  console.log(`  probe batch ${batchId}`);
  try {
    let status = await waitForFinalStatus(apiKey, batchId);
    console.log(`  batch ended ${status}; reading ${logGroup}`);
    let outcome = await waitForDelivery(logGroup, batchId, since);
    console.log(`\n${env}: ${outcome.kind}`);
    if ('line' in outcome) {
      console.log(`  ${outcome.line.trim()}`);
    }
    if (outcome.kind === 'no delivery seen') {
      console.log(
        `  No line in ${logGroup} names ${batchId} within ${LOG_WAIT_MS / 60_000} minutes of the batch ending. Check AWS_PROFILE's access to the log group, and whether OpenRouter delivered at all (a callback_url to a webhook.site inbox shows it).`,
      );
    }
    process.exitCode = outcome.kind === 'verified' ? 0 : 1;
  } finally {
    printCleanup(batchId);
  }
}

async function capture(callbackURL: string, model: string) {
  let apiKey = required('OPENROUTER_API_KEY');
  console.log(
    `Submitting a probe batch (${model}) with callback ${callbackURL}`,
  );
  let batchId = await submitProbe(apiKey, model, callbackURL);
  console.log(`  probe batch ${batchId}`);
  try {
    let status = await waitForFinalStatus(apiKey, batchId);
    console.log(
      `  batch ended ${status}. The inbox shows the delivery: save its body byte for byte and pass its X-OpenRouter-Signature to verify-capture.`,
    );
  } finally {
    printCleanup(batchId);
  }
}

async function dismiss(env: Environment, batchIds: string[]) {
  let secret = required('GRAFANA_SECRET');
  for (let batchId of batchIds) {
    let url = new URL(
      '/_grafana-dismiss-unrecorded-ai-batch',
      ENVIRONMENTS[env].serverURL,
    );
    url.searchParams.set('batch', batchId);
    url.searchParams.set('reason', 'webhook signing-secret probe');
    let response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}` },
    });
    console.log(
      `${env} ${batchId}: ${response.status} ${await response.text()}`,
    );
    // 200 dismissed it, and 409 means it was resolved already. Anything else
    // leaves the row open, so the command fails.
    if (response.status === 200 || response.status === 409) {
      continue;
    }
    process.exitCode = 1;
    if (response.status === 404) {
      console.log(
        `  No unrecorded_ai_batches row: the reconcile pass records it about 30 minutes after the batch was submitted. Run again then, or by hand: ${dismissCommand(env, batchId)}`,
      );
    }
  }
}

// A pasted value can arrive wrapped in a terminal's bracketed-paste markers
// (ESC [200~ … ESC [201~) or with surrounding whitespace, neither of which is
// part of a secret.
function cleanSecret(value: string): string {
  let esc = String.fromCharCode(27);
  return value
    .split(`${esc}[200~`)
    .join('')
    .split(`${esc}[201~`)
    .join('')
    .trim();
}

async function readHidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  let stdin = process.stdin;
  if (!stdin.isTTY) {
    let chunks: Buffer[] = [];
    for await (let chunk of stdin) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks)
      .toString('utf8')
      .replace(/\r?\n$/, '');
  }
  stdin.setRawMode(true);
  stdin.resume();
  let value = '';
  return await new Promise((resolve) => {
    let onData = (data: Buffer) => {
      for (let char of data.toString('utf8')) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          process.exit(130);
        }
        value = char === '\u007f' ? value.slice(0, -1) : value + char;
      }
    };
    stdin.on('data', onData);
  });
}

async function verifyCapture(header: string, bodyFile: string) {
  let rawBody = readFileSync(bodyFile);
  let secret = cleanSecret(await readHidden('Signing secret: '));
  console.log(`  read ${secret.length} characters`);
  let timestamp = /(?:^|,)\s*t=(\d+)/.exec(header)?.[1];
  // A capture is checked at the time it was signed, so its age doesn't fail it.
  let now = timestamp ? Number(timestamp) * 1000 : Date.now();
  let check = verifyOpenRouterSignature({ header, rawBody, secret, now });
  if (check.verified) {
    console.log(`MATCH (body ${rawBody.length} bytes)`);
    return;
  }
  console.log(
    `NO MATCH: ${describeSignatureRefusal(check)} (body ${rawBody.length} bytes)`,
  );
  process.exitCode = 1;
  if (check.reason !== 'mismatch') {
    return;
  }
  // The route uses the secret's text as the HMAC key. When that doesn't
  // match, say whether another reading of the same value would, since that
  // points at the verifier rather than the stored value.
  let encoding = otherKeyMatching(header, rawBody, secret);
  console.log(
    encoding
      ? `  The signature matches with the secret read as ${encoding}, not as typed.`
      : '  No other reading of the value (prefix removed, base64, hex) matches either.',
  );
}

function otherKeyMatching(
  header: string,
  rawBody: Buffer,
  secret: string,
): string | undefined {
  let t = /(?:^|,)\s*t=(\d+)/.exec(header)?.[1];
  let signatures = [...header.matchAll(/(?:^|,)\s*v1=([0-9a-f]{64})/gi)].map(
    (m) => Buffer.from(m[1], 'hex'),
  );
  if (!t || signatures.length === 0) {
    return undefined;
  }
  let prefix = /^[a-z]+_/i.exec(secret)?.[0];
  let rest = prefix ? secret.slice(prefix.length) : secret;
  let candidates: [string, Buffer][] = [
    ['base64', Buffer.from(secret, 'base64')],
    ...(/^[0-9a-f]+$/i.test(secret) && secret.length % 2 === 0
      ? ([['hex', Buffer.from(secret, 'hex')]] as [string, Buffer][])
      : []),
    ...(prefix
      ? ([
          [`text without the "${prefix}" prefix`, Buffer.from(rest, 'utf8')],
          [`base64 after the "${prefix}" prefix`, Buffer.from(rest, 'base64')],
          ...(/^[0-9a-f]+$/i.test(rest) && rest.length % 2 === 0
            ? [[`hex after the "${prefix}" prefix`, Buffer.from(rest, 'hex')]]
            : []),
        ] as [string, Buffer][])
      : []),
  ];
  for (let [name, key] of candidates) {
    if (key.length === 0) {
      continue;
    }
    let expected = createHmac('sha256', key)
      .update(Buffer.concat([Buffer.from(`${t},`, 'utf8'), rawBody]))
      .digest();
    if (signatures.some((signature) => timingSafeEqual(signature, expected))) {
      return name;
    }
  }
  return undefined;
}

function modelOption(args: string[]): string {
  let flag = args.indexOf('--model');
  return flag >= 0 && args[flag + 1] ? args[flag + 1] : 'openai/gpt-4.1-mini';
}

async function main() {
  let [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'check':
      await check(environment(rest[0]), modelOption(rest));
      break;
    case 'capture':
      if (!rest[0]?.startsWith('https://')) {
        usage();
      }
      await capture(rest[0], modelOption(rest));
      break;
    case 'dismiss': {
      let env = environment(rest[0]);
      if (rest.length < 2) {
        usage();
      }
      await dismiss(env, rest.slice(1));
      break;
    }
    case 'verify-capture':
      if (rest.length !== 2) {
        usage();
      }
      await verifyCapture(rest[0], rest[1]);
      break;
    default:
      usage();
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

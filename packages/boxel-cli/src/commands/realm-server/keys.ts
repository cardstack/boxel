import type { Command } from 'commander';
import { cliLog } from '../../lib/cli-log.ts';
import { FG_GREEN, RESET } from '../../lib/colors.ts';
import { checkKeyValueSource, readKeyValue } from '../../lib/key-value.ts';
import { prompt, resolveRealmSecretSeed } from '../../lib/prompt.ts';
import { operatorRequest } from '../../lib/seed-auth.ts';

export { readKeyValue, type KeyValueSource } from '../../lib/key-value.ts';

// `boxel realm-server keys`: the realm server's system keys, the platform's
// own vendor keys that `_request-forward` attaches, and with
// `--kind oauth-client` its platform clients, the OAuth apps Boxel registered
// with a vendor that connect mode offers everyone. Authorized with the realm
// secret seed. A value is typed at a masked prompt or read from stdin or a
// file, never taken as an argument, and no command prints one: the server
// never answers with a value. Every change to a system key or a platform
// client carries an operator note, which the server records in its history
// next to what it observed itself: the caller's address and when the operator
// token was signed. A name in a note is as the operator typed it; nothing
// verifies it.

export type SystemKeyAuthMethod = 'header' | 'url-parameter';
export type SystemKeyCreditStrategy = 'openrouter' | 'none';

export interface SystemKey {
  id: string;
  destination: string;
  authMethod: string;
  paramName: string | null;
  creditStrategy: string;
  supportsStreaming: boolean;
  hasValue: boolean;
  keyId: string | null;
  // The key's own response size cap in bytes; null when it takes the
  // system-key path's cap.
  responseSizeCap: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface SystemKeyChange {
  action: 'add' | 'replace' | 'delete' | 'set-response-cap';
  destination: string;
  note: string;
  keyId: string | null;
  // For `set-response-cap`, the cap it set, or null for one that cleared it.
  responseSizeCap: number | null;
  changedAt: string;
  clientAddress: string | null;
  tokenIssuedAt: string | null;
}

export interface SystemKeysOptions {
  realmServerUrl: string;
  realmSecretSeed: string;
  fetch?: typeof globalThis.fetch;
}

export interface NewSystemKey {
  destination: string;
  authMethod?: SystemKeyAuthMethod;
  paramName?: string;
  creditStrategy: SystemKeyCreditStrategy;
  supportsStreaming?: boolean;
  value: string;
  note: string;
}

export type SystemKeyKind = 'system' | 'oauth-client';

export interface PlatformClient {
  id: string;
  name: string;
  label: string;
  clientId: string;
  grantType: string;
  authorizeURL: string | null;
  tokenURL: string;
  scopes: string;
  tokenAuth: string;
  apiHosts: string[];
  state: string;
  createdAt: string;
  updatedAt: string;
}

export interface PlatformClientChange {
  action: 'add' | 'replace' | 'delete';
  name: string;
  clientId: string;
  note: string;
  keyId: string | null;
  changedAt: string;
  clientAddress: string | null;
  tokenIssuedAt: string | null;
}

export interface NewPlatformClient {
  name: string;
  label: string;
  secret: string;
  note: string;
  oauth: {
    clientId: string;
    authorizeUrl: string;
    tokenUrl: string;
    scopes?: string;
    tokenAuth?: 'client_secret_post' | 'client_secret_basic';
    apiHosts: string[];
  };
}

async function operatorFetch(
  options: SystemKeysOptions,
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body?: unknown,
): Promise<any> {
  let { url, response } = await operatorRequest(
    options,
    'system-keys',
    path,
    method,
    body,
  );
  if (!response.ok) {
    let text = await response.text().catch(() => '');
    let message = text.slice(0, 300);
    try {
      let errors = JSON.parse(text)?.errors;
      if (Array.isArray(errors) && errors.length > 0) {
        message = errors.join('; ');
      }
    } catch {
      // Not JSON; report the text as it is.
    }
    throw new Error(
      `${method} ${url} answered HTTP ${response.status}: ${message}`,
    );
  }
  return response.json();
}

export async function listSystemKeys(
  options: SystemKeysOptions,
): Promise<SystemKey[]> {
  return (await operatorFetch(options, '_system-keys', 'GET')).keys;
}

export async function showSystemKey(
  options: SystemKeysOptions,
  id: string,
): Promise<{ key: SystemKey; history: SystemKeyChange[] }> {
  return operatorFetch(
    options,
    `_system-keys/${encodeURIComponent(id)}`,
    'GET',
  );
}

export async function addSystemKey(
  options: SystemKeysOptions,
  key: NewSystemKey,
): Promise<SystemKey> {
  return (await operatorFetch(options, '_system-keys', 'POST', key)).key;
}

export async function replaceSystemKey(
  options: SystemKeysOptions,
  id: string,
  change: { value: string; note: string },
): Promise<SystemKey> {
  return (
    await operatorFetch(
      options,
      `_system-keys/${encodeURIComponent(id)}`,
      'PATCH',
      change,
    )
  ).key;
}

export async function deleteSystemKey(
  options: SystemKeysOptions,
  id: string,
  change: { note: string },
): Promise<SystemKey> {
  return (
    await operatorFetch(
      options,
      `_system-keys/${encodeURIComponent(id)}`,
      'DELETE',
      change,
    )
  ).deleted;
}

// Sets a system key's own response size cap in bytes, or with `null` clears
// it, so the key takes the system-key path's cap again. It applies to the
// key's next call, with no deploy.
export async function setSystemKeyResponseCap(
  options: SystemKeysOptions,
  id: string,
  change: { bytes: number | null; note: string },
): Promise<SystemKey> {
  return (
    await operatorFetch(
      options,
      `_system-keys/${encodeURIComponent(id)}/response-size-cap`,
      'PUT',
      change,
    )
  ).key;
}

/**
 * The cap `set-response-cap` takes: a whole number of bytes, with no unit.
 */
export function parseResponseCapBytes(raw: string): number {
  if (!/^[1-9][0-9]*$/.test(raw.trim())) {
    throw new Error(
      `The response size cap must be a whole number of bytes, such as 134217728 for 128 MiB (got "${raw}")`,
    );
  }
  let bytes = Number(raw.trim());
  if (!Number.isSafeInteger(bytes)) {
    throw new Error(`The response size cap ${raw} is too large`);
  }
  return bytes;
}

function describeBytes(bytes: number): string {
  let mib = bytes / (1024 * 1024);
  return `${bytes} bytes (${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB)`;
}

export async function listPlatformClients(
  options: SystemKeysOptions,
): Promise<PlatformClient[]> {
  return (await operatorFetch(options, '_platform-oauth-clients', 'GET'))
    .clients;
}

export async function showPlatformClient(
  options: SystemKeysOptions,
  name: string,
): Promise<{ client: PlatformClient; history: PlatformClientChange[] }> {
  return operatorFetch(
    options,
    `_platform-oauth-clients/${encodeURIComponent(name)}`,
    'GET',
  );
}

export async function addPlatformClient(
  options: SystemKeysOptions,
  client: NewPlatformClient,
): Promise<PlatformClient> {
  return (
    await operatorFetch(options, '_platform-oauth-clients', 'POST', client)
  ).client;
}

// Replacing the secret also clears a client its token endpoint refused.
export async function replacePlatformClientSecret(
  options: SystemKeysOptions,
  name: string,
  change: { secret: string; note: string },
): Promise<PlatformClient> {
  return (
    await operatorFetch(
      options,
      `_platform-oauth-clients/${encodeURIComponent(name)}`,
      'PATCH',
      change,
    )
  ).client;
}

export async function deletePlatformClient(
  options: SystemKeysOptions,
  name: string,
  change: { note: string },
): Promise<void> {
  await operatorFetch(
    options,
    `_platform-oauth-clients/${encodeURIComponent(name)}`,
    'DELETE',
    change,
  );
}

/**
 * Deleting a platform client leaves every connection through it needing an
 * administrator, and adding it again under the same name doesn't take them
 * back. So the command shows the client and asks first, unless `--yes` says
 * not to; without a terminal to ask in, `--yes` is required.
 */
/**
 * Refuses a platform client delete that `confirmPlatformClientDelete` could
 * not ask to confirm: no `--yes`, and `--json` or no terminal to ask on.
 */
export function checkConfirmSource({
  yes,
  json,
  isTTY = Boolean(process.stdin.isTTY),
}: {
  yes?: boolean;
  json?: boolean;
  isTTY?: boolean;
}): void {
  if (!yes && (json || !isTTY)) {
    throw new Error(
      'Pass --yes to delete a platform client without a terminal to confirm in',
    );
  }
}

export async function confirmPlatformClientDelete(
  options: SystemKeysOptions,
  name: string,
  {
    yes,
    json,
    isTTY = Boolean(process.stdin.isTTY),
    confirm = async (question: string) =>
      /^y(es)?$/i.test(await prompt(question)),
  }: {
    yes?: boolean;
    json?: boolean;
    isTTY?: boolean;
    confirm?: (question: string) => Promise<boolean>;
  },
): Promise<void> {
  checkConfirmSource({ yes, json, isTTY });
  if (yes) {
    return;
  }
  let shown;
  try {
    shown = await showPlatformClient(options, name);
  } catch (e: any) {
    if (/answered HTTP 404/.test(e?.message ?? '')) {
      throw new Error(`No platform client is named ${name}`, { cause: e });
    }
    throw e;
  }
  printClient(shown.client);
  printHistory(shown.history);
  console.log(
    'Every connection made through it will need an administrator, and adding the client again does not restore them.',
  );
  if (!(await confirm(`Delete the platform client ${name}? [y/N] `))) {
    throw new Error('Not deleted');
  }
}

// The id of the key named by `--id`, or of the key for `--destination`,
// compared as the server stores destinations (as the URL parser spells them).
export async function resolveSystemKeyId(
  options: SystemKeysOptions,
  selector: { id?: string; destination?: string },
): Promise<string> {
  if (selector.id && selector.destination) {
    throw new Error('Name the key with --id or --destination, not both');
  }
  if (selector.id) {
    return selector.id;
  }
  if (!selector.destination) {
    throw new Error('Name the key with --id or --destination');
  }
  let destination: string;
  try {
    destination = new URL(selector.destination).href;
  } catch {
    throw new Error(`${selector.destination} is not a URL`);
  }
  let match = (await listSystemKeys(options)).find(
    (key) => key.destination === destination,
  );
  if (!match) {
    throw new Error(`No system key has the destination ${destination}`);
  }
  return match.id;
}

/**
 * Refuses an operator note that `readNote` would refuse without asking
 * anything: an empty `--note`, or none where there is no prompt to ask on.
 */
export function checkNoteSource(
  note: string | undefined,
  { stdinUsed }: { stdinUsed: boolean },
  input: { isTTY?: boolean } = process.stdin,
): void {
  if (note !== undefined) {
    if (!note.trim()) {
      throw new Error('The operator note is empty');
    }
    return;
  }
  if (stdinUsed || !input.isTTY) {
    throw new Error(
      'Pass --note: the operator note, recorded in the history, says who made the change and why. A name in it is recorded as given, not verified',
    );
  }
}

/**
 * Refuses, before the seed is asked for, a change whose value or note can't
 * be read: the operator learns about a missing flag before typing the seed,
 * not after.
 */
export function checkChangeSources(
  options: { stdin?: boolean; keyFile?: string; note?: string },
  { value, noun }: { value: boolean; noun?: string },
): void {
  if (value) {
    checkKeyValueSource(options, process.stdin, noun);
  }
  checkNoteSource(options.note, {
    stdinUsed: value && Boolean(options.stdin),
  });
}

/**
 * The operator note for a change: `--note`, or a prompt when stdin is a
 * terminal that the value didn't come through.
 */
export async function readNote(
  note: string | undefined,
  { stdinUsed }: { stdinUsed: boolean },
): Promise<string> {
  checkNoteSource(note, { stdinUsed });
  if (note !== undefined) {
    return note;
  }
  let answer = await prompt(
    'Operator note (who and why; a name here is recorded as given, not verified): ',
  );
  if (!answer) {
    throw new Error('The operator note is empty');
  }
  return answer;
}

function printKey(key: SystemKey): void {
  console.log(`${key.destination}`);
  console.log(`  id: ${key.id}`);
  console.log(
    `  auth: ${key.authMethod}${key.paramName ? ` (${key.paramName})` : ''}`,
  );
  console.log(`  credit strategy: ${key.creditStrategy}`);
  console.log(`  streaming: ${key.supportsStreaming ? 'yes' : 'no'}`);
  console.log(
    `  response size cap: ${key.responseSizeCap == null ? "the system-key path's (none of its own)" : describeBytes(key.responseSizeCap)}`,
  );
  console.log(
    `  value: ${key.hasValue ? (key.keyId ? `sealed under data key ${key.keyId}` : 'in plain text only, until the backfill seals it') : 'none'}`,
  );
  console.log(`  updated: ${key.updatedAt}`);
}

function printClient(client: PlatformClient): void {
  console.log(`${client.name}: ${client.label}`);
  console.log(`  id: ${client.id}`);
  console.log(`  client id: ${client.clientId}`);
  console.log(`  signs in at: ${client.authorizeURL}`);
  console.log(`  token endpoint: ${client.tokenURL} (${client.tokenAuth})`);
  console.log(`  scopes: ${client.scopes || 'none'}`);
  console.log(
    `  offered for: ${client.apiHosts.length > 0 ? client.apiHosts.join(', ') : 'no API host'}`,
  );
  console.log(
    `  state: ${client.state === 'broken' ? 'broken: its token endpoint refused the secret; replace it' : client.state}`,
  );
  console.log(`  updated: ${client.updatedAt}`);
}

function printHistory(
  history: (SystemKeyChange | PlatformClientChange)[],
): void {
  if (history.length === 0) {
    console.log('  history: none recorded');
    return;
  }
  console.log('  history:');
  for (let change of history) {
    // A platform client's history is kept by name, so an entry may be for an
    // earlier client deleted under that name: the vendor's client id tells
    // them apart.
    let client = 'clientId' in change ? ` (client id ${change.clientId})` : '';
    let cap =
      change.action === 'set-response-cap'
        ? ` to ${change.responseSizeCap == null ? "the path's cap" : describeBytes(change.responseSizeCap)}`
        : '';
    console.log(
      `    ${change.changedAt} ${change.action}${client}${cap}: ${change.note}`,
    );
    console.log(
      `      from ${change.clientAddress ?? 'an unknown address'}, token signed ${change.tokenIssuedAt ?? 'at an unknown time'}`,
    );
  }
}

export interface KeysCliOptions {
  realmServer: string;
  kind?: string;
  name?: string;
  label?: string;
  clientId?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  scopes?: string;
  tokenAuth?: string;
  apiHost?: string[];
  id?: string;
  destination?: string;
  auth?: SystemKeyAuthMethod;
  paramName?: string;
  creditStrategy?: SystemKeyCreditStrategy;
  streaming?: boolean;
  stdin?: boolean;
  keyFile?: string;
  note?: string;
  yes?: boolean;
  clear?: boolean;
  json?: boolean;
}

async function seedOptions(
  options: KeysCliOptions,
): Promise<SystemKeysOptions> {
  let realmSecretSeed = await resolveRealmSecretSeed(true);
  if (!realmSecretSeed) {
    throw new Error('A realm secret seed is required');
  }
  return { realmServerUrl: options.realmServer, realmSecretSeed };
}

async function run(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

function output(json: boolean | undefined, value: unknown, print: () => void) {
  if (json) {
    cliLog.output(JSON.stringify(value, null, 2));
  } else {
    print();
  }
}

function kindOf(options: KeysCliOptions): SystemKeyKind {
  let kind = options.kind ?? 'system';
  if (kind !== 'system' && kind !== 'oauth-client') {
    throw new Error('--kind must be system or oauth-client');
  }
  return kind;
}

// A platform client is named by `--name`; a system key by `--id` or
// `--destination`. Each refuses the other's selectors.
function clientName(options: KeysCliOptions): string {
  if (options.id || options.destination) {
    throw new Error(
      'Name a platform client with --name, not --id or --destination',
    );
  }
  if (!options.name) {
    throw new Error('Name the platform client with --name');
  }
  return options.name;
}

export function refuseClientOptions(options: KeysCliOptions): void {
  let clientOnly = (
    [
      ['name', '--name'],
      ['label', '--label'],
      ['clientId', '--client-id'],
      ['authorizeUrl', '--authorize-url'],
      ['tokenUrl', '--token-url'],
      ['scopes', '--scopes'],
      ['tokenAuth', '--token-auth'],
      ['apiHost', '--api-host'],
      ['yes', '--yes'],
    ] as const
  ).filter(([option]) => options[option] !== undefined);
  if (clientOnly.length > 0) {
    throw new Error(
      `${clientOnly.map(([, flag]) => flag).join(', ')} ${clientOnly.length === 1 ? 'is' : 'are'} for a platform client: pass --kind oauth-client`,
    );
  }
}

const KIND_HELP =
  'system (the default): a system key; oauth-client: a platform client, an OAuth app Boxel registered with a vendor';

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

const SELECT_HELP = {
  id: 'The key, by its id',
  destination: 'The key, by its destination URL',
  name: 'The platform client, by its name (with --kind oauth-client)',
};

function valueOptions(command: Command): Command {
  return command
    .option('--stdin', 'Read the key value from stdin')
    .option('--key-file <path>', 'Read the key value from a file')
    .option(
      '--note <text>',
      'The operator note recorded with the change: who made it and why (prompted for when omitted). A name in it is recorded as given, not verified',
    );
}

export function registerKeysCommand(realmServer: Command): void {
  let keys = realmServer
    .command('keys')
    .description(
      "Manage the realm server's system keys (the platform's own vendor keys that the proxy attaches) and, with --kind oauth-client, its platform clients. No command shows a value",
    );

  keys
    .command('list')
    .description('List the system keys or platform clients, without secrets')
    .requiredOption('--realm-server <url>', 'The realm server to ask')
    .option('--kind <kind>', KIND_HELP)
    .option('--json', 'Output JSON')
    .action(async (options: KeysCliOptions) =>
      run(async () => {
        if (kindOf(options) === 'oauth-client') {
          let clients = await listPlatformClients(await seedOptions(options));
          output(options.json, clients, () => {
            if (clients.length === 0) {
              console.log('No platform clients.');
            }
            clients.forEach(printClient);
          });
          return;
        }
        let list = await listSystemKeys(await seedOptions(options));
        output(options.json, list, () => {
          if (list.length === 0) {
            console.log('No system keys.');
          }
          list.forEach(printKey);
        });
      }),
    );

  keys
    .command('show')
    .description(
      'Show one system key or platform client and its recent history, without secrets',
    )
    .requiredOption('--realm-server <url>', 'The realm server to ask')
    .option('--kind <kind>', KIND_HELP)
    .option('--id <id>', SELECT_HELP.id)
    .option('--destination <url>', SELECT_HELP.destination)
    .option('--name <name>', SELECT_HELP.name)
    .option('--json', 'Output JSON')
    .action(async (options: KeysCliOptions) =>
      run(async () => {
        if (kindOf(options) === 'oauth-client') {
          let name = clientName(options);
          let shown = await showPlatformClient(
            await seedOptions(options),
            name,
          );
          output(options.json, shown, () => {
            printClient(shown.client);
            printHistory(shown.history);
          });
          return;
        }
        refuseClientOptions(options);
        let seed = await seedOptions(options);
        let shown = await showSystemKey(
          seed,
          await resolveSystemKeyId(seed, options),
        );
        output(options.json, shown, () => {
          printKey(shown.key);
          printHistory(shown.history);
        });
      }),
    );

  valueOptions(
    keys
      .command('add')
      .description(
        "Add a system key for a destination that has none, or with --kind oauth-client a platform client. The value (a platform client's client secret) is typed at a masked prompt, or read with --stdin or --key-file",
      )
      .requiredOption('--realm-server <url>', 'The realm server to change')
      .option('--kind <kind>', KIND_HELP)
      .option(
        '--destination <url>',
        'The URL the key is sent to; requests under it get the key',
      )
      .option(
        '--credit-strategy <strategy>',
        'How calls are charged: openrouter or none',
      )
      .option(
        '--auth <method>',
        'Where the key goes: header (the default) or url-parameter',
      )
      .option(
        '--param-name <name>',
        'The header (default Authorization) or URL parameter (default key) that carries the key. A header always carries it as a Bearer token',
      )
      .option('--streaming', 'The destination supports streamed responses')
      .option(
        '--name <name>',
        'A platform client: its name, lower-case letters, digits and dashes (such as github)',
      )
      .option(
        '--label <label>',
        'A platform client: the name connect mode shows (such as "Boxel (read-only)")',
      )
      .option('--client-id <id>', "A platform client: the vendor's client id")
      .option(
        '--authorize-url <url>',
        "A platform client: the vendor's authorization page",
      )
      .option(
        '--token-url <url>',
        "A platform client: the vendor's token endpoint",
      )
      .option(
        '--scopes <scopes>',
        'A platform client: the scopes it asks for, space-separated (none for a GitHub App, whose permissions are its own)',
      )
      .option(
        '--token-auth <method>',
        'A platform client: client_secret_post (the default) or client_secret_basic',
      )
      .option(
        '--api-host <url>',
        'A platform client: an API host it serves, where connect mode offers it; repeat for more',
        collect,
      ),
  )
    .option('--json', 'Output JSON')
    .action(async (options: KeysCliOptions) =>
      run(async () => {
        if (kindOf(options) === 'oauth-client') {
          await addClientCommand(options);
          return;
        }
        refuseClientOptions(options);
        if (!options.destination) {
          throw new Error('A system key needs --destination');
        }
        if (!['openrouter', 'none'].includes(options.creditStrategy ?? '')) {
          throw new Error('--credit-strategy must be openrouter or none');
        }
        let auth = options.auth ?? 'header';
        if (!['header', 'url-parameter'].includes(auth)) {
          throw new Error('--auth must be header or url-parameter');
        }
        checkChangeSources(options, { value: true });
        let seed = await seedOptions(options);
        let value = await readKeyValue(options);
        let note = await readNote(options.note, {
          stdinUsed: Boolean(options.stdin),
        });
        let key = await addSystemKey(seed, {
          destination: options.destination,
          authMethod: auth as SystemKeyAuthMethod,
          paramName: options.paramName,
          creditStrategy: options.creditStrategy!,
          supportsStreaming: Boolean(options.streaming),
          value,
          note,
        });
        output(options.json, key, () => {
          console.log(`${FG_GREEN}Added the system key.${RESET}`);
          printKey(key);
        });
      }),
    );

  valueOptions(
    keys
      .command('replace')
      .description(
        "Replace a system key's value, keeping its destination and settings, or with --kind oauth-client a platform client's secret, which also clears a secret its token endpoint refused",
      )
      .requiredOption('--realm-server <url>', 'The realm server to change')
      .option('--kind <kind>', KIND_HELP)
      .option('--id <id>', SELECT_HELP.id)
      .option('--destination <url>', SELECT_HELP.destination)
      .option('--name <name>', SELECT_HELP.name),
  )
    .option('--json', 'Output JSON')
    .action(async (options: KeysCliOptions) =>
      run(async () => {
        if (kindOf(options) === 'oauth-client') {
          let name = clientName(options);
          checkChangeSources(options, { value: true });
          let seed = await seedOptions(options);
          let secret = await readKeyValue(options);
          let note = await readNote(options.note, {
            stdinUsed: Boolean(options.stdin),
          });
          let client = await replacePlatformClientSecret(seed, name, {
            secret,
            note,
          });
          output(options.json, client, () => {
            console.log(
              `${FG_GREEN}Replaced the platform client's secret.${RESET}`,
            );
            printClient(client);
          });
          return;
        }
        refuseClientOptions(options);
        checkChangeSources(options, { value: true });
        let seed = await seedOptions(options);
        let id = await resolveSystemKeyId(seed, options);
        let value = await readKeyValue(options);
        let note = await readNote(options.note, {
          stdinUsed: Boolean(options.stdin),
        });
        let key = await replaceSystemKey(seed, id, { value, note });
        output(options.json, key, () => {
          console.log(`${FG_GREEN}Replaced the system key.${RESET}`);
          printKey(key);
        });
      }),
    );

  keys
    .command('delete')
    .description(
      'Delete a system key, so the proxy stops serving its destination, or with --kind oauth-client a platform client, whose connections then need an administrator',
    )
    .requiredOption('--realm-server <url>', 'The realm server to change')
    .option('--kind <kind>', KIND_HELP)
    .option('--id <id>', SELECT_HELP.id)
    .option('--destination <url>', SELECT_HELP.destination)
    .option('--name <name>', SELECT_HELP.name)
    .option(
      '--note <text>',
      'The operator note recorded with the change: who made it and why (prompted for when omitted). A name in it is recorded as given, not verified',
    )
    .option(
      '--yes',
      "With --kind oauth-client, don't show the client and ask to confirm",
    )
    .option('--json', 'Output JSON')
    .action(async (options: KeysCliOptions) =>
      run(async () => {
        if (kindOf(options) === 'oauth-client') {
          let name = clientName(options);
          checkConfirmSource(options);
          checkChangeSources(options, { value: false });
          let seed = await seedOptions(options);
          await confirmPlatformClientDelete(seed, name, options);
          let note = await readNote(options.note, { stdinUsed: false });
          await deletePlatformClient(seed, name, { note });
          output(options.json, { deleted: name }, () => {
            console.log(
              `${FG_GREEN}Deleted the platform client ${name}.${RESET}`,
            );
          });
          return;
        }
        refuseClientOptions(options);
        checkChangeSources(options, { value: false });
        let seed = await seedOptions(options);
        let id = await resolveSystemKeyId(seed, options);
        let note = await readNote(options.note, { stdinUsed: false });
        let key = await deleteSystemKey(seed, id, { note });
        output(options.json, key, () => {
          console.log(
            `${FG_GREEN}Deleted the system key for ${key.destination}.${RESET}`,
          );
        });
      }),
    );

  keys
    .command('set-response-cap')
    .description(
      "Set a system key's own response size cap in bytes, or with --clear return it to the system-key path's cap. It applies to the key's next call, with no deploy",
    )
    .argument('[bytes]', 'The cap, a whole number of bytes')
    .requiredOption('--realm-server <url>', 'The realm server to change')
    .option('--id <id>', SELECT_HELP.id)
    .option('--destination <url>', SELECT_HELP.destination)
    .option('--clear', "Clear the key's own cap")
    .option(
      '--note <text>',
      'The operator note recorded with the change: who made it and why (prompted for when omitted). A name in it is recorded as given, not verified',
    )
    .option('--json', 'Output JSON')
    .action(async (raw: string | undefined, options: KeysCliOptions) =>
      run(async () => {
        refuseClientOptions(options);
        if (options.clear && raw !== undefined) {
          throw new Error('Pass a cap or --clear, not both');
        }
        if (!options.clear && raw === undefined) {
          throw new Error('Pass the cap in bytes, or --clear');
        }
        let bytes = options.clear ? null : parseResponseCapBytes(raw!);
        checkChangeSources(options, { value: false });
        let seed = await seedOptions(options);
        let id = await resolveSystemKeyId(seed, options);
        let note = await readNote(options.note, { stdinUsed: false });
        let key = await setSystemKeyResponseCap(seed, id, { bytes, note });
        output(options.json, key, () => {
          console.log(
            `${FG_GREEN}${bytes === null ? 'Cleared the response size cap' : 'Set the response size cap'}.${RESET}`,
          );
          printKey(key);
        });
      }),
    );
}

// A platform client takes none of a system key's settings.
export function refuseSystemOptions(options: KeysCliOptions): void {
  let systemOnly = (
    [
      ['destination', '--destination'],
      ['creditStrategy', '--credit-strategy'],
      ['auth', '--auth'],
      ['paramName', '--param-name'],
      ['streaming', '--streaming'],
    ] as const
  ).filter(([option]) => options[option] !== undefined);
  if (systemOnly.length > 0) {
    throw new Error(
      `${systemOnly.map(([, flag]) => flag).join(', ')} ${systemOnly.length === 1 ? 'is' : 'are'} for a system key, not a platform client`,
    );
  }
}

async function addClientCommand(options: KeysCliOptions): Promise<void> {
  refuseSystemOptions(options);
  let missing = (
    [
      ['name', '--name'],
      ['label', '--label'],
      ['clientId', '--client-id'],
      ['authorizeUrl', '--authorize-url'],
      ['tokenUrl', '--token-url'],
      ['apiHost', '--api-host'],
    ] as const
  ).filter(([option]) => !options[option]);
  if (missing.length > 0) {
    throw new Error(
      `A platform client needs ${missing.map(([, flag]) => flag).join(', ')}`,
    );
  }
  if (
    options.tokenAuth !== undefined &&
    !['client_secret_post', 'client_secret_basic'].includes(options.tokenAuth)
  ) {
    throw new Error(
      '--token-auth must be client_secret_post or client_secret_basic',
    );
  }
  checkChangeSources(options, { value: true });
  let seed = await seedOptions(options);
  let secret = await readKeyValue(options);
  let note = await readNote(options.note, {
    stdinUsed: Boolean(options.stdin),
  });
  let client = await addPlatformClient(seed, {
    name: options.name!,
    label: options.label!,
    secret,
    note,
    oauth: {
      clientId: options.clientId!,
      authorizeUrl: options.authorizeUrl!,
      tokenUrl: options.tokenUrl!,
      ...(options.scopes !== undefined ? { scopes: options.scopes } : {}),
      ...(options.tokenAuth !== undefined
        ? {
            tokenAuth: options.tokenAuth as
              | 'client_secret_post'
              | 'client_secret_basic',
          }
        : {}),
      apiHosts: options.apiHost!,
    },
  });
  output(options.json, client, () => {
    console.log(`${FG_GREEN}Added the platform client.${RESET}`);
    printClient(client);
  });
}

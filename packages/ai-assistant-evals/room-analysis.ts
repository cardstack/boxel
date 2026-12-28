import type { MatrixEvent } from './matrix-api.ts';

// What a run looks like from the room's Matrix events, independent of the
// browser: one row of the results table.
export interface RoomAnalysis {
  turns: number;
  outputTokens: number;
  inputTokens: number;
  cachedTokens: number;
  costUsd: number;
  // Cache accounting starts after the initial skill load. Turn one has one
  // tool; the first skill read adds the host tools to the request, and tools
  // lead the cached prefix, so the turn right after that read is always billed
  // cold. That miss is structural and not the model's, so it is left out: the
  // window opens on the turn after it. Within the window the conversation only
  // grows, so a miss means history was rewritten, the cache expired between
  // turns, or the provider changed.
  cacheMisses: number;
  cacheWindowInputTokens: number;
  cacheWindowCachedTokens: number;
  cacheWindowTurns: number;
  toolCalls: Record<string, number>;
  // `realm.cards.search` and `realm.entries.search` calls inside
  // run-realm-code scripts. A `realm.cards.search` key adds the realm the
  // script ran in: `catalog`, `workspace` (no realm given, so the workspace the
  // user is in) or the realm URL; `realm.entries.search` picks its realms in
  // the call. A search the host refused still counts: it is the route the
  // model chose.
  realmSearches: Record<string, number>;
  // Requests the host ran and answered as applied, by tool name.
  appliedToolCalls: Record<string, number>;
  failedToolCalls: { name: string; reason: string }[];
  // Requests the host never answered: the signature of a stuck host.
  unansweredToolCalls: number;
  // Finished bot replies with no text, no tool call and no usage: the
  // provider returned nothing and the ai-bot posted it as a reply.
  emptyBotReplies: number;
  // realm.fs writes in run-realm-code calls the host applied.
  realmCodeWrites: number;
  // Applied calls to the other tools that write into a realm (copy, patch,
  // save, listing install/remix/use, ...). A card those write is as much the
  // model's output as one written with run-realm-code.
  toolWrites: number;
  // Every realm.* action named in run-realm-code calls, applied or not, by
  // name: how much work each call carries.
  realmActions: Record<string, number>;
  // The turn whose call made the first applied write, by run-realm-code or by
  // another writing tool.
  firstWriteTurn: number | undefined;
  // The turn whose call first asked for a write, whatever its result. A
  // run-realm-code script that writes and then throws reports failed, yet the
  // files it wrote before throwing are saved, so `firstWriteTurn` can miss the
  // real first write. A rejected write counts here too, which errs on the
  // strict side for a check that asks for a read before it.
  firstWriteRequestTurn: number | undefined;
  // Prompt tokens on the turn after the first skill read (turn one without a
  // read): the first prompt that carries the full tool list and no
  // conversation beyond the skills, so it tracks the size of the tool list.
  coldPromptTokens: number | undefined;
  // URLs the model read with readRealmFile, counting only reads whose result
  // was applied. A skill file under test that is missing here was never in
  // the model's context.
  filesRead: string[];
  // The same reads split by the user prompt they followed: entry n holds
  // what was read after the nth prompt and before the next. The runner's
  // `boxel-debug:` commands and edits of earlier messages are not prompts.
  readsByPrompt: string[][];
  // The same reads, and the `realmCodeReads` below, kept only when they came
  // on a turn before
  // `firstWriteRequestTurn`, so the model had the file in front of it when it
  // wrote. A read asked for in the same reply as the write doesn't count: the
  // model sent both at once, without the file. With no write at all, every
  // read counts.
  readsBeforeFirstWrite: string[];
  // Literal paths read with realm.fs.readText in applied run-realm-code
  // calls. Kept apart from `filesRead`, which the routing check scores.
  realmCodeReads: string[];
  filesWritten: string[];
  showCardIds: string[];
  lastBotBody: string;
  // Every reply that handed the turn back to the user (text and no tool
  // call), and every run-realm-code call that asks the user with realm.ask,
  // with the prompt it answered (one-based). `asks` is set when the reply's
  // closing paragraphs ask a question, ask the user to say what to do ("Let
  // me know which part to build next") or offer the next step ("I can do that
  // next, if you'd like"), and always for realm.ask: the reply stopped for the
  // user, whatever it asked about. `line` is the line that asked, or the
  // reply's last line when none did.
  turnEndings: {
    prompt: number;
    asks: boolean;
    line: string;
  }[];
}

const BOXEL_MESSAGE_MSGTYPE = 'app.boxel.message';
const TOOL_REQUESTS_KEY = 'app.boxel.toolRequests';
// Tools, other than run-realm-code, whose applied call writes into a realm.
// Tool names carry a hash suffix (`copy-card_eefc`), so match the prefix. The
// list is kept by hand against packages/host/app/tools and the catalog's
// commands (packages/catalog/contents/commands).
const WRITE_TOOL =
  /^(copy-card|copy-card-to-stack|copy-and-edit|copy-source|copy-file-to-realm|download-file-to-realm|patch-card-instance|patch-fields|patch-code|patch-theme|save-card|store-add|write-text-file|write-binary-file|apply-markdown-edit|add-field-to-card-definition|execute-atomic-operations|transform-cards|create-specs|generate-readme-spec|generate-example-cards|generate-thumbnail|migrate-skill|listing-create|listing-generate-example|listing-install|listing-remix|listing-use)(_|$)/;
// Calls inside run-realm-code that change a realm file (the write methods of
// RealmRunnerCallMethod). Every write call counts; the path is recorded only
// when it is a literal, and not for a delete. A copy and a download write the
// path in their second argument.
const REALM_CODE_WRITE =
  /realm\.(?:fs\.(?:(?:writeText|replace|writeBytes|(delete))\(\s*|(?:copy|download)\(\s*(?:(['"`])[^'"`]*\2|[^,()]+)\s*,\s*)|cards\.update\(\s*)(?:(['"`])([^'"`]+)\3)?/g;
// A line that asks the user something or offers the next step. Markdown
// emphasis, a closing quote or an emoji can follow the question mark, and a
// sentence can follow it on the same line. "If you'd like" and "if you want"
// count only beside an offer of the assistant's own ("I can add them, if you
// want"), so an instruction such as "Open the log if you want to see it"
// doesn't.
const ASKS_USER =
  /\?[^\p{L}\p{N}\s]*(?:\s|$)|\b(?:want me to|shall i|should i|would you like|do you want|let me know|tell me (?:which|what|whether|how))\b|\bi(?: can|'ll| will| could)\b.*\bif you(?:'d| would)? (?:like|want)\b|\bif you(?:'d| would)? (?:like|want)\b.*\bi(?: can|'ll| will| could)\b/iu;
const REALM_ASK = /\brealm\.ask\s*\(/;

// The line of a reply's closing paragraphs that asks the user something, if
// any. The closing paragraphs are the last two blank-line-separated blocks,
// so a question followed by a closing remark or by a list of options counts.
function askingLine(body: string): string | undefined {
  let paragraphs = body.trim().split(/\n\s*\n/);
  return paragraphs
    .slice(-2)
    .join('\n')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => ASKS_USER.test(line));
}
const REALM_SEARCH = /realm\.(cards|entries)\.search\(/g;
// A realm.fs.readText call with a literal path.
const REALM_CODE_READ = /realm\.fs\.readText\(\s*(['"`])([^'"`]+)\1/g;
// A realm.* call such as `realm.fs.readText(` or `realm.cards.update(`.
const REALM_ACTION = /\brealm((?:\.[A-Za-z_$][\w$]*)+)\s*\(/g;

// switch-submode with `createFile`, called from interact mode, writes a new
// empty file at the code path (or beside it, under a name that doesn't
// clash) before it opens code mode. Counted only when its result was
// applied.
function createsFile(name: string, rawArguments: unknown): boolean {
  if (!name.startsWith('switch-submode')) {
    return false;
  }
  let args = parseArguments(rawArguments);
  return (args.attributes?.createFile ?? args.createFile) === true;
}

function searchRealmLabel(realm: unknown): string {
  if (typeof realm !== 'string' || realm === '') {
    return 'workspace';
  }
  return /\/catalog\/?$/.test(realm) ? 'catalog' : realm;
}

function parseData(content: Record<string, any>): Record<string, any> {
  let data = content.data;
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch {
      return {};
    }
  }
  return data ?? {};
}

function parseArguments(raw: unknown): Record<string, any> {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return (raw as Record<string, any>) ?? {};
}

export function analyzeRoom(
  events: MatrixEvent[],
  botUserId: string,
): RoomAnalysis {
  let sorted = [...events].sort(
    (a, b) => a.origin_server_ts - b.origin_server_ts,
  );
  let result: RoomAnalysis = {
    turns: 0,
    outputTokens: 0,
    inputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    cacheMisses: 0,
    cacheWindowInputTokens: 0,
    cacheWindowCachedTokens: 0,
    cacheWindowTurns: 0,
    toolCalls: {},
    realmSearches: {},
    appliedToolCalls: {},
    failedToolCalls: [],
    unansweredToolCalls: 0,
    emptyBotReplies: 0,
    realmCodeWrites: 0,
    toolWrites: 0,
    realmActions: {},
    firstWriteTurn: undefined,
    firstWriteRequestTurn: undefined,
    coldPromptTokens: undefined,
    filesRead: [],
    readsByPrompt: [],
    readsBeforeFirstWrite: [],
    realmCodeReads: [],
    filesWritten: [],
    showCardIds: [],
    lastBotBody: '',
    turnEndings: [],
  };

  // Each applied read with the turn that asked for it, to compare with
  // `firstWriteRequestTurn` once every turn is counted.
  let appliedReads: { url: string; turn: number }[] = [];
  // Tool results are keyed by the request id they answer.
  let firstSkillReadTurn: number | undefined;
  // Turns that read files: a read can add a skill's tools, and tools lead the
  // cached prefix, so the turn after one is billed cold by design.
  let readTurns = new Set<number>();
  // Per-turn usage, in turn order. The cache window's first turn depends on
  // which turn first read a skill, and that is not known until the last turn
  // has been seen, so the window accounting runs after this pass rather than
  // inside it.
  let turnUsage: { promptTokens: number; cachedTokens: number }[] = [];
  let toolResults = new Map<string, { key: string; reason: string }>();
  for (let event of sorted) {
    if (event.type.startsWith('app.boxel.toolResult')) {
      let id = event.content.commandRequestId;
      if (id) {
        toolResults.set(id, {
          key: event.content['m.relates_to']?.key ?? 'unknown',
          reason: event.content.failureReason ?? '',
        });
      }
    }
  }

  // A turn the bot ended with nothing: its last finished message before the
  // next user message (or the end of the room) has no text, no tool call and
  // no usage. An empty finished message followed by one with content is the
  // bot closing a streaming placeholder before it posts the turn, not an
  // empty turn.
  let endedEmpty = false;
  for (let event of sorted) {
    if (event.type !== 'm.room.message') {
      continue;
    }
    let content = event.content;
    if (event.sender !== botUserId) {
      if (endedEmpty) {
        result.emptyBotReplies++;
      }
      endedEmpty = false;
      continue;
    }
    if (
      content.msgtype !== BOXEL_MESSAGE_MSGTYPE ||
      content.isStreamingFinished !== true
    ) {
      continue;
    }
    endedEmpty = !(
      Boolean((content.body ?? '').trim()) ||
      (content[TOOL_REQUESTS_KEY] ?? []).length > 0 ||
      Boolean(parseData(content).usage)
    );
  }
  if (endedEmpty) {
    result.emptyBotReplies++;
  }

  for (let event of sorted) {
    if (event.type !== 'm.room.message') {
      continue;
    }
    let content = event.content;
    if (event.sender !== botUserId) {
      // Reads are credited per prompt, so only a prompt starts a new entry:
      // not a debug command, an edit of an earlier message, or any other
      // message the host sends from the user's account.
      if (
        content.msgtype === BOXEL_MESSAGE_MSGTYPE &&
        content['m.relates_to']?.rel_type !== 'm.replace' &&
        !String(content.body ?? '').startsWith('boxel-debug:')
      ) {
        result.readsByPrompt.push([]);
      }
      continue;
    }
    if (
      content.msgtype !== BOXEL_MESSAGE_MSGTYPE ||
      content.isStreamingFinished !== true
    ) {
      continue;
    }
    let data = parseData(content);
    let usage = data.usage;
    if (!usage) {
      // Correctness-check messages and other bookkeeping carry no usage;
      // they are not turns.
      continue;
    }
    result.turns++;
    let toolNames = (content[TOOL_REQUESTS_KEY] ?? []).map(
      (r: { name?: string }) => r.name ?? '',
    );
    if (
      firstSkillReadTurn === undefined &&
      toolNames.includes('readRealmFile')
    ) {
      firstSkillReadTurn = result.turns;
    }
    if (toolNames.includes('readRealmFile')) {
      readTurns.add(result.turns);
    }
    turnUsage.push({
      promptTokens: usage.promptTokens ?? 0,
      cachedTokens: usage.cachedTokens ?? 0,
    });
    result.outputTokens += usage.completionTokens ?? 0;
    result.inputTokens += usage.promptTokens ?? 0;
    result.cachedTokens += usage.cachedTokens ?? 0;
    result.costUsd += usage.costUsd ?? 0;

    let body: string = content.body ?? '';
    if (body) {
      result.lastBotBody = body;
    }
    if (body.trim() && toolNames.length === 0) {
      let asking = askingLine(body);
      result.turnEndings.push({
        prompt: result.readsByPrompt.length,
        asks: asking !== undefined,
        line: asking ?? body.trim().split('\n').at(-1)!.trim(),
      });
    }

    for (let request of content[TOOL_REQUESTS_KEY] ?? []) {
      let name: string = request.name ?? 'unknown';
      result.toolCalls[name] = (result.toolCalls[name] ?? 0) + 1;
      let outcome = toolResults.get(request.id);
      if (!outcome) {
        result.unansweredToolCalls++;
      } else if (outcome.key === 'applied') {
        result.appliedToolCalls[name] =
          (result.appliedToolCalls[name] ?? 0) + 1;
      } else {
        result.failedToolCalls.push({ name, reason: outcome.reason });
      }
      // A read whose result wasn't applied never reached the model.
      if (name === 'readRealmFile' && outcome?.key === 'applied') {
        let args = parseArguments(request.arguments);
        let urls = args.attributes?.urls ?? args.urls;
        if (Array.isArray(urls)) {
          let read = urls.filter(
            (u: unknown): u is string => typeof u === 'string',
          );
          result.filesRead.push(...read);
          appliedReads.push(
            ...read.map((url: string) => ({ url, turn: result.turns })),
          );
          result.readsByPrompt[result.readsByPrompt.length - 1]?.push(...read);
        }
      }
      if (WRITE_TOOL.test(name)) {
        result.firstWriteRequestTurn ??= result.turns;
      }
      if (outcome?.key === 'applied' && createsFile(name, request.arguments)) {
        result.firstWriteRequestTurn ??= result.turns;
      }
      if (WRITE_TOOL.test(name) && outcome?.key === 'applied') {
        result.toolWrites++;
        result.firstWriteTurn ??= result.turns;
      }
      if (name.startsWith('run-realm-code')) {
        let args = parseArguments(request.arguments);
        let code = args.attributes?.code ?? args.code;
        if (typeof code === 'string') {
          for (let match of code.matchAll(REALM_ACTION)) {
            let action = `realm${match[1]}`;
            result.realmActions[action] =
              (result.realmActions[action] ?? 0) + 1;
          }
        }
        if (typeof code === 'string' && code.search(REALM_CODE_WRITE) !== -1) {
          result.firstWriteRequestTurn ??= result.turns;
        }
        if (typeof code === 'string' && REALM_ASK.test(code)) {
          result.turnEndings.push({
            prompt: result.readsByPrompt.length,
            asks: true,
            line: 'realm.ask',
          });
        }
        let realmLabel = searchRealmLabel(args.attributes?.realm ?? args.realm);
        for (let match of typeof code === 'string'
          ? code.matchAll(REALM_SEARCH)
          : []) {
          let key =
            match[1] === 'cards'
              ? `cards.search ${realmLabel}`
              : 'entries.search';
          result.realmSearches[key] = (result.realmSearches[key] ?? 0) + 1;
        }
      }
      if (name.startsWith('run-realm-code') && outcome?.key === 'applied') {
        // A literal path read with realm.fs.readText reached the model as
        // much as a readRealmFile did. Paths outside the skills realm are
        // dropped when the reads are scored.
        let readArgs = parseArguments(request.arguments);
        let readCode = readArgs.attributes?.code ?? readArgs.code;
        if (typeof readCode === 'string') {
          for (let match of readCode.matchAll(REALM_CODE_READ)) {
            result.realmCodeReads.push(match[2]!);
            appliedReads.push({ url: match[2]!, turn: result.turns });
          }
        }
      }
      if (name.startsWith('run-realm-code') && outcome?.key === 'applied') {
        // The host nests top-level fields under `attributes` before it runs a
        // call, so a model's flat `code` is a real write too.
        let args = parseArguments(request.arguments);
        let code = args.attributes?.code ?? args.code;
        if (typeof code === 'string') {
          for (let match of code.matchAll(REALM_CODE_WRITE)) {
            result.realmCodeWrites++;
            result.firstWriteTurn ??= result.turns;
            if (match[4] && !match[1]) {
              result.filesWritten.push(match[4]);
            }
          }
        }
      }
      if (name.startsWith('show-card')) {
        let args = parseArguments(request.arguments);
        let cardId = args.attributes?.cardId;
        if (typeof cardId === 'string') {
          result.showCardIds.push(cardId);
        }
      }
    }
  }

  // The window opens two turns after the first skill read (the turn after the
  // read pays the structural miss). With no skill read, from turn two. Turn
  // numbers are one-based, so turn n is `turnUsage[n - 1]`.
  let windowStart =
    firstSkillReadTurn === undefined ? 2 : firstSkillReadTurn + 2;
  // Turn numbers are one-based, so the turn after the read is at the read's
  // own number.
  result.coldPromptTokens = turnUsage[firstSkillReadTurn ?? 0]?.promptTokens;
  for (let [index, usage] of turnUsage.entries()) {
    if (index + 1 < windowStart || readTurns.has(index)) {
      continue;
    }
    result.cacheWindowTurns++;
    result.cacheWindowInputTokens += usage.promptTokens;
    result.cacheWindowCachedTokens += usage.cachedTokens;
    // A turn's prompt is the previous turn's prompt plus what came back since
    // (a tool result, skill files just read). A working cache serves that
    // earlier prompt; the new part is billed fresh by design. So a miss is a
    // turn that reused less than half of the previous prompt — not one whose
    // new part happens to be large.
    let previousPrompt = turnUsage[index - 1]?.promptTokens ?? 0;
    if (usage.cachedTokens < 0.5 * previousPrompt) {
      result.cacheMisses++;
    }
  }

  let firstWrite = result.firstWriteRequestTurn;
  result.readsBeforeFirstWrite = [
    ...new Set(
      appliedReads
        .filter(({ turn }) => firstWrite === undefined || turn < firstWrite)
        .map(({ url }) => url),
    ),
  ];
  result.filesWritten = [...new Set(result.filesWritten)];
  result.filesRead = [...new Set(result.filesRead)];
  result.realmCodeReads = [...new Set(result.realmCodeReads)];
  return result;
}

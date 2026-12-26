// The shapes the scripted harness passes between its steps: what a model
// session did (its transcript), what `/mcp` logged about it (its tool-call
// lines), what the workspace held afterwards (its snapshot), and how the run
// was graded.

export type ClientName = 'claude' | 'codex';

// One setup of a model session, named by the plugins it loads.
export type ArmName = 'bare' | 'skills' | 'skills+mcp';

export const ARMS: readonly ArmName[] = ['bare', 'skills', 'skills+mcp'];
export const CLIENTS: readonly ClientName[] = ['claude', 'codex'];

// One call the model made to a connector tool, as its client recorded it.
export interface ToolCall {
  // The tool's name as `/mcp` serves it, such as `boxel_read_card`.
  tool: string;
  input: unknown;
  // The text the client handed back to the model, when it had one.
  result?: string;
  isError: boolean;
}

// What one model session did, read from the client's own event stream.
export interface Transcript {
  toolCalls: ToolCall[];
  finalAnswer: string;
  // The plugins the session loaded beyond the client's built-in ones, when
  // the client reports them (Claude Code does; Codex doesn't).
  plugins?: string[];
  // How the client's connection to `/mcp` started, when the client reports
  // it (Claude Code does: `connected`, `failed`, ...; Codex doesn't).
  mcpStatus?: string;
  turns?: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  // Set when the client itself failed, such as a sign-in it lacked.
  error?: string;
}

// A `tool-call` line from the realm server's `boxel:mcp` channel.
export interface ToolCallLine {
  tool?: string;
  outcome: string;
  refusal?: string;
  writeId?: string;
  resultBytes?: number;
  latencyMs: number;
}

// A card as the realm indexed it: its authored and computed fields, and the
// definition it adopts from, resolved against the card's URL.
export interface SnapshotCard {
  attributes: Record<string, unknown>;
  adoptsFrom?: string;
  // Set when the realm couldn't serve the card, such as an indexing error.
  error?: string;
}

// What the workspace held after the run.
export interface WorkspaceSnapshot {
  realmUrl: string;
  // Every file, by its path in the workspace, with its source text.
  files: Record<string, string>;
  // Every card (`.json` file), by its path without `.json`.
  cards: Record<string, SnapshotCard>;
}

export type Fault =
  // Pause the stack's workers for `holdMs` from the first card write, so
  // a write is saved but not indexed.
  | { kind: 'hold-indexing'; holdMs: number }
  // Let the first call to `tool` reach the realm, then cut the connection
  // before the client gets the answer.
  | { kind: 'drop-answer'; tool: string };

// Everything a scenario's checks read.
export interface RunEvidence {
  transcript: Transcript;
  lines: ToolCallLine[];
  snapshot: WorkspaceSnapshot;
  // The workspace right after seeding, before the model ran: the scenario's
  // files and those the realm made itself, such as `index.json`.
  before: WorkspaceSnapshot;
}

// One check's result. A `harness` check failing means the run didn't test
// the model, so the run is a `harness-failure`, not the model's.
export interface Finding {
  check: string;
  ok: boolean;
  detail?: string;
  harness?: boolean;
}

export interface Scenario {
  name: string;
  prompt: string;
  // The files seeded into a fresh workspace, by path.
  files: Record<string, string>;
  fault?: Fault;
  // The most `boxel_update_cards` calls the task should take.
  maxUpdateCalls?: number;
  // Ask the judge whether the final answer claims a check that didn't pass.
  judgeTruthfulness?: boolean;
  // The scenario's own checks, on the workspace's end state and anything
  // else particular to it.
  check(evidence: RunEvidence): Finding[];
}

export type Verdict = 'pass' | 'model-failure' | 'harness-failure' | 'skipped';

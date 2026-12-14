// How the prerender server hands a command to a tab: it stores the command
// and its input in the tab's localStorage under a request key, and the host's
// command-runner route reads the request and removes it. localStorage belongs
// to the tab's browser context, which other tabs of the same affinity can
// share, so a context can hold several tabs' requests at once.

export const COMMAND_REQUEST_STORAGE_KEY_PREFIX = 'boxel-command-request:';

// The oldest request the host reads. Past this, no command will ever read
// it, so the prerender server may remove it to make room.
export const COMMAND_REQUEST_TTL_MS = 5 * 60 * 1000;

// The global under which the host offers the prerender server its run
// channel as it boots. The prerender server takes the channel and deletes the
// global once the tab reaches the standby route, before the tab loads any
// card module, so no page code ever sees it. An automation run's request goes
// to the tab through that channel rather than through localStorage, and the
// prerender server reads through it whether the run's script finished (ADR
// 025 §1.4).
export const RUN_CHANNEL_GLOBAL = '__boxelRunChannel';

// A request id starts with the time the request was stored, so a sweep can
// tell an abandoned request from a live one by its key alone, without
// reading a value that can be millions of characters.
export function commandRequestId(createdAt: number, unique: string): string {
  return `${createdAt}-${unique}`;
}

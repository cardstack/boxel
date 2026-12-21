// The prerender server hands a command's tab its sessions in the page's
// memory, on this global, rather than in `localStorage['boxel-session']`: a
// command's sessions must stay out of anywhere the tab keeps state, such as
// storage or a cookie (ADR 026 §1.2). That covers an automation run's token,
// the tab tokens of a command an OAuth app starts (`oauth-tab-token.ts`), and
// the sessions any other command holds. A capture an OAuth app starts gets its
// tab tokens here too. Every other render takes its sessions from that
// storage, and the prerender server deletes this global whenever it hands a
// tab sessions through storage, so a tab that serves a command and then
// something else never reads the command's sessions in place of its own.
//
// While the global is set, the host reads and writes the tab's sessions here
// and nowhere else, and drops them, with the realms that hold them, before
// the command answers. The one exception is the tab's own auth service
// worker, which the tab answers for the one request the worker asks about,
// with any of these sessions but a run's token (`sessionsForWorkerRequests`
// in the host).
export const inMemorySessionsGlobal = '__boxelInMemorySessions';

export function inMemorySessions(): Record<string, string> | undefined {
  let sessions = (globalThis as Record<string, unknown>)[
    inMemorySessionsGlobal
  ];
  return sessions && typeof sessions === 'object' && !Array.isArray(sessions)
    ? (sessions as Record<string, string>)
    : undefined;
}

export function clearInMemorySessions(): void {
  delete (globalThis as Record<string, unknown>)[inMemorySessionsGlobal];
}

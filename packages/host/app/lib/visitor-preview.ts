import { inMemorySessionsGlobal } from '@cardstack/runtime-common/in-memory-sessions';

// Host submode shows a page as a visitor who isn't signed in sees it in a
// frame with this name. A frame keeps its name across its navigations and
// reloads, which a query parameter would not survive.
export const VISITOR_PREVIEW_FRAME_NAME = 'boxel-visitor-preview';

export function isVisitorPreview(): boolean {
  return (
    typeof window !== 'undefined' && window.name === VISITOR_PREVIEW_FRAME_NAME
  );
}

// The frame shares this origin's local storage, where the author's realm
// sessions are, so it holds its sessions in memory instead, starting with
// none (see `inMemorySessions`). This runs as the app boots, before any
// service reads a session. A frame that gets a session anyway keeps it to
// itself: an in-memory session is never written to local storage.
if (isVisitorPreview()) {
  (globalThis as Record<string, unknown>)[inMemorySessionsGlobal] = {};
}

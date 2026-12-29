import type { FileMetaResourceResourceMeta } from './resource-types.ts';

// The single home for how a file's timestamps land in `meta`: the card key
// names (`resourceCreatedAt`, not the legacy `attributes.createdAt` spelling),
// mapped once. Every producer of a file-meta resource — the two indexed
// builders, the filesystem fallback, and the extract-time builder the
// prerender hydrates its FileDef from (`buildFileResource` in
// `file-extract/extract-chain.ts`) — spreads this so a hydrated FileDef
// exposes them through `getCardMeta` / its getters, and another producer
// can't silently reintroduce the mapping omission.
// Callers resolve their own defaults (the source values differ per path) and
// pass the two resolved values here.
export function fileMetaTimestamps(
  lastModified: number | undefined,
  createdAt: number | undefined,
): Pick<FileMetaResourceResourceMeta, 'lastModified' | 'resourceCreatedAt'> {
  return { lastModified, resourceCreatedAt: createdAt };
}

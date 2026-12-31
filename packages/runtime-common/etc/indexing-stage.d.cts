// The types of `indexing-stage.cjs`, for a package whose TypeScript config
// doesn't read JavaScript.
export type IndexingStage = 'shadow' | 'browser-fallback' | 'node-only';
export function indexingStage(): IndexingStage;

// `indexer_version` identifies the code that shapes what the Node indexer
// writes: the Module IR, resolved definitions in the `modules` table
// (`builder = 'node'`) and, later, Node-built `boxel_index` rows. It is a
// content hash of that code as built into the image, so nobody bumps it by
// hand: a change to any file under the inputs below changes it, and every
// entry or row keyed by the old value is rebuilt on its next read.
//
// The realm server and the worker each compute it when they start, with the
// same function over the same files (`packages/realm-server/lib/
// indexer-version.ts`), so the two images of one build report one value. Each
// process sets it here; code in runtime-common reads it with
// `indexerVersion()`.

// The hash covers everything the code under these paths runs: a realm-server
// test fails when a file under an input imports, other than as a type, a
// module outside the inputs or a package not in `INDEXER_VERSION_PACKAGES`.
// Add the resolver's and the Node indexer's directories, and what they
// import, as they land.

// Repo-relative paths whose files are hashed, each a directory walked
// recursively or a single file. A path that doesn't exist yet still
// contributes its name, so creating it changes the hash.
export const INDEXER_VERSION_INPUTS: readonly string[] = [
  // `@cardstack/bxl`: the formula compiler and runtime. Its package.json is
  // left out on purpose: a release bumps its `version` without changing code.
  'packages/bxl/src',
  // The Module IR parser.
  'packages/runtime-common/module-ir',
  // What the parser imports from the rest of runtime-common.
  'packages/runtime-common/babel-options.ts',
  'packages/runtime-common/content-hash.ts',
  'packages/runtime-common/content-tag-loader.ts',
  'packages/runtime-common/executable-extensions.ts',
  'packages/runtime-common/realm-prefixes.ts',
  'packages/runtime-common/realm-identifiers.ts',
];

// npm packages the inputs import, each resolved from a repo-relative package
// directory and hashed by the store entry pnpm installed it as (its version,
// its peers and any patch), with everything it depends on.
export const INDEXER_VERSION_PACKAGES: readonly {
  from: string;
  names: readonly string[];
}[] = [
  { from: 'packages/bxl', names: ['bessel', 'jstat', 'validator'] },
  {
    from: 'packages/runtime-common',
    names: [
      '@babel/parser',
      '@babel/traverse',
      'content-tag',
      'ember-source',
      'super-fast-md5',
    ],
  },
];

let current: string | undefined;

export function setIndexerVersion(version: string): void {
  current = version;
}

// The `indexer_version` of the running build. Throws in a process that never
// set it, rather than keying entries by a value that names no code.
export function indexerVersion(): string {
  if (current === undefined) {
    throw new Error(
      'indexer_version was not set: the process must call setIndexerVersion() at startup',
    );
  }
  return current;
}

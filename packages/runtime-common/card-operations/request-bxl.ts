import type { CardResource } from '../resource-types.ts';
import type {
  BxlMutationModule,
  ProgramContext,
  ProgramOverlays,
  ProgramReadEvent,
} from './executors.ts';
import type {
  BxlTransformModule,
  TransformProgramContext,
} from './transforms.ts';

// ============================================================================
// Where the realm evaluates the BXL a request runs: a policy's `where`
// predicates and grant expressions, and an operation's `input` and `output`
// stages and `transform` programs.
//
// Anyone who may write a realm can write that BXL, and BXL's own runtime
// limits can't stop all of it. They meter the evaluator's loops, not a single
// regular expression match or an allocation, so one program can hold the
// thread it runs on for minutes or run its process out of memory. A realm
// server serves every realm on that thread, so it runs these programs
// through a runner that evaluates them on other threads, under a time and a
// memory budget (ADR 064 §1.4). It installs the runner once at boot with
// `setRequestBxlRunner`.
//
// Anywhere no runner is installed, such as the browser and the host's tests,
// the programs run inline on the calling thread.
//
// A runner answers a program's failure with BXL's own error, the one the
// program would have thrown inline: a `BxlTransformError` for a transform
// program, a `BxlMutationError` for a mutation program. A program that runs
// past a budget fails the same way, so every caller already treats it as the
// program failing on its input. When the runner itself can't run a program,
// because BXL won't load or a thread won't start, it throws a
// `RequestBxlFault`, which no caller blames on the program's author.
// ============================================================================

export class RequestBxlFault extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RequestBxlFault';
  }
}

// Every program names the realm it is evaluated for: the realm whose policy or
// operation declared it. A runner shares its capacity out by realm, so one
// realm's programs can't take all of it.

// A transform program parsed and checked once, then run over many values.
export interface RequestTransformProgram {
  run(
    input: unknown,
    context: TransformProgramContext,
    realm: string,
  ): Promise<unknown>;
}

export interface RequestMutationOptions {
  realm: string;
  schema: unknown;
  syntax: 'readable' | 'solidified';
  programId: string;
  targetId?: string;
  context?: ProgramContext;
  overlays?: ProgramOverlays;
  // Resolves a link the card stores to the card it names. The program runs
  // elsewhere, so this is called from wherever it runs, and must answer
  // without waiting on anything.
  resolveReference: (reference: string) => string;
  // Each card the program links to.
  onLink: (id: string) => void;
  // Each value the program reads.
  onRead: (event: ProgramReadEvent) => void;
}

export interface RequestBxlRunner {
  prepareTransform(
    source: string,
    realm: string,
  ): Promise<RequestTransformProgram>;
  runTransform(
    source: string,
    input: unknown,
    context: TransformProgramContext,
    realm: string,
  ): Promise<unknown>;
  mutateCardSource(
    document: { data: CardResource },
    source: string,
    options: RequestMutationOptions,
  ): Promise<{ document: { data: CardResource } }>;
}

let installed: RequestBxlRunner | undefined;

// Install the runner this process evaluates request BXL with, or remove it
// with `undefined` to evaluate inline again.
export function setRequestBxlRunner(runner: RequestBxlRunner | undefined) {
  installed = runner;
}

export function requestBxl(): RequestBxlRunner {
  return installed ?? inlineRunner;
}

// Loaded through a specifier TypeScript can't follow, for the reason
// `transforms.ts` gives: bxl's sources stay out of every consumer's
// typecheck.
let transformModule: Promise<BxlTransformModule> | undefined;
let mutationModule: Promise<BxlMutationModule> | undefined;

function loadTransform(): Promise<BxlTransformModule> {
  transformModule ??= import('@cardstack/bxl/transform' as string).then(
    (module) => module as BxlTransformModule,
  );
  return transformModule.catch((e: unknown) => {
    throw new RequestBxlFault(`BXL could not be loaded`, { cause: e });
  });
}

function loadMutation(): Promise<BxlMutationModule> {
  mutationModule ??= import('@cardstack/bxl/mutation' as string).then(
    (module) => module as BxlMutationModule,
  );
  return mutationModule.catch((e: unknown) => {
    throw new RequestBxlFault(`BXL could not be loaded`, { cause: e });
  });
}

// Every program, on the calling thread: a stored program is already
// canonical, so it is parsed as solidified BXL.
const inlineRunner: RequestBxlRunner = {
  async prepareTransform(source) {
    let program = (await loadTransform()).prepareBxlTransform(source, {
      syntax: 'solidified',
    });
    return { run: async (input, context) => program.run(input, context) };
  },
  async runTransform(source, input, context) {
    return (await loadTransform()).runBxlTransform(source, input, context, {
      syntax: 'solidified',
    });
  },
  async mutateCardSource(document, source, options) {
    let { onLink, realm: _realm, ...rest } = options;
    return (await loadMutation()).mutateBxlCardSource(document, source, {
      ...rest,
      resolveCard: (id) => {
        onLink(id);
        return { id };
      },
    });
  },
};

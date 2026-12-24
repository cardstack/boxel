import QUnit from 'qunit';
const { module, test } = QUnit;

import type {
  AgentContext,
  SchedulableIssue,
  IssueData,
  ValidationResults,
} from '../src/factory-agent/index.ts';

import type {
  FactoryTool,
  ToolCallEntry,
} from '../src/factory-tool-builder.ts';
import type { AgentRunResult, LoopAgent } from '../src/factory-agent/index.ts';
import type { IssueStore } from '../src/issue-scheduler.ts';
import { createTestWorkspace } from './helpers/workspace-fixture.ts';

import {
  runIssueLoop,
  NoOpValidator,
  decideSessionStrategy,
  failureFingerprint,
  type IssueContextBuilderLike,
  type IssueLoopConfig,
  type Validator,
} from '../src/issue-loop.ts';

// ---------------------------------------------------------------------------
// MockIssueStore
// ---------------------------------------------------------------------------

class MockIssueStore implements IssueStore {
  issues: SchedulableIssue[];
  updateCalls: { issueId: string; updates: Record<string, unknown> }[] = [];
  commentCalls: {
    issueId: string;
    comment: { body: string; author: string };
  }[] = [];
  projectStatusCalls: string[] = [];

  constructor(issues: SchedulableIssue[]) {
    this.issues = issues.map((i) => ({ ...i }));
  }

  async listIssues(): Promise<SchedulableIssue[]> {
    return this.issues.map((i) => ({ ...i }));
  }

  async refreshIssue(issueId: string): Promise<SchedulableIssue> {
    let issue = this.issues.find((i) => i.id === issueId);
    if (!issue) {
      throw new Error(`Issue "${issueId}" not found in mock store`);
    }
    return { ...issue };
  }

  async updateIssue(
    issueId: string,
    updates: { status?: string },
  ): Promise<void> {
    this.updateCalls.push({ issueId, updates });
    // Apply status change so refreshIssue reflects it
    let issue = this.issues.find((i) => i.id === issueId);
    if (issue && updates.status) {
      issue.status = updates.status as SchedulableIssue['status'];
    }
  }

  async addComment(
    issueId: string,
    comment: { body: string; author: string },
  ): Promise<void> {
    this.commentCalls.push({ issueId, comment });
  }

  async updateProjectStatus(projectStatus: string): Promise<void> {
    this.projectStatusCalls.push(projectStatus);
  }
}

// ---------------------------------------------------------------------------
// MockLoopAgent
// ---------------------------------------------------------------------------

interface MockAgentTurn {
  toolCalls: { tool: string; args: Record<string, unknown> }[];
  /** Side effect: update issue status in the mock store after this turn. */
  updateIssue?: { id: string; status: SchedulableIssue['status'] };
}

class MockLoopAgent implements LoopAgent {
  private turns: MockAgentTurn[];
  private turnIndex = 0;
  private store: MockIssueStore;
  readonly receivedContexts: AgentContext[] = [];

  constructor(turns: MockAgentTurn[], store: MockIssueStore) {
    this.turns = turns;
    this.store = store;
  }

  async run(
    context: AgentContext,
    tools: FactoryTool[],
  ): Promise<AgentRunResult> {
    this.receivedContexts.push(context);

    if (this.turnIndex >= this.turns.length) {
      throw new Error(`MockLoopAgent exhausted at turn ${this.turnIndex + 1}`);
    }

    let turn = this.turns[this.turnIndex++];

    let toolCalls: ToolCallEntry[] = [];
    for (let call of turn.toolCalls) {
      let tool = tools.find((t) => t.name === call.tool);
      if (!tool) {
        throw new Error(`Tool "${call.tool}" not found`);
      }
      let start = Date.now();
      let result = await tool.execute(call.args);
      toolCalls.push({
        tool: call.tool,
        args: call.args,
        result,
        durationMs: Date.now() - start,
      });
    }

    // Apply side effect: update issue status in mock store
    if (turn.updateIssue) {
      let issue = this.store.issues.find((i) => i.id === turn.updateIssue!.id);
      if (issue) {
        issue.status = turn.updateIssue.status;
      }
    }

    // A stable per-turn session id so the loop's inner-iteration chaining
    // (resume the prior iteration's session) is observable in tests.
    return { status: 'done', toolCalls, sessionId: `sess-${this.turnIndex}` };
  }

  get callCount(): number {
    return this.turnIndex;
  }
}

// ---------------------------------------------------------------------------
// StubIssueContextBuilder
// ---------------------------------------------------------------------------

class StubIssueContextBuilder implements IssueContextBuilderLike {
  buildCalls: {
    issue: IssueData;
    targetRealm: string;
    validationResults?: ValidationResults;
    validationContext?: string;
    validationWarnings?: string;
    briefUrl?: string;
  }[] = [];

  async buildForIssue(params: {
    issue: IssueData;
    targetRealm: string;
    validationResults?: ValidationResults;
    briefUrl?: string;
  }): Promise<AgentContext> {
    this.buildCalls.push(params);
    return {
      project: { id: 'project-1' },
      issue: params.issue,
      knowledge: [],
      skills: [],
      targetRealm: params.targetRealm,
      validationResults: params.validationResults,
      briefUrl: params.briefUrl,
    };
  }
}

// ---------------------------------------------------------------------------
// MockValidator
// ---------------------------------------------------------------------------

class MockValidator implements Validator {
  private results: ValidationResults[];
  private callIndex = 0;

  constructor(results: ValidationResults[]) {
    this.results = results;
  }

  async validate(): Promise<ValidationResults> {
    if (this.callIndex >= this.results.length) {
      throw new Error(`MockValidator exhausted at call ${this.callIndex + 1}`);
    }
    return this.results[this.callIndex++];
  }

  formatForContext(results: ValidationResults): string {
    if (results.passed) {
      let warnings = results.steps.flatMap((s) => s.warnings ?? []);
      return [
        'All validation steps passed.',
        ...warnings.map((w) => w.message),
      ].join('\n');
    }
    let lines = results.steps
      .filter((s) => !s.passed)
      .map((s) => `${s.step}: ${s.errors.map((e) => e.message).join(', ')}`);
    return lines.join('\n');
  }

  get callCount(): number {
    return this.callIndex;
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeIssue(
  overrides: Partial<SchedulableIssue> & { id: string },
): SchedulableIssue {
  return {
    status: 'backlog',
    priority: 'medium',
    blockedBy: [],
    order: 0,
    summary: `Issue ${overrides.id}`,
    ...overrides,
  };
}

function makeTool(name: string, result: unknown = { ok: true }): FactoryTool {
  return {
    name,
    description: `Mock ${name}`,
    parameters: {},
    execute: async () => result,
  };
}

function makePassingValidation(): ValidationResults {
  return {
    passed: true,
    steps: [
      { step: 'parse', passed: true, errors: [] },
      { step: 'lint', passed: true, errors: [] },
      { step: 'evaluate', passed: true, errors: [] },
      { step: 'instantiate', passed: true, errors: [] },
      { step: 'test', passed: true, errors: [] },
    ],
  };
}

function makeFailingValidation(): ValidationResults {
  return {
    passed: false,
    steps: [
      { step: 'parse', passed: true, errors: [] },
      { step: 'lint', passed: false, errors: [{ message: 'lint error' }] },
      { step: 'evaluate', passed: true, errors: [] },
      { step: 'instantiate', passed: true, errors: [] },
      { step: 'test', passed: false, errors: [{ message: 'test failure' }] },
    ],
  };
}

const DEFAULT_TOOLS: FactoryTool[] = [
  makeTool('write_file'),
  makeTool('read_file'),
  makeTool('signal_done'),
];

function makeLoopConfig(
  overrides: Partial<IssueLoopConfig> & {
    issueStore: MockIssueStore;
    agent: LoopAgent;
  },
): IssueLoopConfig {
  return {
    contextBuilder: new StubIssueContextBuilder(),
    tools: DEFAULT_TOOLS,
    createValidator: () => new MockValidator([makePassingValidation()]),
    targetRealm: 'https://example.test/target/',
    // Unit tests don't exercise disk — a dummy path is fine because the
    // loop itself never reads or writes the workspace; it only invokes the
    // injected sync callback.
    workspaceDir: '/tmp/boxel-factory-test-unit',
    syncWorkspace: async () => ({ ok: true }),
    maxIterationsPerIssue: 5,
    maxOuterCycles: 50,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Happy path
// ---------------------------------------------------------------------------

module('issue-loop > happy path', function () {
  test('single issue completes in one iteration', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
          ],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator([makePassingValidation()]),
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.outerCycles, 1);
    assert.strictEqual(result.issueResults.length, 1);
    assert.strictEqual(result.issueResults[0].exitReason, 'done');
    assert.strictEqual(result.issueResults[0].innerIterations, 1);
    assert.strictEqual(result.issueResults[0].toolCallLog.length, 1);
  });
});

// ---------------------------------------------------------------------------
// 1b. Timing attribution
// ---------------------------------------------------------------------------

module('issue-loop > timing attribution', function () {
  test('tool-triggered syncs count as sync time, not agent time', async function (assert) {
    let syncCounter = 0;
    // A realm-touching `run_*` tool syncs the workspace before it runs. Model
    // that as a 500ms bump to the shared sync stopwatch during the agent turn.
    let toolThatSyncs: FactoryTool = {
      name: 'run_tests',
      description: 'Mock run_tests that syncs first',
      parameters: {},
      execute: async () => {
        syncCounter += 500;
        return { ok: true };
      },
    };

    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);
    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [{ tool: 'run_tests', args: {} }],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        tools: [toolThatSyncs],
        createValidator: () => new MockValidator([makePassingValidation()]),
        // Loop-owned syncs also advance the shared stopwatch.
        syncWorkspace: async () => {
          syncCounter += 10;
          return { ok: true };
        },
        getSyncElapsedMs: () => syncCounter,
      }),
    );

    let timing = result.issueResults[0].timing;
    assert.ok(timing, 'issue carries timing attribution');
    // The 500ms tool-triggered sync is attributed to sync...
    assert.ok(
      timing!.syncMs >= 500,
      `syncMs (${timing!.syncMs}) includes the tool-triggered sync`,
    );
    // ...and subtracted from the agent's wall clock, so the near-zero mock
    // turn leaves nothing once the 500ms tool sync is removed.
    assert.strictEqual(
      timing!.agentMs,
      0,
      'tool-sync time is not double-counted as agent time',
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Multiple issues with dependency
// ---------------------------------------------------------------------------

module('issue-loop > multiple issues', function () {
  test('first done unblocks second', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'a', status: 'backlog', priority: 'high', order: 1 }),
      makeIssue({
        id: 'b',
        status: 'backlog',
        priority: 'medium',
        order: 2,
        blockedBy: ['a'],
      }),
    ]);

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'a.gts', content: '' } },
          ],
          updateIssue: { id: 'a', status: 'done' },
        },
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'b.gts', content: '' } },
          ],
          updateIssue: { id: 'b', status: 'done' },
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator([makePassingValidation()]),
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.outerCycles, 2);
    assert.strictEqual(result.issueResults[0].issueId, 'a');
    assert.strictEqual(result.issueResults[0].exitReason, 'done');
    assert.strictEqual(result.issueResults[1].issueId, 'b');
    assert.strictEqual(result.issueResults[1].exitReason, 'done');
  });
});

// ---------------------------------------------------------------------------
// 3. Validation failure then fix
// ---------------------------------------------------------------------------

module('issue-loop > validation failure', function () {
  test('inner loop self-corrects after validation failure', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let agent = new MockLoopAgent(
      [
        // Iteration 1: write code, validation will fail
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
          ],
        },
        // Iteration 2: fix code, validation will pass
        {
          toolCalls: [
            {
              tool: 'write_file',
              args: { path: 'card.gts', content: 'v2 fixed' },
            },
          ],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
      ],
      store,
    );

    let contextBuilder = new StubIssueContextBuilder();

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        contextBuilder,
        createValidator: () =>
          new MockValidator([makeFailingValidation(), makePassingValidation()]),
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.issueResults[0].innerIterations, 2);
    assert.strictEqual(result.issueResults[0].exitReason, 'done');

    // Verify validation results were threaded into context
    assert.strictEqual(
      contextBuilder.buildCalls[0].validationResults,
      undefined,
      'first iteration has no prior validation',
    );
    assert.false(
      contextBuilder.buildCalls[1].validationResults?.passed,
      'second iteration gets failing validation from first',
    );
  });

  test('fix iterations chain the prior iteration session (no re-read)', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'c.gts', content: 'v1' } },
          ],
        },
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'c.gts', content: 'v2' } },
          ],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
      ],
      store,
    );

    await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () =>
          new MockValidator([makeFailingValidation(), makePassingValidation()]),
      }),
    );

    // Iteration 1 starts fresh (no prior session to chain).
    assert.strictEqual(
      agent.receivedContexts[0].resumeSession,
      undefined,
      'first iteration does not resume a session',
    );
    // Iteration 2 resumes iteration 1's session (sess-1) as a fork, so the
    // files/edits it already read stay in context instead of being re-read.
    assert.deepEqual(
      agent.receivedContexts[1].resumeSession,
      { sessionId: 'sess-1', fork: true },
      'second iteration forks the first iteration session',
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Blocked issue
// ---------------------------------------------------------------------------

module('issue-loop > blocked issue', function () {
  test('blocked issue exits inner loop, outer loop continues', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'a', status: 'backlog', priority: 'high', order: 1 }),
      makeIssue({ id: 'b', status: 'backlog', priority: 'medium', order: 2 }),
    ]);

    let agent = new MockLoopAgent(
      [
        // Issue a: agent marks as blocked
        {
          toolCalls: [{ tool: 'read_file', args: { path: 'brief.md' } }],
          updateIssue: { id: 'a', status: 'blocked' },
        },
        // Issue b: agent completes
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'b.gts', content: '' } },
          ],
          updateIssue: { id: 'b', status: 'done' },
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator([makePassingValidation()]),
      }),
    );

    assert.strictEqual(result.outcome, 'no_unblocked_issues');
    assert.strictEqual(result.outerCycles, 2);
    assert.strictEqual(result.issueResults[0].issueId, 'a');
    assert.strictEqual(result.issueResults[0].exitReason, 'blocked');
    assert.strictEqual(result.issueResults[1].issueId, 'b');
    assert.strictEqual(result.issueResults[1].exitReason, 'done');
  });
});

// ---------------------------------------------------------------------------
// 5. Max inner iterations
// ---------------------------------------------------------------------------

module('issue-loop > max inner iterations', function () {
  test('blocks issue when max iterations reached with failing validation', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let turns: MockAgentTurn[] = [];
    let validations: ValidationResults[] = [];

    for (let i = 0; i < 3; i++) {
      turns.push({
        toolCalls: [
          {
            tool: 'write_file',
            args: { path: 'card.gts', content: `attempt ${i}` },
          },
        ],
        // Agent never marks done — issue stays in_progress
      });
      validations.push(makeFailingValidation());
    }

    let agent = new MockLoopAgent(turns, store);

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator(validations),
        maxIterationsPerIssue: 3,
      }),
    );

    // When max iterations is hit with failing validation, issue is blocked
    assert.strictEqual(result.issueResults[0].exitReason, 'blocked');
    assert.strictEqual(result.issueResults[0].innerIterations, 3);
    assert.false(
      result.issueResults[0].lastValidation?.passed,
      'last validation was a failure',
    );
  });

  test('max iterations with passing validation keeps max_iterations exit reason', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let turns: MockAgentTurn[] = [];
    let validations: ValidationResults[] = [];

    for (let i = 0; i < 3; i++) {
      turns.push({
        toolCalls: [
          {
            tool: 'write_file',
            args: { path: 'card.gts', content: `attempt ${i}` },
          },
        ],
      });
      validations.push(makePassingValidation());
    }

    let agent = new MockLoopAgent(turns, store);

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator(validations),
        maxIterationsPerIssue: 3,
      }),
    );

    // When validation passes but issue not done, exit reason stays max_iterations
    assert.strictEqual(result.issueResults[0].exitReason, 'max_iterations');
    assert.strictEqual(result.issueResults[0].innerIterations, 3);
  });

  test('updateIssue called when blocking due to max iterations + failing validation', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let turns: MockAgentTurn[] = [];
    let validations: ValidationResults[] = [];

    for (let i = 0; i < 2; i++) {
      turns.push({
        toolCalls: [
          { tool: 'write_file', args: { path: 'card.gts', content: `v${i}` } },
        ],
      });
      validations.push(makeFailingValidation());
    }

    let agent = new MockLoopAgent(turns, store);

    await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator(validations),
        maxIterationsPerIssue: 2,
      }),
    );

    // First call sets in_progress, second call blocks
    let blockCall = store.updateCalls.find(
      (c) => c.updates.status === 'blocked',
    );
    assert.ok(blockCall, 'updateIssue called with status: blocked');
    assert.strictEqual(blockCall!.issueId, 'iss-1');

    // Failure context is now added as a comment, not overwriting description
    let commentCall = store.commentCalls.find((c) => c.issueId === 'iss-1');
    assert.ok(commentCall, 'addComment was called');
    assert.ok(
      commentCall!.comment.body.includes('max iteration limit'),
      'comment body includes reason',
    );
    assert.strictEqual(
      commentCall!.comment.author,
      'orchestrator',
      'comment author is orchestrator',
    );
  });
});

// ---------------------------------------------------------------------------
// 6. No unblocked issues
// ---------------------------------------------------------------------------

module('issue-loop > no unblocked issues', function () {
  test('outer loop exits immediately when all issues are blocked', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'a', status: 'backlog', blockedBy: ['b'] }),
      makeIssue({ id: 'b', status: 'blocked' }),
    ]);

    let agent = new MockLoopAgent([], store);

    let result = await runIssueLoop(
      makeLoopConfig({ agent, issueStore: store }),
    );

    assert.strictEqual(result.outcome, 'no_unblocked_issues');
    assert.strictEqual(result.outerCycles, 0);
    assert.strictEqual(result.issueResults.length, 0);
    assert.strictEqual(agent.callCount, 0, 'agent was never called');
  });
});

// ---------------------------------------------------------------------------
// 7. Empty project (no issues)
// ---------------------------------------------------------------------------

module('issue-loop > empty project', function () {
  test('loop exits immediately with no issues', async function (assert) {
    let store = new MockIssueStore([]);
    let agent = new MockLoopAgent([], store);

    let result = await runIssueLoop(
      makeLoopConfig({ agent, issueStore: store }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.outerCycles, 0);
    assert.strictEqual(result.issueResults.length, 0);
    assert.strictEqual(agent.callCount, 0, 'agent was never called');
  });
});

// ---------------------------------------------------------------------------
// 8. NoOpValidator (bootstrap)
// ---------------------------------------------------------------------------

module('issue-loop > NoOpValidator', function () {
  test('bootstrap issue with NoOpValidator completes', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({
        id: 'seed',
        status: 'backlog',
        priority: 'high',
        order: 1,
        summary: 'Process brief and create project artifacts',
      }),
    ]);

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            {
              tool: 'write_file',
              args: { path: 'Project/sticky-notes.json', content: '{}' },
            },
          ],
          updateIssue: { id: 'seed', status: 'done' },
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new NoOpValidator(),
        briefUrl: 'https://example.test/brief/',
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.issueResults[0].exitReason, 'done');
    assert.true(
      result.issueResults[0].lastValidation?.passed,
      'NoOpValidator returns passed',
    );
  });
});

// ---------------------------------------------------------------------------
// 8b. onBootstrapComplete hook
// ---------------------------------------------------------------------------

module('issue-loop > onBootstrapComplete hook', function () {
  function bootstrapSeedStore(): MockIssueStore {
    return new MockIssueStore([
      makeIssue({
        id: 'seed',
        status: 'backlog',
        priority: 'high',
        order: 1,
        issueType: 'bootstrap',
        summary: 'Process brief and create project artifacts',
      }),
    ]);
  }

  function boardWritingAgent(store: MockIssueStore): MockLoopAgent {
    return new MockLoopAgent(
      [
        {
          toolCalls: [
            {
              tool: 'write_file',
              args: { path: 'Boards/board.json', content: '{}' },
            },
          ],
          updateIssue: { id: 'seed', status: 'done' },
        },
      ],
      store,
    );
  }

  test('fires once after the bootstrap issue completes', async function (assert) {
    let store = bootstrapSeedStore();
    let agent = boardWritingAgent(store);

    let hookCalls = 0;
    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new NoOpValidator(),
        onBootstrapComplete: async () => {
          hookCalls++;
        },
      }),
    );

    assert.strictEqual(result.issueResults[0].exitReason, 'done');
    assert.strictEqual(
      hookCalls,
      1,
      'hook fires exactly once, after the bootstrap issue',
    );
  });

  test('does not fire for a non-bootstrap issue', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({
        id: 'iss-1',
        status: 'backlog',
        priority: 'high',
        order: 1,
        issueType: 'feature',
      }),
    ]);
    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
          ],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
      ],
      store,
    );

    let hookCalls = 0;
    await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        onBootstrapComplete: async () => {
          hookCalls++;
        },
      }),
    );

    assert.strictEqual(hookCalls, 0, 'hook only fires for the bootstrap issue');
  });

  test('does not fire when the bootstrap issue ends blocked', async function (assert) {
    let store = bootstrapSeedStore();
    // Bootstrap agent gives up before creating the board.
    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [{ tool: 'read_file', args: { path: 'brief.md' } }],
          updateIssue: { id: 'seed', status: 'blocked' },
        },
      ],
      store,
    );

    let hookCalls = 0;
    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new NoOpValidator(),
        onBootstrapComplete: async () => {
          hookCalls++;
        },
      }),
    );

    assert.strictEqual(result.issueResults[0].exitReason, 'blocked');
    assert.strictEqual(
      hookCalls,
      0,
      'hook does not fire when the bootstrap issue did not complete',
    );
  });

  test('a throwing hook is swallowed and does not abort the loop', async function (assert) {
    let store = bootstrapSeedStore();
    let agent = boardWritingAgent(store);

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new NoOpValidator(),
        onBootstrapComplete: async () => {
          throw new Error('link failed');
        },
      }),
    );

    assert.strictEqual(
      result.outcome,
      'all_issues_done',
      'loop still completes even though the hook threw',
    );
    assert.strictEqual(result.issueResults[0].exitReason, 'done');
  });
});

// ---------------------------------------------------------------------------
// 9. Context threading
// ---------------------------------------------------------------------------

module('issue-loop > context threading', function () {
  test('validationResults from prior iteration passed to context', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let failValidation = makeFailingValidation();

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'a.gts', content: 'v1' } },
          ],
        },
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'a.gts', content: 'v2' } },
          ],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
      ],
      store,
    );

    let contextBuilder = new StubIssueContextBuilder();

    await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        contextBuilder,
        createValidator: () =>
          new MockValidator([failValidation, makePassingValidation()]),
      }),
    );

    assert.strictEqual(
      contextBuilder.buildCalls[0].validationResults,
      undefined,
      'first iteration has no validation results',
    );
    assert.deepEqual(
      contextBuilder.buildCalls[1].validationResults,
      failValidation,
      'second iteration receives failing validation from first',
    );
  });
});

module('issue-loop > validation warnings', function () {
  function makeWarnedValidation(): ValidationResults {
    let results = makePassingValidation();
    results.steps[1].warnings = [{ message: 'card.gts:4 use a BXL formula' }];
    return results;
  }

  async function runTurns(
    turns: { signalDone: boolean }[],
    validations: ValidationResults[],
    overrides: Pick<Partial<IssueLoopConfig>, 'syncWorkspace'> = {},
  ) {
    let store = new MockIssueStore([makeIssue({ id: 'iss-1' })]);
    let agent = new MockLoopAgent(
      turns.map(({ signalDone }) => ({
        toolCalls: [
          { tool: 'write_file', args: { path: 'card.gts', content: 'v' } },
          ...(signalDone ? [{ tool: 'signal_done', args: {} }] : []),
        ],
      })),
      store,
    );
    let contextBuilder = new StubIssueContextBuilder();
    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        contextBuilder,
        createValidator: () => new MockValidator(validations),
        ...overrides,
      }),
    );
    return { result, agent, contexts: contextBuilder.buildCalls };
  }

  test('do not start another turn once the agent has signaled done', async function (assert) {
    let { result, agent } = await runTurns(
      [{ signalDone: true }],
      [makeWarnedValidation()],
    );

    assert.strictEqual(agent.callCount, 1);
    assert.strictEqual(result.issueResults[0].exitReason, 'done');
  });

  test('go along with the next turn when the agent has not', async function (assert) {
    let { contexts } = await runTurns(
      [{ signalDone: false }, { signalDone: true }],
      [makeWarnedValidation(), makePassingValidation()],
    );

    assert.strictEqual(contexts.length, 2);
    assert.strictEqual(contexts[0].validationWarnings, undefined);
    assert.true(
      contexts[1].validationWarnings?.includes('card.gts:4 use a BXL formula'),
    );
    assert.strictEqual(
      contexts[1].validationContext,
      undefined,
      'so the turn is not taken for one that fixes failures',
    );
  });

  test('go along with the notice of a failed sync', async function (assert) {
    let syncs = 0;
    let { contexts } = await runTurns(
      [{ signalDone: true }, { signalDone: true }],
      [makeWarnedValidation(), makePassingValidation()],
      {
        // The first turn's syncs, before and after validation, both fail.
        syncWorkspace: async () =>
          ++syncs <= 2 ? { ok: false, error: 'realm said 500' } : { ok: true },
      },
    );

    assert.strictEqual(contexts.length, 2);
    assert.true(contexts[1].validationContext?.includes('realm said 500'));
    assert.true(
      contexts[1].validationWarnings?.includes('card.gts:4 use a BXL formula'),
    );
  });

  test('go along when the reviewer sends the issue back', async function (assert) {
    let workspace = createTestWorkspace();
    let store = new MockIssueStore([makeIssue({ id: 'iss-1' })]);
    let done = { toolCalls: [{ tool: 'signal_done', args: {} }] };
    let agent = new MockLoopAgent(
      [
        done,
        { toolCalls: [{ tool: 'request_rework', args: {} }] },
        done,
        { toolCalls: [] },
      ],
      store,
    );
    let contextBuilder = new StubIssueContextBuilder();

    await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        contextBuilder,
        workspaceDir: workspace.dir,
        tools: [
          ...DEFAULT_TOOLS,
          {
            name: 'request_rework',
            description: "Writes the reviewer's verdict file",
            parameters: { type: 'object', properties: {} },
            execute: async () =>
              workspace.write(
                '.factory-scratch/review-verdict.json',
                JSON.stringify({
                  verdict: 'rework',
                  feedback: 'Make the title bigger',
                }),
              ),
          },
        ],
        renderGate: {
          captureCards: async () => [],
        } as unknown as IssueLoopConfig['renderGate'],
        createValidator: () =>
          new MockValidator([makeWarnedValidation(), makePassingValidation()]),
      }),
    );

    let reworkTurn = contextBuilder.buildCalls.find((call) =>
      call.validationContext?.includes('Make the title bigger'),
    );
    assert.true(
      reworkTurn?.validationWarnings?.includes('card.gts:4 use a BXL formula'),
    );
  });

  test('a pass without warnings sends nothing', async function (assert) {
    let { contexts } = await runTurns(
      [{ signalDone: false }, { signalDone: true }],
      [makePassingValidation(), makePassingValidation()],
    );

    assert.strictEqual(contexts[1].validationWarnings, undefined);
    assert.strictEqual(contexts[1].validationContext, undefined);
  });

  test('a failure carries its own, so they are not sent twice', async function (assert) {
    let failing = makeFailingValidation();
    failing.steps[1].warnings = [{ message: 'card.gts:4 use a BXL formula' }];
    let { contexts } = await runTurns(
      [{ signalDone: true }, { signalDone: true }],
      [failing, makePassingValidation()],
    );

    assert.true(contexts[1].validationContext?.includes('lint error'));
    assert.strictEqual(contexts[1].validationWarnings, undefined);
  });
});

// ---------------------------------------------------------------------------
// 10. Brief URL threading
// ---------------------------------------------------------------------------

module('issue-loop > brief URL threading', function () {
  test('briefUrl is passed through to buildForIssue', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'seed', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'p.json', content: '{}' } },
          ],
          updateIssue: { id: 'seed', status: 'done' },
        },
      ],
      store,
    );

    let contextBuilder = new StubIssueContextBuilder();

    await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        contextBuilder,
        createValidator: () => new MockValidator([makePassingValidation()]),
        briefUrl: 'https://example.test/brief/',
      }),
    );

    assert.strictEqual(
      contextBuilder.buildCalls[0].briefUrl,
      'https://example.test/brief/',
      'briefUrl is passed to buildForIssue',
    );
  });
});

// ---------------------------------------------------------------------------
// 11. New issues created mid-loop
// ---------------------------------------------------------------------------

module('issue-loop > new issues mid-loop', function () {
  test('agent creates new issues that are picked up by outer loop', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'seed', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let agent = new MockLoopAgent(
      [
        // Seed issue: agent creates it and marks done,
        // and adds a new issue to the store (simulating tool side-effect)
        {
          toolCalls: [
            {
              tool: 'write_file',
              args: { path: 'project.json', content: '{}' },
            },
          ],
          updateIssue: { id: 'seed', status: 'done' },
        },
        // New issue: agent works on it
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: '' } },
          ],
          updateIssue: { id: 'new-1', status: 'done' },
        },
      ],
      store,
    );

    // After the seed issue completes and loadIssues() is called,
    // the store should include the new issue
    let originalListIssues = store.listIssues.bind(store);
    let listCalls = 0;
    store.listIssues = async () => {
      listCalls++;
      if (listCalls > 1) {
        // After first reload, simulate the agent having created a new issue
        if (!store.issues.find((i) => i.id === 'new-1')) {
          store.issues.push(
            makeIssue({
              id: 'new-1',
              status: 'backlog',
              priority: 'medium',
              order: 2,
            }),
          );
        }
      }
      return originalListIssues();
    };

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator([makePassingValidation()]),
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.outerCycles, 2);
    assert.strictEqual(result.issueResults[0].issueId, 'seed');
    assert.strictEqual(result.issueResults[1].issueId, 'new-1');
  });
});

// ---------------------------------------------------------------------------
// 12. createValidator receives issue ID
// ---------------------------------------------------------------------------

module('issue-loop > createValidator receives issue ID', function () {
  test('createValidator is called with the current issue ID', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({
        id: 'Issues/sticky-note-define-core',
        status: 'backlog',
        priority: 'high',
        order: 1,
      }),
      makeIssue({
        id: 'Issues/sticky-note-catalog-spec',
        status: 'backlog',
        priority: 'medium',
        order: 2,
      }),
    ]);

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'a.gts', content: '' } },
          ],
          updateIssue: {
            id: 'Issues/sticky-note-define-core',
            status: 'done',
          },
        },
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'b.gts', content: '' } },
          ],
          updateIssue: {
            id: 'Issues/sticky-note-catalog-spec',
            status: 'done',
          },
        },
      ],
      store,
    );

    let receivedIssueIds: string[] = [];

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: (issueId: string) => {
          receivedIssueIds.push(issueId);
          return new MockValidator([makePassingValidation()]);
        },
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.deepEqual(
      receivedIssueIds,
      ['Issues/sticky-note-define-core', 'Issues/sticky-note-catalog-spec'],
      'createValidator received the correct issue IDs in order',
    );
  });
});

// ---------------------------------------------------------------------------
// 13. Auto-mark done when agent calls signal_done + validation passes
// ---------------------------------------------------------------------------

module('issue-loop > auto-mark done on signal_done', function () {
  test('auto-marks issue done when agent calls signal_done and validation passes', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    // Agent calls signal_done but does NOT update issue status
    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
            { tool: 'signal_done', args: {} },
          ],
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator([makePassingValidation()]),
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.issueResults[0].exitReason, 'done');
    assert.strictEqual(result.issueResults[0].innerIterations, 1);

    // Verify the loop auto-marked the issue as done
    let doneUpdate = store.updateCalls.find(
      (c) => c.issueId === 'iss-1' && c.updates.status === 'done',
    );
    assert.ok(doneUpdate, 'loop called updateIssue with status: done');
  });
});

// ---------------------------------------------------------------------------
// 14. signal_done + validation fails → continues iterating (no done status)
// ---------------------------------------------------------------------------

module('issue-loop > signal_done with failing validation', function () {
  test('does not mark done when agent signals done but validation fails', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let agent = new MockLoopAgent(
      [
        // Iteration 1: agent signals done but validation fails
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
            { tool: 'signal_done', args: {} },
          ],
        },
        // Iteration 2: agent fixes code and signals done, validation passes
        {
          toolCalls: [
            {
              tool: 'write_file',
              args: { path: 'card.gts', content: 'v2 fixed' },
            },
            { tool: 'signal_done', args: {} },
          ],
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () =>
          new MockValidator([makeFailingValidation(), makePassingValidation()]),
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.issueResults[0].exitReason, 'done');
    assert.strictEqual(
      result.issueResults[0].innerIterations,
      2,
      'took 2 iterations because validation failed on first',
    );

    // Only one done call — from the second iteration when validation passed
    let doneCalls = store.updateCalls.filter(
      (c) => c.updates.status === 'done',
    );
    assert.strictEqual(
      doneCalls.length,
      1,
      'only marked done once (after validation passed)',
    );
  });
});

// ---------------------------------------------------------------------------
// 15. Issue set to in_progress on pickup
// ---------------------------------------------------------------------------

module('issue-loop > in_progress on pickup', function () {
  test('sets issue to in_progress when picked up from backlog', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
          ],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
      ],
      store,
    );

    await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator([makePassingValidation()]),
      }),
    );

    let firstUpdate = store.updateCalls[0];
    assert.strictEqual(
      firstUpdate.updates.status,
      'in_progress',
      'first updateIssue call sets in_progress',
    );
    assert.strictEqual(firstUpdate.issueId, 'iss-1');
  });
});

// ---------------------------------------------------------------------------
// 16. Project marked completed when all issues done
// ---------------------------------------------------------------------------

module('issue-loop > project completion', function () {
  test('project status set to completed when all issues done', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
            { tool: 'signal_done', args: {} },
          ],
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator([makePassingValidation()]),
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.deepEqual(
      store.projectStatusCalls,
      ['completed'],
      'project status set to completed',
    );
  });

  test('project status NOT set when some issues blocked', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
    ]);

    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [{ tool: 'read_file', args: { path: 'brief.md' } }],
          updateIssue: { id: 'iss-1', status: 'blocked' },
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        createValidator: () => new MockValidator([makePassingValidation()]),
      }),
    );

    assert.strictEqual(result.outcome, 'no_unblocked_issues');
    assert.deepEqual(
      store.projectStatusCalls,
      [],
      'project status NOT updated when issues blocked',
    );
  });
});

// ---------------------------------------------------------------------------
// Session-reuse decision
// ---------------------------------------------------------------------------

function failing(steps: Record<string, number>): ValidationResults {
  let names = new Set(Object.keys(steps));
  return {
    passed: false,
    steps: (['parse', 'lint', 'evaluate', 'instantiate', 'test'] as const).map(
      (step) => ({
        step,
        passed: !names.has(step),
        errors: names.has(step)
          ? Array.from({ length: steps[step] }, () => ({
              message: `${step} err`,
            }))
          : [],
      }),
    ),
  };
}

module('issue-loop > failureFingerprint', function () {
  test('empty for passing or missing results', function (assert) {
    assert.deepEqual(failureFingerprint(undefined), {
      steps: '',
      errorCount: 0,
    });
    assert.deepEqual(failureFingerprint(makePassingValidation()), {
      steps: '',
      errorCount: 0,
    });
  });

  test('sorted failing steps + total error count', function (assert) {
    assert.deepEqual(failureFingerprint(failing({ test: 2, lint: 1 })), {
      steps: 'lint,test',
      errorCount: 3,
    });
  });
});

module('issue-loop > decideSessionStrategy', function () {
  test('first turn is always fresh', function (assert) {
    let d = decideSessionStrategy({
      iteration: 1,
      hasPriorSession: false,
      chainDepth: 0,
    });
    assert.strictEqual(d.strategy, 'fresh');
  });

  test('no prior session is fresh even past iteration 1', function (assert) {
    let d = decideSessionStrategy({
      iteration: 3,
      hasPriorSession: false,
      chainDepth: 0,
    });
    assert.strictEqual(d.strategy, 'fresh');
  });

  test('continues while converging (fewer errors, same step)', function (assert) {
    let d = decideSessionStrategy({
      iteration: 3,
      hasPriorSession: true,
      chainDepth: 1,
      previousFailure: failureFingerprint(failing({ lint: 3 })),
      currentFailure: failureFingerprint(failing({ lint: 1 })),
    });
    assert.strictEqual(d.strategy, 'continue');
  });

  test('resets to fresh when the same failure repeats with no progress', function (assert) {
    let same = failureFingerprint(failing({ lint: 2 }));
    let d = decideSessionStrategy({
      iteration: 3,
      hasPriorSession: true,
      chainDepth: 1,
      previousFailure: same,
      currentFailure: same,
    });
    assert.strictEqual(d.strategy, 'fresh');
  });

  test('resets to fresh at the chain cap', function (assert) {
    let d = decideSessionStrategy({
      iteration: 5,
      hasPriorSession: true,
      chainDepth: 3,
      previousFailure: failureFingerprint(failing({ lint: 3 })),
      currentFailure: failureFingerprint(failing({ test: 1 })),
    });
    assert.strictEqual(d.strategy, 'fresh');
  });
});

// ---------------------------------------------------------------------------
// Phase gating — issues beyond the run's target phase await an operator
// ---------------------------------------------------------------------------

module('issue-loop > tests always gate once written', function (hooks) {
  let workspace: { dir: string; cleanup: () => void };

  hooks.beforeEach(async function () {
    let { mkdtemp } = await import('node:fs/promises');
    let { tmpdir } = await import('node:os');
    let { join } = await import('node:path');
    let { rmSync } = await import('node:fs');
    let dir = await mkdtemp(join(tmpdir(), 'issue-loop-tests-gate-'));
    workspace = {
      dir,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  });
  hooks.afterEach(function () {
    workspace.cleanup();
  });

  async function runOneIssue(workspaceDir: string) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', order: 1 }),
    ]);
    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
          ],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
      ],
      store,
    );
    let captured: { includeTests?: boolean }[] = [];
    await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        workspaceDir,
        createValidator: (_id, options) => {
          captured.push(options ?? {});
          return new MockValidator([makePassingValidation()]);
        },
      }),
    );
    return captured;
  }

  test('no test files in the workspace → test step stays off', async function (assert) {
    let captured = await runOneIssue(workspace.dir);
    assert.strictEqual(captured.length, 1);
    assert.notOk(captured[0].includeTests, 'no tests to gate with');
  });

  test('a .test.gts in the workspace turns the test step on for any issue', async function (assert) {
    let { writeFile } = await import('node:fs/promises');
    let { join } = await import('node:path');
    await writeFile(
      join(workspace.dir, 'card.test.gts'),
      'export function runTests() {}',
    );
    let captured = await runOneIssue(workspace.dir);
    assert.strictEqual(captured.length, 1);
    assert.true(
      captured[0].includeTests,
      'hardening-written tests gate subsequent issues',
    );
  });
});

module('issue-loop > phase gating', function () {
  function makePolishStore(): MockIssueStore {
    return new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'backlog', priority: 'high', order: 1 }),
      makeIssue({
        id: 'iss-1-pass-2',
        status: 'backlog',
        priority: 'low',
        order: 2,
        issueType: 'enhancement',
        summary: 'Pass 2 — polish',
      }),
    ]);
  }

  test('polishing-phase issues stay on the board by default', async function (assert) {
    let store = makePolishStore();
    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
          ],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({ agent, issueStore: store }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.issueResults.length, 1, 'only iss-1 executed');
    assert.strictEqual(result.issueResults[0].issueId, 'iss-1');
    let polish = (await store.listIssues()).find(
      (i) => i.id === 'iss-1-pass-2',
    );
    assert.strictEqual(
      polish?.status,
      'backlog',
      'polish issue untouched, awaiting operator',
    );
  });

  test('--to-phase polishing executes enhancement issues', async function (assert) {
    let store = makePolishStore();
    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v1' } },
          ],
          updateIssue: { id: 'iss-1', status: 'done' },
        },
        {
          toolCalls: [
            { tool: 'write_file', args: { path: 'card.gts', content: 'v2' } },
          ],
          updateIssue: { id: 'iss-1-pass-2', status: 'done' },
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({
        agent,
        issueStore: store,
        toPhase: 'polishing',
      }),
    );

    assert.strictEqual(result.outcome, 'all_issues_done');
    assert.strictEqual(result.issueResults.length, 2, 'both issues executed');
    assert.deepEqual(
      result.issueResults.map((r) => r.issueId),
      ['iss-1', 'iss-1-pass-2'],
    );
  });

  test('hardening issues stay on the board at the default target', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'done', order: 1 }),
      makeIssue({
        id: 'harden-iss-1',
        status: 'backlog',
        order: 2,
        issueType: 'hardening',
        summary: 'Harden: iss-1',
      }),
    ]);
    let agent = new MockLoopAgent([], store);

    let result = await runIssueLoop(
      makeLoopConfig({ agent, issueStore: store }),
    );

    assert.strictEqual(result.issueResults.length, 0, 'nothing executed');
    let harden = (await store.listIssues()).find(
      (i) => i.id === 'harden-iss-1',
    );
    assert.strictEqual(harden?.status, 'backlog', 'hardening issue parked');
  });

  test('--to-phase hardening executes hardening issues but parks polish', async function (assert) {
    let store = new MockIssueStore([
      makeIssue({ id: 'iss-1', status: 'done', order: 1 }),
      makeIssue({
        id: 'harden-iss-1',
        status: 'backlog',
        order: 2,
        issueType: 'hardening',
        summary: 'Harden: iss-1',
      }),
      makeIssue({
        id: 'iss-1-pass-2',
        status: 'backlog',
        order: 3,
        issueType: 'enhancement',
        summary: 'Pass 2 — polish',
      }),
    ]);
    let agent = new MockLoopAgent(
      [
        {
          toolCalls: [
            {
              tool: 'write_file',
              args: { path: 'card.test.gts', content: 'tests' },
            },
          ],
          updateIssue: { id: 'harden-iss-1', status: 'done' },
        },
      ],
      store,
    );

    let result = await runIssueLoop(
      makeLoopConfig({ agent, issueStore: store, toPhase: 'hardening' }),
    );

    assert.deepEqual(
      result.issueResults.map((r) => r.issueId),
      ['harden-iss-1'],
      'hardening executed',
    );
    let polish = (await store.listIssues()).find(
      (i) => i.id === 'iss-1-pass-2',
    );
    assert.strictEqual(polish?.status, 'backlog', 'polish still parked');
  });
});

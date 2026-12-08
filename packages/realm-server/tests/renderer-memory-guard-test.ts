import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type {
  CgroupMemory,
  ChromeProcessMemory,
} from '../prerender/chrome-memory.ts';
import type { MemoryLimit } from '../prerender/chrome-memory.ts';
import { RendererMemoryGuard } from '../prerender/renderer-memory-guard.ts';

function processMemory(
  rendererMaxMB: number,
  rendererMaxPid: number | null,
  workingSetMB: number,
): ChromeProcessMemory {
  return {
    browserMB: 150,
    gpuMB: 80,
    rendererCount: 3,
    rendererSumMB: rendererMaxMB + 400,
    rendererMaxMB,
    rendererMaxPid,
    otherMB: 50,
    cgroup: { workingSetMB, anonMB: workingSetMB, fileMB: 0 },
  };
}

module(basename(import.meta.filename), function () {
  // A 16 GB task: the guard acts from a 12 GB working set.
  function guardOver(readings: {
    cgroup: CgroupMemory | null;
    memory?: ChromeProcessMemory | null;
    limit?: MemoryLimit;
  }) {
    let killed: number[] = [];
    let processReads = 0;
    let guard = new RendererMemoryGuard({
      readCgroup: async () => readings.cgroup,
      readMemory: async () => {
        processReads++;
        return readings.memory ?? null;
      },
      readLimit: async () =>
        readings.limit ?? { limitMB: 16_384, source: 'cgroup' },
      kill: (pid) => killed.push(pid),
    });
    return { guard, killed, processReads: () => processReads };
  }

  test('kills the largest renderer once the task nears its memory limit', async function (assert) {
    let { guard, killed } = guardOver({
      cgroup: { workingSetMB: 14_000, anonMB: 14_000, fileMB: 0 },
      memory: processMemory(11_500, 4321, 14_000),
    });
    let kill = await guard.check();
    assert.deepEqual(killed, [4321]);
    assert.deepEqual(kill, {
      pid: 4321,
      rendererMB: 11_500,
      workingSetMB: 14_000,
      limitMB: 16_384,
    });
  });

  test("acts against the ECS task's memory, not the larger machine it runs on", async function (assert) {
    // A 16 GiB Fargate task on a machine reporting 19,740 MB, holding
    // 14,568 MB with one renderer at 11,332 MB.
    let reading = {
      cgroup: { workingSetMB: 14_568, anonMB: 14_568, fileMB: 0 },
      memory: processMemory(11_332, 4321, 14_568),
    };
    let againstMachine = guardOver({
      ...reading,
      limit: { limitMB: 19_740, source: 'machine' },
    });
    assert.strictEqual(
      await againstMachine.guard.check(),
      undefined,
      "below three quarters of the machine's memory",
    );
    let againstTask = guardOver({
      ...reading,
      limit: { limitMB: 16_384, source: 'task' },
    });
    await againstTask.guard.check();
    assert.deepEqual(
      againstTask.killed,
      [4321],
      "past three quarters of the task's",
    );
  });

  test('leaves the browser alone while the task is below the threshold', async function (assert) {
    let { guard, killed, processReads } = guardOver({
      cgroup: { workingSetMB: 9_000, anonMB: 9_000, fileMB: 0 },
      memory: processMemory(8_000, 4321, 9_000),
    });
    assert.strictEqual(await guard.check(), undefined);
    assert.deepEqual(killed, []);
    assert.strictEqual(
      processReads(),
      0,
      'the process tree is not walked while the cgroup is well under its limit',
    );
  });

  test('does not kill an ordinary renderer in a task that is merely busy', async function (assert) {
    // Many renderers near the limit together, none of them large.
    let { guard, killed } = guardOver({
      cgroup: { workingSetMB: 13_000, anonMB: 13_000, fileMB: 0 },
      memory: processMemory(900, 4321, 13_000),
    });
    assert.strictEqual(await guard.check(), undefined);
    assert.deepEqual(killed, []);
  });

  test('does nothing without a cgroup or browser reading', async function (assert) {
    let noCgroup = guardOver({ cgroup: null });
    assert.strictEqual(await noCgroup.guard.check(), undefined);
    assert.deepEqual(noCgroup.killed, []);

    let noBrowser = guardOver({
      cgroup: { workingSetMB: 15_000, anonMB: 15_000, fileMB: 0 },
      memory: null,
    });
    assert.strictEqual(await noBrowser.guard.check(), undefined);
    assert.deepEqual(noBrowser.killed, []);

    let noRenderer = guardOver({
      cgroup: { workingSetMB: 15_000, anonMB: 15_000, fileMB: 0 },
      memory: processMemory(0, null, 15_000),
    });
    assert.strictEqual(await noRenderer.guard.check(), undefined);
    assert.deepEqual(noRenderer.killed, []);
  });

  test('kills a renderer only once while the kernel reclaims it', async function (assert) {
    let { guard, killed } = guardOver({
      cgroup: { workingSetMB: 14_000, anonMB: 14_000, fileMB: 0 },
      memory: processMemory(11_500, 4321, 14_000),
    });
    await guard.check();
    assert.strictEqual(await guard.check(), undefined);
    assert.deepEqual(killed, [4321]);
  });

  test('a renderer that has already exited does not stop the guard', async function (assert) {
    let attempts = 0;
    let guard = new RendererMemoryGuard({
      readCgroup: async () => ({
        workingSetMB: 14_000,
        anonMB: 14_000,
        fileMB: 0,
      }),
      readMemory: async () => processMemory(11_500, 4321, 14_000),
      readLimit: async () => ({ limitMB: 16_384, source: 'cgroup' }),
      kill: () => {
        attempts++;
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      },
    });
    let kill = await guard.check();
    assert.strictEqual(attempts, 1);
    assert.strictEqual(kill?.pid, 4321);
  });
});

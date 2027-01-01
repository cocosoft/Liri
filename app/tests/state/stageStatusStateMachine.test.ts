/**
 * 阶段状态机迁移（P1 to-migrate，2027-01-02）。
 *
 * 断言：
 * ① `StageStatus` 迁移到统一 `StateMachine` 引擎（每阶段一台，注册 `stage:<instance>:<stageId>`）；
 * ② 阶段推进经转移表，completed 为终态，非法迁移 fail-fast；
 * ③ 目录登记 `stage` 条目且规则表锚点真实。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  StageOrchestrator,
  type StageChainRecord,
  type StageOrchestratorDeps,
} from '../../src/tasks/StageOrchestrator';
import {
  STAGE_STATUS_TRANSITIONS,
  type StageStatus,
} from '../../src/tasks/stageStatus';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import { IllegalTransitionError } from '@openliri/infra/state/errors';
import type { StateMachine } from '@openliri/infra/state/engine/StateMachine';

const STATES: StageStatus[] = [
  'pending',
  'running',
  'awaiting_approval',
  'completed',
  'failed',
];

const dataDir = mkdtempSync(join(tmpdir(), 'stage-orch-state-sm-'));
process.env.LIRI_DATA_DIR = dataDir;

afterAll(async () => {
  const { closePdcaCheckpointStore } =
    await import('../../src/tasks/PdcaWorkItemBridge');
  closePdcaCheckpointStore();
  const { getLoopRunStore } = await import('@openliri/infra/system/loopRuns');
  await getLoopRunStore().close();
  delete process.env.LIRI_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

const deps = (): StageOrchestratorDeps => ({
  runStage: async (stage: { id: string }) => ({
    artifact: `产物-${stage.id}`,
    tokens: 1,
  }),
  cardIO: { open: async () => null, expire: async () => {} },
});

function getStageMachine(
  orch: StageOrchestrator,
  stageId: string
): StateMachine<StageStatus> | undefined {
  return (
    orch as unknown as {
      getStateMachine?: (id: string) => StateMachine<StageStatus>;
    }
  ).getStateMachine?.(stageId);
}

describe('StageStatus 状态机迁移', () => {
  test('转移规则表自洽：键集合 = states，目标 ⊆ states，非终态有出边', () => {
    const rules = STAGE_STATUS_TRANSITIONS;
    expect(Object.keys(rules).sort()).toEqual([...STATES].sort());
    for (const [from, targets] of Object.entries(rules)) {
      for (const to of targets) {
        expect(STATES, `${from}→${to} 目标未登记`).toContain(to);
      }
      if (from !== 'completed') {
        expect(targets.length, `${from} 非终态无出边`).toBeGreaterThan(0);
      }
    }
    expect(rules.completed).toEqual([]);
  });

  test('阶段推进经 StateMachine 并注册到 StateMachineRegistry', async () => {
    const orch = StageOrchestrator.create(
      'stage-sm-1',
      '开发一个结算模块',
      's-sm-1',
      deps(),
      {},
      undefined,
      { autoApproveStages: true }
    );
    const reqMachine = getStageMachine(orch, 'requirement');
    expect(reqMachine).toBeDefined();
    expect(reqMachine!.getState()).toBe('pending');
    const registry = StateMachineRegistry.getInstance();
    const registryId = registry
      .listActive()
      .find(
        (id) =>
          id.startsWith('stage:') &&
          registry.find(id) === (reqMachine as unknown as StateMachine<string>)
      );
    expect(registryId).toBeDefined();

    const status = await orch.run();
    expect(status.stages.every((s) => s.status === 'completed')).toBe(true);
    expect(reqMachine!.getState()).toBe('completed');
    expect(getStageMachine(orch, 'design')!.getState()).toBe('completed');
  });

  test('非法迁移 fail-fast（pending 直接 awaiting_approval）', () => {
    const orch = StageOrchestrator.create(
      'stage-sm-2',
      '开发一个结算模块',
      's-sm-2',
      deps()
    );
    const machine = getStageMachine(orch, 'requirement');
    expect(machine).toBeDefined();
    expect(() => machine!.transition('awaiting_approval', 'illegal')).toThrow(
      IllegalTransitionError
    );
  });

  test('目录登记 stage 且锚点真实', () => {
    const entry = STATE_MACHINES.find((m) => m.id === 'stage');
    expect(entry).toBeDefined();
    expect(entry!.sourceFile).toBe('app/src/tasks/stageStatus.ts');
    expect(entry!.states).toEqual(STATES);
    expect(entry!.terminalStates).toEqual(['completed']);
    expect(entry!.transitionRules).toEqual({
      module: 'app/src/tasks/stageStatus.ts',
      exportName: 'STAGE_STATUS_TRANSITIONS',
    });
  });
});

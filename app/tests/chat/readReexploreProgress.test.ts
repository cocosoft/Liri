/**
 * F8（2026-10-27）：重读收敛守卫改为**增量进展**判据。
 *
 * 来源：Liri 报告 P2-2 —— 守卫只按"累计 5 次重读"判定，长任务里"边做边查"
 *（持续产出文件、同时回看同一份源码）也会被判空转并注入收尾指令。
 *
 * 不变量：
 * 1. 期间**无**新产物 ⇒ 仍按 5 次阈值注入一次 steering（原有防空转能力保留）；
 * 2. 期间**有**新产物（`completedWork` 增长）⇒ 计数重置，不注入。
 */
import { describe, expect, it } from 'bun:test';

import { ToolResultPostProcess } from '../../src/chat/toolResultPostProcess.js';
import type { ToolResultPostProcessDeps } from '../../src/chat/toolResultPostProcess.js';

type Probe = {
  _detectReadReExplore: (tc: {
    name: string;
    input?: Record<string, unknown>;
  }) => void;
};

function makeProc(): {
  probe: Probe;
  steerings: string[];
  completedWork: string[];
  forceConverges: string[];
} {
  const steerings: string[] = [];
  const completedWork: string[] = [];
  const forceConverges: string[] = [];
  const deps = {
    getCtx: () => ({ session: { id: 's-f8' } }),
    getLoopState: () => ({
      toolTurnCount: 1,
      loopDetected: null,
      completedToolNames: [],
      totalCompletedToolCount: 0,
      completedToolCallIds: [],
      assistantMessage: null,
      llmCallCount: 0,
    }),
    getActiveToolRoundMessageId: () => 'm-1',
    pushSteering: (text: string) => steerings.push(text),
    getCompletedWork: () => completedWork,
    recordPendingTodo: () => {},
    requestForceConverge: (reason: string) => forceConverges.push(reason),
  } as unknown as ToolResultPostProcessDeps;

  const proc = new ToolResultPostProcess(deps) as unknown as Probe;
  return { probe: proc, steerings, completedWork, forceConverges };
}

const readCall = {
  name: 'file_read',
  input: { file_path: 'E:/repo/app/src/x.ts' },
};

describe('F8：重读守卫按增量进展判定', () => {
  it('无新产物时，累计 5 次仍注入一次收敛提示', () => {
    const { probe, steerings } = makeProc();
    for (let i = 0; i < 5; i++) probe._detectReadReExplore(readCall);
    expect(steerings).toHaveLength(1);
    expect(steerings[0]).toContain('累计 5 次');
  });

  it('每次都伴随新产物 ⇒ 不算空转，不注入', () => {
    const { probe, steerings, completedWork } = makeProc();
    for (let i = 0; i < 8; i++) {
      completedWork.push(`已保存 out-${i}.txt`);
      probe._detectReadReExplore(readCall);
    }
    expect(steerings).toHaveLength(0);
  });

  it('第 5 次前出现新产物 ⇒ 计数重置，不注入', () => {
    const { probe, steerings, completedWork } = makeProc();
    for (let i = 0; i < 4; i++) probe._detectReadReExplore(readCall);
    completedWork.push('已保存 deliverable.md');
    probe._detectReadReExplore(readCall);
    expect(steerings).toHaveLength(0);
  });

  // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：同一 PDF 的**分页**读取
  //（不同 offset/limit）曾被按"同一资源累计 5 次"误判为空转（seq 3099）。
  it('同一路径、不同 offset/limit 的分页读取 ⇒ 不算重读', () => {
    const { probe, steerings } = makeProc();
    for (const offset of [1, 41, 120, 300, 600, 1600]) {
      probe._detectReadReExplore({
        name: 'file_read',
        input: {
          file_path: 'C:/docs/book.pdf',
          offset,
          limit: 40,
        },
      });
    }
    expect(steerings).toHaveLength(0);
  });

  it('同一路径、参数完全相同累计 5 次 ⇒ 仍注入收敛提示', () => {
    const { probe, steerings } = makeProc();
    const same = {
      name: 'file_read',
      input: { file_path: 'C:/docs/book.pdf', offset: 120, limit: 40 },
    };
    for (let i = 0; i < 5; i++) probe._detectReadReExplore(same);
    expect(steerings).toHaveLength(1);
    expect(steerings[0]).toContain('累计 5 次');
  });
});

/**
 * 2026-12-07（会话 `session_mxd9pwvi7a66313739`）：重读守卫升级。
 *
 * 旧行为：`bash` 被整体排除、每轮只提示一次 ⇒ 222 次只读 shell + 12 次同文件重读
 * 只产生 1 条提示，模型继续空转。新口径：只读 shell 计入、按资源递增提示、
 * 第 2 次提示即请求宿主强制收敛。
 */
describe('2026-12-07：重读守卫升级（只读 bash / 递增提示 / 强制收敛）', () => {
  it('只读 bash 计入重读；写类 bash 不计入', () => {
    const readOnly = makeProc();
    for (let i = 0; i < 5; i++) {
      readOnly.probe._detectReadReExplore({
        name: 'bash',
        input: { command: 'ls -la' },
      });
    }
    expect(readOnly.steerings).toHaveLength(1);

    const writeOnly = makeProc();
    for (let i = 0; i < 6; i++) {
      writeOnly.probe._detectReadReExplore({
        name: 'bash',
        input: { command: 'mkdir out' },
      });
    }
    expect(writeOnly.steerings).toHaveLength(0);
  });

  it('同一资源累计 10 次 ⇒ 第 2 次提示并请求强制收敛', () => {
    const { probe, steerings, forceConverges } = makeProc();
    for (let i = 0; i < 10; i++) probe._detectReadReExplore(readCall);
    expect(steerings).toHaveLength(2);
    expect(forceConverges).toEqual(['read_reexplore']);
  });

  it('两个不同资源各 5 次 ⇒ 第 2 个资源触发时收敛', () => {
    const { probe, steerings, forceConverges } = makeProc();
    for (let i = 0; i < 5; i++) {
      probe._detectReadReExplore({
        name: 'file_read',
        input: { file_path: 'E:/repo/A.ts' },
      });
    }
    expect(forceConverges).toHaveLength(0);
    for (let i = 0; i < 5; i++) {
      probe._detectReadReExplore({
        name: 'file_read',
        input: { file_path: 'E:/repo/B.ts' },
      });
    }
    expect(steerings).toHaveLength(2);
    expect(forceConverges).toEqual(['read_reexplore']);
  });
});

import { describe, expect, it } from 'bun:test';
import { ToolResultPostProcess } from '../../src/chat/toolResultPostProcess.js';
import type { ToolResultPostProcessDeps } from '../../src/chat/toolResultPostProcess.js';

type WardenProbe = {
  _detectMultiFileTurnWarden: (
    tc: { name: string; input?: Record<string, unknown> },
    result: { error?: string }
  ) => void;
  resetRunState: () => void;
};

function makeProc() {
  const steerings: string[] = [];
  const loopState = {
    toolTurnCount: 1,
    loopDetected: null as string | null,
    completedToolNames: [],
    totalCompletedToolCount: 0,
    completedToolCallIds: [],
    assistantMessage: null,
    llmCallCount: 0,
  };
  const deps = {
    getCtx: () => ({ session: { id: 's-warden' } }),
    getLoopState: () => loopState,
    getActiveToolRoundMessageId: () => 'm-1',
    pushSteering: (text: string) => steerings.push(text),
    getCompletedWork: () => [],
    recordPendingTodo: () => {},
    requestForceConverge: () => {},
  } as unknown as ToolResultPostProcessDeps;
  const proc = new ToolResultPostProcess(deps) as unknown as WardenProbe;
  return { proc, steerings, loopState };
}

const write = (file_path: string) => ({
  name: 'file_write',
  input: { file_path, content: 'x' },
});

describe('#2911 单轮多文件改动 warden', () => {
  it('同一轮修改 3 个不同文件触发一次，1-2 个或重复修改同一文件不触发', () => {
    const { proc, steerings } = makeProc();
    proc._detectMultiFileTurnWarden(write('a.ts'), {});
    proc._detectMultiFileTurnWarden(write('a.ts'), {});
    proc._detectMultiFileTurnWarden(write('b.ts'), {});
    expect(steerings).toHaveLength(0);
    proc._detectMultiFileTurnWarden(write('c.ts'), {});
    expect(steerings).toHaveLength(1);
    expect(steerings[0]).toContain('原子 patch 分解');
    // 同轮继续改文件不重复刷屏
    proc._detectMultiFileTurnWarden(write('d.ts'), {});
    expect(steerings).toHaveLength(1);
  });

  it('失败写入不计入，跨轮自动复位，resetRunState 清空', () => {
    const { proc, steerings, loopState } = makeProc();
    proc._detectMultiFileTurnWarden(write('a.ts'), {});
    proc._detectMultiFileTurnWarden(write('b.ts'), {});
    proc._detectMultiFileTurnWarden(write('c.ts'), { error: 'denied' });
    expect(steerings).toHaveLength(0);
    loopState.toolTurnCount = 2;
    proc._detectMultiFileTurnWarden(write('a.ts'), {});
    proc._detectMultiFileTurnWarden(write('b.ts'), {});
    proc._detectMultiFileTurnWarden(write('c.ts'), {});
    expect(steerings).toHaveLength(1);
    loopState.toolTurnCount = 3;
    proc._detectMultiFileTurnWarden(write('a.ts'), {});
    proc._detectMultiFileTurnWarden(write('b.ts'), {});
    proc._detectMultiFileTurnWarden(write('c.ts'), {});
    expect(steerings).toHaveLength(2);
    proc.resetRunState();
    loopState.toolTurnCount = 3;
    proc._detectMultiFileTurnWarden(write('a.ts'), {});
    proc._detectMultiFileTurnWarden(write('b.ts'), {});
    proc._detectMultiFileTurnWarden(write('c.ts'), {});
    expect(steerings).toHaveLength(3);
  });

  it('已有 loopDetected 时不与循环提示重复', () => {
    const { proc, steerings, loopState } = makeProc();
    loopState.loopDetected = 'loop';
    proc._detectMultiFileTurnWarden(write('a.ts'), {});
    proc._detectMultiFileTurnWarden(write('b.ts'), {});
    proc._detectMultiFileTurnWarden(write('c.ts'), {});
    expect(steerings).toHaveLength(0);
  });
});

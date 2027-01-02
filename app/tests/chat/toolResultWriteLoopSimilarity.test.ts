/**
 * 文件产出循环检测：仅有相同文件头（如脚本公共 import/读取日志样板）但正文不同，
 * 不得误判为跨文件重复产出；内容真正相同/高度相似的多个文件仍要触发。
 */
import { describe, expect, it } from 'bun:test';
import { ToolResultPostProcess } from '../../src/chat/toolResultPostProcess.js';
import type { ToolResultPostProcessDeps } from '../../src/chat/toolResultPostProcess.js';

type LoopProbe = {
  _detectFileWriteLoop: (tc: {
    name: string;
    input?: Record<string, unknown>;
  }) => void;
  resetRunState: () => void;
};

function makeProc() {
  const steerings: string[] = [];
  const loopState = {
    toolTurnCount: 3,
    loopDetected: null as string | null,
    completedToolNames: [],
    totalCompletedToolCount: 0,
    completedToolCallIds: [],
    assistantMessage: null,
    llmCallCount: 0,
  };
  const deps = {
    getCtx: () => ({ session: { id: 's-loop' } }),
    getLoopState: () => loopState,
    getActiveToolRoundMessageId: () => 'm-1',
    pushSteering: (text: string) => steerings.push(text),
    getCompletedWork: () => [],
    recordPendingTodo: () => {},
    requestForceConverge: () => {},
  } as unknown as ToolResultPostProcessDeps;
  const proc = new ToolResultPostProcess(deps) as unknown as LoopProbe;
  return { proc, steerings };
}

const SHARED_HEAD = [
  "const fs = require('fs');",
  "const file = 'C:\\\\Users\\\\csdnc\\\\.pyapp\\\\data\\\\logs\\\\app.log';",
  "const lines = fs.readFileSync(file, 'utf8').split(/\\r?\\n/).filter(Boolean).map(l => {",
  '  try { return JSON.parse(l); } catch { return { raw: l }; }',
  '});',
  "const CUT = '2027-01-02T03:35:01.000Z';",
  '',
].join('\n');

const write = (file_path: string, content: string) => ({
  name: 'file_write',
  input: { file_path, content },
});

describe('file_write_loop_detected 跨文件误报修复', () => {
  it('相同头部但正文不同的 3 个脚本 ⇒ 不触发', () => {
    const { proc, steerings } = makeProc();
    const bodyFor = (name: string, n: number) =>
      Array.from(
        { length: 10 },
        (_, i) => `const ${name}Line${i} = '${name}-value-${n}-${i}';`
      ).join('\n');
    proc._detectFileWriteLoop(
      write('scan1.js', `${SHARED_HEAD}${bodyFor('alpha', 1)}`)
    );
    proc._detectFileWriteLoop(
      write('scan2.js', `${SHARED_HEAD}${bodyFor('bravo', 2)}`)
    );
    proc._detectFileWriteLoop(
      write('scan3.js', `${SHARED_HEAD}${bodyFor('charlie', 3)}`)
    );
    expect(steerings).toHaveLength(0);
  });

  it('内容相同/高度相似的 3 个文件 ⇒ 仍触发一次', () => {
    const { proc, steerings } = makeProc();
    const template = `${SHARED_HEAD}const reportBody = 'same generated template';\nconsole.log(reportBody);`;
    proc._detectFileWriteLoop(write('report-a.html', template));
    proc._detectFileWriteLoop(write('report-b.html', template));
    proc._detectFileWriteLoop(write('report-c.html', template));
    expect(steerings).toHaveLength(1);
    expect(steerings[0]).toContain('内容结构相同');
  });
});

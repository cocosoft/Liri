/**
 * P2-2（批次7，2026-12-04）：子代理轮次上限的单一事实源守卫。
 *
 * 修复前：`AgentTool` / `ForkSubagent` / `swarmPath` 在调用侧硬编码 `maxTurns: 50|20`，
 * 覆盖了 `loopTurnLimits` 的 `DEFAULT_SUBAGENT_MAX_TURNS`（200）⇒ 配置与运行值漂移。
 *
 * 采集方式：源码守卫（与 `subagentBudget.test.ts` 的接线守卫同款）——断言调用侧不再出现
 * 字面量；单代理 / Fork 不暴露 `maxTurns` 覆盖（统一走引擎默认常量），批次 worker 走具名常量。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..', '..', '..');
const AGENT_TOOL_DIR = join(
  ROOT,
  'packages/tool-agent/src/tool-agent/AgentTool'
);

function readAgentTool(file: string): string {
  return readFileSync(join(AGENT_TOOL_DIR, file), 'utf-8');
}

describe('P2-2 子代理轮次上限单一事实源', () => {
  test('调用侧不再硬编码 maxTurns: 50/20', () => {
    for (const file of ['AgentTool.ts', 'ForkSubagent.ts', 'swarmPath.ts']) {
      expect(readAgentTool(file)).not.toMatch(/maxTurns:\s*(50|20)\b/);
    }
  });

  test('批次 worker 使用包内具名常量，单代理 / Fork 走引擎默认常量', () => {
    expect(readAgentTool('swarmPath.ts')).toMatch(/SWARM_WORKER_MAX_TURNS/);
    // 跨层约束：package 不得新增对 app/src 的反向依赖
    expect(readAgentTool('swarmPath.ts')).not.toMatch(
      /@modules\/chat\/loopTurnLimits/
    );
    expect(readAgentTool('ForkSubagent.ts')).not.toMatch(
      /@modules\/chat\/loopTurnLimits/
    );
    // Fork 不暴露也不透传 maxTurns 覆盖（否则会绕开单一事实源）
    expect(readAgentTool('ForkSubagent.ts')).not.toMatch(/maxTurns\s*\?:/);
    expect(readAgentTool('ForkSubagent.ts')).not.toMatch(/maxTurns\s*:/);

    const engine = readFileSync(
      join(AGENT_TOOL_DIR, 'SubAgentEngine.ts'),
      'utf-8'
    );
    expect(engine).toMatch(
      /defaultMaxTurns:\s*config\?\.defaultMaxTurns\s*\?\?\s*DEFAULT_SUBAGENT_MAX_TURNS/
    );
  });
});

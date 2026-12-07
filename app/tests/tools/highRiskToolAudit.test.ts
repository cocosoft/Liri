/**
 * 高风险工具**核对结论锁**（2026-12-02，治理复核续）
 *
 * 背景：高风险集合此前只散落在治理矩阵里，没有一条“人工核对结论”的回归锁 ——
 * 任何工具的风险档被静默下调（例如把 `send_message` 改成 read），矩阵仍会 pass，
 * 但审批链已经被放宽。本文件把**逐工具核对后的结论**钉死：
 *
 * - `agent` / `bash` / `powershell`：可派生子代理 / 执行命令；
 * - `broadcast` / `send_message` / `channel` / `team_create` / `team_delete`：对外写入；
 * - `browser` / `computer_use`：按操作分档（读动作 read、写动作 external），整工具取最坏档；
 * - `browser_vision`：动作只读，但会把页面内容发送给视觉模型（数据外发）⇒ 保守 high；
 * - `code_run` / `mcp_tool` / `mcp_auth`：本构建未接线（conditional / feature-gated），
 *   但声明必须保持 high —— 一旦接线就必须继续走审批。
 */
import { describe, expect, it } from 'bun:test';
import { resolveToolVisibilityReport } from '../../src/tools/toolVisibilityReport';

/** 人工核对后的高风险声明集合（按名字升序；新增/下调都必须先改这里并复核对） */
const EXPECTED_HIGH = [
  'agent',
  'bash',
  'broadcast',
  'browser',
  'browser_vision',
  'channel',
  'code_run',
  'computer_use',
  'mcp_auth',
  'mcp_tool',
  'powershell',
  'send_message',
  'skill_run',
  'team_create',
  'team_delete',
].sort();

describe('高风险工具核对结论', () => {
  it('报表 risk=high 的集合与人工核对结论一致（含未接线工具）', () => {
    const actual = resolveToolVisibilityReport({ taskType: 'chat' })
      .filter((r) => r.risk === 'high')
      .map((r) => r.name)
      .sort();

    expect(actual).toEqual(EXPECTED_HIGH);
  });

  it('只读工具不得出现在高风险集合（ask_user_question 回归）', () => {
    const high = new Set(
      resolveToolVisibilityReport({ taskType: 'chat' })
        .filter((r) => r.risk === 'high')
        .map((r) => r.name)
    );

    // 纯交互 / 只读类：逐条确认没有被误标（新增只读工具时在此补一行）
    for (const name of [
      'ask_user_question',
      'file_read',
      'grep',
      'glob',
      'web_fetch',
      'web_search',
      'task_output',
    ]) {
      expect({ name, high: high.has(name) }).toEqual({ name, high: false });
    }
  });
});

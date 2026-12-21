/**
 * 高风险工具**核对结论锁**（2026-12-02，治理复核续）
 *
 * 背景：高风险集合此前只散落在治理矩阵里，没有一条“人工核对结论”的回归锁 ——
 * 任何工具的风险档被静默下调（例如把 `send_message` 改成 read），矩阵仍会 pass，
 * 但审批链已经被放宽。本文件把**逐工具核对后的结论**钉死：
 *
 * - `bash` / `powershell`：可执行命令；
 * - `broadcast` / `send_message` / `channel` / `team_create` / `team_delete`：对外写入；
 * - `agent`：2026-12-21 起 `riskClass` 由 external 下调为 write（commit 129f1a4f1：
 *   子代理内部每个工具仍走同一权限链逐项审批，外层再判 external 只会多一张冗余审批卡）；
 *   `TOOL_EFFECTS.agent` 仍为 external 供不可信渠道 / 盲重试的保守口径使用 ⇒ 本集合不再含 `agent`；
 * - `browser` / `computer_use`：按操作分档（读动作 read、写动作 external），整工具取最坏档；
 * - `browser_vision`：动作只读，但会把页面内容发送给视觉模型（数据外发）⇒ 保守 high；
 * - `code_run` / `mcp_tool` / `mcp_auth`：本构建未接线（conditional / feature-gated），
 *   但声明必须保持 high —— 一旦接线就必须继续走审批；
 * - `office:workflow`：跨模块编排（可触发 `mail:send` / `calendar:*` 等外部写入）⇒ external/high；
 *   2026-12-16 起 doc 接入启动期统一生命周期后它属**运行期注册**工具：是否出现在本进程的
 *   报表中取决于 doc 是否已就绪（异步），故单列断言：存在时必须仍为 high，不绑定全集。
 */
import { describe, expect, it } from 'bun:test';
import { resolveToolVisibilityReport } from '../../src/tools/toolVisibilityReport';

/** 人工核对后的高风险声明集合（按名字升序；新增/下调都必须先改这里并复核对） */
const EXPECTED_HIGH = [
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
    const report = resolveToolVisibilityReport({ taskType: 'chat' });
    const actual = report
      .filter((r) => r.risk === 'high')
      .map((r) => r.name)
      .sort();

    // 运行期注册的 office:workflow：存在时必须仍为 high（不得静默降档），不存在不视为缺失
    const officeWorkflow = report.find((r) => r.name === 'office:workflow');
    if (officeWorkflow) {
      expect(officeWorkflow.risk).toBe('high');
    }

    expect(actual.filter((name) => name !== 'office:workflow')).toEqual(
      EXPECTED_HIGH
    );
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

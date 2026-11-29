/**
 * 「工具不存在」的**严重度分档**（2026-11-29，台账观察项）
 *
 * 背景：真机出现 `Tool code_run not found` 被记为 `severity: high` + `[ALERT] [P2]` ⇒ 模型幻觉
 * 会污染告警面板。口径：**注册表非空**（其余工具正常）⇒ 调用方错误（MEDIUM，仍进日志）；
 * **注册表为空**（工具面整体没起来）⇒ 系统故障，保持 HIGH。
 *
 * 注意：懒加载失败的加载器会在真正执行时抛自己的 `1004`，不落到本分支 ⇒ 本判据不会把
 * "加载失败"误判成"名字写错"。
 */
import { describe, expect, it } from 'bun:test';

import { ErrorSeverity } from '@openliri/infra/error';

import { ToolManager } from '../../src/tools/ToolManager';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types/Tool';

const DUMMY = {
  name: 'dummy_probe_tool',
  description: '严重度分档探针',
  params: [],
  execute: async () => ({ success: true, data: { ok: true } }),
  getInfo: () => ({
    name: 'dummy_probe_tool',
    description: '探针',
    params: [],
  }),
} as unknown as Tool;

function newManager(withTool: boolean): ToolManager {
  const manager = new ToolManager({
    loadBuiltinTools: false,
    registry: new ToolRegistry(),
  });
  if (withTool) manager.registerTool(DUMMY);
  return manager;
}

describe('executeTool：未知工具名的严重度', () => {
  it('注册表非空 ⇒ MEDIUM（调用方错误，不刷告警面板）', async () => {
    await expect(
      newManager(true).executeTool('no_such_tool', {}, {})
    ).rejects.toMatchObject({
      severity: ErrorSeverity.MEDIUM,
      code: '1005',
    });
  });

  it('空注册表 ⇒ HIGH，且文案点明「工具注册表为空」', async () => {
    let error: (Error & { severity?: string }) | null = null;
    try {
      await newManager(false).executeTool('no_such_tool', {}, {});
    } catch (e) {
      error = e as Error & { severity?: string };
    }
    expect(error?.severity).toBe(ErrorSeverity.HIGH);
    expect(String(error?.message)).toContain('工具注册表为空');
  });
});

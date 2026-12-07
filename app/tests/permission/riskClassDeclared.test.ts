// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PR-0（2026-10-23）：风险分级改为**工具声明式**的回归锁。
 *
 * 背景（真机日志）：`inferRiskClass('pdf')` 不匹配任何名字关键词 ⇒ 兜底 `SHELL`
 * ⇒ 只读的 `pdf extract/info` 每次调用都要人工审批（同一会话实测 6 次）。
 * 现口径：`riskClassFor` > `riskClass` > `TOOL_EFFECTS`/`sandboxLevel` > `undeclared`。
 * **`isReadOnly` 自报不参与判定**（§13.4 ①，2026-11-27）：动态工具（MCP / 插件）没有
 * `TOOL_EFFECTS` 条目，自报"只读"不得成为自动放行依据 —— 免问必须在包装器的
 * `getRiskClass()` 里显式声明（见 `mcpToolWrapperRisk.test.ts`）。
 */

import { describe, it, expect } from 'bun:test';
import {
  RiskClass,
  resolveRiskClass,
} from '@openliri/infra/permission/types/RiskClass';
import { deriveToolRiskClass } from '../../src/tools/toolRiskClass.js';
import { PDFTool } from '@openliri/tool-office';
import { FileReadTool } from '../../src/tools/FileReadTool/FileReadTool.js';
import { FileWriteTool } from '../../src/tools/FileWriteTool/FileWriteTool.js';
import { BashTool } from '../../src/tools/bash/BashTool.js';
import { WebFetchTool } from '@openliri/tool-web';
import { PermissionChecker } from '@openliri/infra/permission/PermissionChecker';
import { RuleManager } from '@openliri/infra/permission/RuleManager';
import { PermissionDecisionType } from '@openliri/infra/permission/types/PermissionDecision';

describe('PR-0：工具声明式风险（混合工具）', () => {
  it('pdf：extract / info 判 read，generate 判 write', () => {
    const pdf = new PDFTool();
    expect(deriveToolRiskClass(pdf, { action: 'extract' })).toBe('read');
    expect(deriveToolRiskClass(pdf, { action: 'info' })).toBe('read');
    expect(deriveToolRiskClass(pdf, { action: 'generate' })).toBe('write');
    // 缺省 action 不应被当成生成（保守按只读分支之外的默认声明处理）
    expect(resolveRiskClass(pdf, { action: 'extract' })).toBe(RiskClass.READ);
    expect(resolveRiskClass(pdf, { action: 'generate' })).toBe(
      RiskClass.WRITE_LOCAL
    );
  });

  it('结构化派生：只读工具 read / 写工具 write / 命令 shell', () => {
    expect(deriveToolRiskClass(new FileReadTool(), {})).toBe('read');
    expect(deriveToolRiskClass(new FileWriteTool(), {})).toBe('write');
    expect(deriveToolRiskClass(new BashTool(), { command: 'dir' })).toBe(
      'shell'
    );
  });

  it('web_fetch：GET 只读 / saveToFile 写 / 非 GET 外发', () => {
    const webFetch = new WebFetchTool();
    expect(
      deriveToolRiskClass(webFetch, {
        url: 'https://example.com',
        method: 'GET',
      })
    ).toBe('read');
    expect(
      deriveToolRiskClass(webFetch, {
        url: 'https://example.com',
        saveToFile: true,
      })
    ).toBe('write');
    expect(
      deriveToolRiskClass(webFetch, {
        url: 'https://example.com',
        method: 'POST',
      })
    ).toBe('external');
  });

  it('未声明的工具 ⇒ undeclared（不按名字猜、也不放行）', () => {
    expect(deriveToolRiskClass({ name: 'totally_unknown_tool' }, {})).toBe(
      'undeclared'
    );
    expect(resolveRiskClass({ name: 'totally_unknown_tool' }, {})).toBe(
      RiskClass.UNDECLARED
    );
  });

  it('§13.4 ①：自报 isReadOnly 不再构成风险声明（动态工具不得借此免审批）', () => {
    const selfReported = { name: 'plugin_tool', isReadOnly: () => true };
    expect(deriveToolRiskClass(selfReported, {})).toBe('undeclared');
    expect(resolveRiskClass(selfReported, {})).toBe(RiskClass.UNDECLARED);
  });

  it('只传工具名（过渡调用方）⇒ 沿用旧启发式，行为零变更', () => {
    expect(resolveRiskClass('pdf', {})).toBe(RiskClass.SHELL);
    expect(resolveRiskClass('file_read', {})).toBe(RiskClass.READ);
  });
});

describe('PR-0：权限裁决接入声明式风险', () => {
  /** 最小工具桩：只带风险声明（避免触发 `checkPermissions` 的既有类型混用路径） */
  const pdfLike = {
    name: 'pdf',
    riskClassFor: (input: Record<string, unknown>): 'read' | 'write' =>
      input?.action === 'generate' ? 'write' : 'read',
    isReadOnly: (input?: Record<string, unknown>): boolean =>
      input?.action !== 'generate',
  };

  it('pdf extract ⇒ allow；pdf generate ⇒ ask', async () => {
    const checker = new PermissionChecker(new RuleManager());

    const readDecision = await checker.checkPermission(
      pdfLike as never,
      { action: 'extract' },
      { toolName: 'pdf', input: { action: 'extract' } } as never
    );
    expect(readDecision.type).toBe(PermissionDecisionType.ALLOW);

    const writeDecision = await checker.checkPermission(
      pdfLike as never,
      { action: 'generate' },
      { toolName: 'pdf', input: { action: 'generate' } } as never
    );
    expect(writeDecision.type).toBe(PermissionDecisionType.ASK);
  });

  it('未声明风险的未知工具 ⇒ ask（不静默放行）', async () => {
    const checker = new PermissionChecker(new RuleManager());
    const decision = await checker.checkPermission(
      { name: 'totally_unknown_tool' } as never,
      {},
      { toolName: 'totally_unknown_tool', input: {} } as never
    );
    expect(decision.type).toBe(PermissionDecisionType.ASK);
    expect(decision.reason).toContain('undeclared');
  });
});

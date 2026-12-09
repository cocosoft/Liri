// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * powershell 安全门登记表对账（2026-11-28，11-26 盘点 §7.6）。
 *
 * bash 有 `commandGateRegistry` + 对账测试；powershell 此前只有单点判定 ⇒
 * 新增一道判定不会被任何机制要求登记。本用例钉住：
 * ① 门顺序唯一递增；② 拦截码双向对账（登记 ⇔ 常量表）；
 * ③ `PowerShellTool.ts` **不得**再出现裸 `code: '…'` 字面量（必须走 `PS_GATE_CODES`）；
 * ④ 豁免口径（只有分析器 ask 可被审批放行）。
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  PS_GATES,
  PS_GATE_CODES,
  PS_GATE_ORDER,
  listPowerShellGateCodes,
} from '@openliri/tool-runtime/PowerShellTool/powerShellGateRegistry';

const TOOL_SRC = readFileSync(
  new URL(
    '../../../packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts',
    import.meta.url
  ),
  'utf8'
);

describe('powershell 安全门登记表（§7.6）', () => {
  it('门顺序唯一递增，且 PS_GATE_ORDER 与 order 一致', () => {
    const orders = PS_GATE_ORDER.map((id) => PS_GATES[id].order);
    expect(new Set(orders).size).toBe(orders.length);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    expect(orders[0]).toBe(1);
  });

  it('拦截码双向对账：登记表 ⇔ PS_GATE_CODES（无未登记 / 无僵尸）', () => {
    const registered = new Set(listPowerShellGateCodes());
    expect(registered).toEqual(new Set(Object.values(PS_GATE_CODES)));
    // 放行例外（安全删除）不产码；其余每道门至少一个码
    for (const id of PS_GATE_ORDER) {
      if (id === 'sandbox_safe_delete') {
        expect(PS_GATES[id].codes).toEqual([]);
      } else {
        expect(PS_GATES[id].codes.length).toBeGreaterThan(0);
      }
    }
  });

  it('PowerShellTool.ts 不再有裸 code 字面量（必须走登记表常量）', () => {
    const naked = [...TOOL_SRC.matchAll(/\bcode:\s*'([A-Z_]+)'/g)].map(
      (m) => m[1]
    );
    expect(naked).toEqual([]);
    // 每个登记常量都必须真有使用点（防"登记了但没人用"）
    for (const key of Object.keys(PS_GATE_CODES)) {
      expect(TOOL_SRC).toContain(`PS_GATE_CODES.${key}`);
    }
  });

  it('豁免口径：只有分析器 ask 可被审批放行', () => {
    expect(PS_GATES.security_analyzer.askExemptable).toBe(true);
    expect(PS_GATES.command_whitelist.askExemptable).toBe(false);
    expect(PS_GATES.sandbox_checker.askExemptable).toBe(false);
    expect(PS_GATES.sandbox_safe_delete.askExemptable).toBe(false);
  });
});

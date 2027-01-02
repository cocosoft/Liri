/**
 * 状态机定义目录（状态机规范管理方案 阶段 1 / 1.3，2026-10-12）。
 *
 * 四重断言：
 * ① **目录 ↔ 运行时锚点一致**（`verification: 'runtime-import'` 的条目逐一动态载入比对 —— **防目录漂移**）；
 * ② `verification` 与 `verifyRef` **自洽**（标了 `runtime-import` 必须有锚点 —— 不谎称有机器校验）；
 * ③ id 唯一（`STATE_MACHINES` ∪ `BOUNDARY_STATE_MACHINES`）、`sourceFile` 真实存在（不登记幽灵文件）；
 * ④ 同名不同物**显式登记**且带理由（不假装"全仓只有一个 TaskStatus"）。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  STATE_MACHINES,
  BOUNDARY_STATE_MACHINES,
  findStateMachine,
  listStateMachineIds,
  type StateMachineVerifyRef,
} from '@openliri/infra/state/engine/stateMachineCatalog';
import { collectSourceReadViolations } from '../../../scripts/lib/state-source-read';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

/** 动态载入源码中的运行时锚点（数组原样 / enum 取 values / 转移表取 keys） */
async function loadAnchor(ref: StateMachineVerifyRef): Promise<string[]> {
  const mod = (await import(
    pathToFileURL(join(REPO_ROOT, ref.module)).href
  )) as Record<string, unknown>;
  const value = mod[ref.exportName];
  if (value === undefined) {
    throw new Error(`锚点导出不存在: ${ref.module}#${ref.exportName}`);
  }
  if (ref.anchor === 'array') return [...(value as readonly string[])];
  // 阶段 3（2026-10-12）：3 态会话状态机为**类型联合**（无 enum）⇒ 锚点取转移规则表的键
  if (ref.anchor === 'objectKeys') {
    return Object.keys(value as Record<string, unknown>);
  }
  return Object.values(value as Record<string, string>);
}

describe('状态机定义目录（阶段 1 / 1.3）', () => {
  it('目录 ↔ 运行时锚点逐一比对（防目录漂移）', async () => {
    const checked = STATE_MACHINES.filter((m) => m.verifyRef);
    // 至少覆盖 Execution / ToolCall / AppState / SessionState / Task（5 项）
    expect(checked.length).toBeGreaterThanOrEqual(5);

    for (const m of checked) {
      const actual = await loadAnchor(m.verifyRef as StateMachineVerifyRef);
      expect({ id: m.id, states: [...m.states] }).toEqual({
        id: m.id,
        states: actual,
      });
    }
  });

  it('verification 与 verifyRef 自洽（不谎称有机器校验）', () => {
    for (const m of STATE_MACHINES) {
      if (m.verification === 'runtime-import') {
        expect(m.verifyRef).toBeDefined();
      } else {
        expect(m.verifyRef).toBeUndefined();
      }
    }
  });

  it('id 唯一（已登记 ∪ 同名不同物，无重复）', () => {
    const ids = [
      ...listStateMachineIds(),
      ...BOUNDARY_STATE_MACHINES.map((b) => b.id),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('sourceFile 真实存在（不登记幽灵文件，CS06）', () => {
    for (const m of [...STATE_MACHINES, ...BOUNDARY_STATE_MACHINES]) {
      expect(existsSync(join(REPO_ROOT, m.sourceFile))).toBe(true);
    }
  });

  it('同名不同物显式登记且带理由（不假装全仓唯一）', () => {
    expect(BOUNDARY_STATE_MACHINES.length).toBeGreaterThanOrEqual(4);
    for (const b of BOUNDARY_STATE_MACHINES) {
      expect(b.reason.length).toBeGreaterThan(0);
    }
    // 关键边界：TaskStatus 的两套必须都被识别
    expect(BOUNDARY_STATE_MACHINES.some((b) => b.id === 'uiTaskStatus')).toBe(
      true
    );
    expect(findStateMachine('task')?.sourceFile).toBe(
      'packages/kernel/src/core/taskStatus.ts'
    );
  });

  it('未登记 id ⇒ undefined（不臆造条目）', () => {
    expect(findStateMachine('not-exist')).toBeUndefined();
  });

  // 2026-11-24（治理方案 P0-1 / R09-007）：治理字段必填，缺失即红
  it('R09-007：owner / persistence / terminalStates 必填且合法', () => {
    for (const m of STATE_MACHINES) {
      expect(m.owner.trim().length, `${m.id} 缺 owner`).toBeGreaterThan(0);
      expect(
        ['none', 'memory', 'json-file', 'sqlite'],
        `${m.id} persistence 非法`
      ).toContain(m.persistence);
      expect(Array.isArray(m.terminalStates), `${m.id} 缺 terminalStates`).toBe(
        true
      );
      // 终态必须来自状态全集（不臆造状态）
      for (const t of m.terminalStates) {
        expect([...m.states], `${m.id} 终态 ${t} 不在 states 内`).toContain(t);
      }
    }
  });

  it('R09-007：持久化机器必须声明重启对账策略（memory 除外）', () => {
    for (const m of STATE_MACHINES) {
      if (m.persistence === 'memory' || m.persistence === 'none') continue;
      expect(
        m.reconcile,
        `${m.id} 为持久化机器但未声明 reconcile`
      ).toBeDefined();
      expect(
        m.reconcile?.evidence.trim().length ?? 0,
        `${m.id} 的 reconcile 缺证据锚点`
      ).toBeGreaterThan(0);
    }
  });

  it('R09-007：transitionRules 锚点指向可载入的真实导出', async () => {
    for (const m of STATE_MACHINES) {
      const ref = m.transitionRules;
      if (!ref) continue;
      const mod = (await import(
        pathToFileURL(join(REPO_ROOT, ref.module)).href
      )) as Record<string, unknown>;
      expect(
        typeof mod[ref.exportName] === 'object' && mod[ref.exportName] !== null,
        `${m.id} 的规则表锚点不存在：${ref.module}#${ref.exportName}`
      ).toBe(true);
    }
  });

  it('SM-04（#2954）：source-read 状态值在 sourceFile 中以字面量逐项核对', () => {
    const sourceRead = STATE_MACHINES.filter(
      (m) => m.verification === 'source-read'
    );
    expect(sourceRead.length).toBeGreaterThan(0);
    const violations = collectSourceReadViolations(sourceRead, (rel) => {
      const abs = join(REPO_ROOT, rel);
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null;
    });
    expect(violations).toEqual([]);
  });

  it('SM-04 负向自证：source-read 状态值被改动/源文件缺失即报漂移', () => {
    const sourceRead = STATE_MACHINES.filter(
      (m) => m.verification === 'source-read'
    );
    const base = sourceRead[0]!;
    const read = (rel: string): string | null => {
      const abs = join(REPO_ROOT, rel);
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null;
    };
    const mutated = [
      {
        id: base.id,
        sourceFile: base.sourceFile,
        states: [...base.states, 'NOT_A_REAL_STATE_#2954'],
        verification: 'source-read' as const,
      },
    ];
    expect(collectSourceReadViolations(mutated, read)).toContain(
      `${base.id}: 状态 NOT_A_REAL_STATE_#2954 未在 ${base.sourceFile} 中以字面量出现`
    );
    const missingFile = [
      {
        id: 'missing-file',
        sourceFile: 'packages/does-not-exist/#2954.ts',
        states: ['idle'],
        verification: 'source-read' as const,
      },
    ];
    expect(collectSourceReadViolations(missingFile, read)).toContain(
      'missing-file: 源文件不存在 packages/does-not-exist/#2954.ts'
    );
  });
});

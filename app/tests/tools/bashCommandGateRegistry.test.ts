// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P2 待办 1/2 前半程：bash 安全门**登记表与源码对账**（2026-11-05）。
 *
 * 表本身不改控制流（`BashTool` 仍逐个调用判据函数）；本文件保证"登记的事实"与代码一致：
 *   ① 顺序：表里的 `order` 必须与 `BashTool.execute` 的实际调用顺序一致；
 *   ② reason 码：源码里出现的每个 `reason: '<code>'` 都必须在表里登记（新门/新码不许漏登）；
 *   ③ 豁免：标 `askExemptable: true` 的门，源码调用点必须真传了审批上下文；
 *   ④ 分类：全部门的拦截都归 `safety_blocked`（LRO-09 环境阻塞预算）。
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  COMMAND_GATES,
  COMMAND_GATE_ORDER,
  listCommandGateReasons,
} from '@openliri/tool-runtime/bash/commandGateRegistry';
import type { CommandGateId } from '@openliri/tool-runtime/bash/commandGateRegistry';

const read = (rel: string): string =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');

const BASH_TOOL = read(
  '../../../packages/tool-runtime/src/tool-runtime/bash/BashTool.ts'
);
const GATE_SRC = read(
  '../../../packages/tool-runtime/src/tool-runtime/bash/bashSecurityGate.ts'
);
const PSW_SRC = read(
  '../../../packages/tool-runtime/src/tool-runtime/bash/powerShellWrapper.ts'
);

/** BashTool 里各门调用点的锚点（顺序即执行顺序）
 *
 * N-19（2026-11-07）：`whitelist_sandbox` 多了一个审批上下文参数（沙箱"解释器内联执行"
 * 从硬拒改为升级人工确认），故锚点去掉结尾右括号（仍锁"命令 + 归一化结构"两个实参）。
 */
const CALL_ANCHORS: Record<CommandGateId, string> = {
  path_safety: 'checkPathSafety(std)',
  dangerous_command: 'checkBashDangerousCommand(command)',
  powershell_wrapper: 'checkPowerShellWrapper(',
  ast_analyzer: 'checkAstAndAnalyzer({',
  whitelist_sandbox: 'checkWhitelistAndSandbox(command, std',
  interpreter_guard: 'checkInterpreterGuard({',
};

describe('安全门登记表：顺序与源码一致', () => {
  it('表内 order 与 BashTool 的实际调用顺序逐一对齐', () => {
    const positions = COMMAND_GATE_ORDER.map((id) => ({
      id,
      at: BASH_TOOL.indexOf(CALL_ANCHORS[id]),
    }));

    for (const { id, at } of positions) {
      expect(`${id}@${at}`).not.toBe(`${id}@-1`);
    }
    const sorted = [...positions].sort((a, b) => a.at - b.at).map((p) => p.id);
    expect(sorted).toEqual([...COMMAND_GATE_ORDER]);
  });

  it('order 从 1 起连续，无重复', () => {
    const orders = COMMAND_GATE_ORDER.map((id) => COMMAND_GATES[id].order);
    expect(orders).toEqual(orders.map((_, i) => i + 1));
  });
});

describe('安全门登记表：reason 码双向对账', () => {
  const sourceReasons = (): string[] => {
    const found = new Set<string>();
    for (const src of [GATE_SRC, PSW_SRC]) {
      for (const m of src.matchAll(/reason:\s*'([a-z_]+)'/g)) {
        if (m[1]) found.add(m[1]);
      }
    }
    return [...found].sort();
  };

  it('源码里出现的每个 reason 码都已登记', () => {
    const registered = new Set(listCommandGateReasons());
    const missing = sourceReasons().filter((r) => !registered.has(r));
    expect(missing).toEqual([]);
  });

  it('表里登记的每个 reason 码都在源码里真实存在（无僵尸登记）', () => {
    const inSource = new Set(sourceReasons());
    const stale = listCommandGateReasons().filter((r) => !inSource.has(r));
    expect(stale).toEqual([]);
  });
});

describe('安全门登记表：豁免与失败分类', () => {
  it('标 askExemptable 的门，调用点必须真传审批上下文', () => {
    const passingApproval = new Set<CommandGateId>();
    if (/checkAstAndAnalyzer\(\{[\s\S]{0,400}?bypassAsk/.test(BASH_TOOL)) {
      passingApproval.add('ast_analyzer');
    }
    if (/checkInterpreterGuard\(\{[\s\S]{0,300}?isApproved/.test(BASH_TOOL)) {
      passingApproval.add('interpreter_guard');
    }
    // N-19（2026-11-07）：沙箱"解释器内联执行"改为升级确认 ⇒ 该门也须传审批上下文
    if (/checkWhitelistAndSandbox\([\s\S]{0,200}?bypassAsk/.test(BASH_TOOL)) {
      passingApproval.add('whitelist_sandbox');
    }

    const declared = COMMAND_GATE_ORDER.filter(
      (id) => COMMAND_GATES[id].askExemptable
    );
    expect([...declared].sort()).toEqual([...passingApproval].sort());
  });

  it('全部门的拦截都归 safety_blocked（环境阻塞预算）', () => {
    for (const id of COMMAND_GATE_ORDER) {
      expect(COMMAND_GATES[id].failureKind).toBe('safety_blocked');
    }
    // 拦截结果构造处确实写入了该分类
    expect(GATE_SRC).toContain("failureKind: 'safety_blocked'");
  });
});

// S8-c-2（2026-11-28，§7.4）：写隔离免审批的前置判据必须接线
// （否则静态危险词表外的新命令会再次被"写隔离"默认收编 ⇒ 免审批）
describe('沙箱免审批前置：基命令已登记', () => {
  it('执行期门控必须调用 isBaseCommandRegistered，权限层自证复用同一门控', () => {
    // S6（2026-11-28）拆分后：登记前置仍在执行期门控内（同一实现），
    // `sandboxCoversAsk` 通过委托复用它（不得另写一套判据）。
    expect(BASH_TOOL).toContain('private executionSandboxCoversAsk(');
    expect(BASH_TOOL).toContain('isBaseCommandRegistered(command)');
    expect(BASH_TOOL).toContain('return this.executionSandboxCoversAsk(');
  });
});

/**
 * S6（2026-11-28，案 A 收窄版）：`default` 档对**未自证隔离的高危工具**改为 ask。
 *
 * 背景：`defaultBehavior='allow'` 的「无规则即放行」把 `mcp_tool` / `agent` /
 * `computer_use` 等无隔离能力的工具一并放行；`riskClass` 此前不参与判定。
 *
 * 本文件锁住设计表：
 *  - shell / external / undeclared + 未自证（缺省 / false）⇒ ask；
 *  - 自证 true（判据与执行门控同源）⇒ 仍按默认放行；
 *  - write / read 档不受影响；
 *  - 显式 allow 规则优先（本判定排在规则之后、defaultBehavior 之前）；
 *  - 只拿到工具名时经注入端口解析声明（模拟与执行同结论）。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PermissionMode } from '@openliri/infra/permission';
import { PermissionManager } from '@openliri/infra/permission/PermissionManager';
import {
  PermissionBehavior,
  createPermissionRule,
} from '@openliri/infra/permission/types/PermissionRule';
import { createPermissionContext } from '@openliri/infra/permission/types/PermissionContext';
import type { PermissionContext } from '@openliri/infra/permission/types/PermissionContext';
import { PermissionDecisionType } from '@openliri/infra/permission/types/PermissionDecision';
import {
  resolvePermissionToolDeclaration,
  setPermissionToolResolver,
} from '@openliri/infra/permission/manager/toolDeclarationResolver';
import { BashTool } from '@openliri/tool-runtime/bash/BashTool';
import {
  CodeRunnerTool,
  isCodeRunIsolationProvable,
} from '@openliri/tool-code';

const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
});

/** 隔离的权限管理器（临时规则文件，避免污染真实规则） */
function createIsolatedManager(): PermissionManager {
  const dir = mkdtempSync(join(tmpdir(), 'perm-s6-test-'));
  tmpDirs.push(dir);
  const ruleFile = join(dir, 'tool_rules.json');
  writeFileSync(ruleFile, '[]');
  const pm = new PermissionManager();
  pm.getRuleManager().setRuleSource(ruleFile);
  pm.resetRules();
  return pm;
}

function decide(pm: PermissionManager, tool: unknown, input = {}) {
  const toolName = (tool as { name: string }).name;
  return pm.checkPermission(
    tool as never,
    input,
    createPermissionContext({
      toolName,
      input,
      permissionMode: PermissionMode.DEFAULT,
      sessionId: 's6',
    }) as PermissionContext
  );
}

const shellProven = {
  name: 'fixture_shell_proven',
  sandboxLevel: 'execution' as const,
  sandboxCoversAsk: () => true,
};
const shellUnproven = {
  name: 'fixture_shell_unproven',
  sandboxLevel: 'execution' as const,
};
const shellDeniedProof = {
  name: 'fixture_shell_false',
  sandboxLevel: 'execution' as const,
  sandboxCoversAsk: () => false,
};
const externalUnproven = { name: 'fixture_external', riskClass: 'external' };
const undeclaredUnproven = { name: 'fixture_undeclared' };
const writeTool = { name: 'fixture_write', riskClass: 'write' };
const readTool = { name: 'fixture_read', riskClass: 'read' };
/** 2026-12-13：内建实例自报破坏性（如 `knowledge_delete`）—— 档位仍是 write */
const destructiveWriteTool = {
  name: 'fixture_delete',
  riskClass: 'write',
  isDestructive: () => true,
};
/** 自报非破坏性的写工具（对照：不得被误升为高危） */
const plainWriteWithFlag = {
  name: 'fixture_write_flag',
  riskClass: 'write',
  isDestructive: () => false,
};

describe('S6：default 档的风险默认档（案 A）', () => {
  test('shell + 自证隔离 ⇒ 仍按默认放行（allow）', async () => {
    const decision = await decide(createIsolatedManager(), shellProven);
    expect(decision.type).toBe(PermissionDecisionType.ALLOW);
  });

  test('shell 未自证（缺省）⇒ ask，带结构化原因码', async () => {
    const decision = await decide(createIsolatedManager(), shellUnproven);
    expect(decision.type).toBe(PermissionDecisionType.ASK);
    expect(decision.context?.['reasonCode']).toBe('risk_isolation_unproven');
  });

  test('shell 自证为 false ⇒ ask（不因"声明了 execution"放行）', async () => {
    const decision = await decide(createIsolatedManager(), shellDeniedProof);
    expect(decision.type).toBe(PermissionDecisionType.ASK);
  });

  test('2026-12-13：实例自报 destructive（write 档）⇒ ask，不被「无规则即放行」放过', async () => {
    const decision = await decide(
      createIsolatedManager(),
      destructiveWriteTool
    );
    expect(decision.type).toBe(PermissionDecisionType.ASK);
    expect(decision.context?.['reasonCode']).toBe('risk_isolation_unproven');
  });

  test('2026-12-13：自报 isDestructive()=false 的写工具 ⇒ 仍按 write 放行（负向对照）', async () => {
    const decision = await decide(createIsolatedManager(), plainWriteWithFlag);
    expect(decision.type).toBe(PermissionDecisionType.ALLOW);
  });

  test('external / undeclared 未自证 ⇒ ask', async () => {
    const pm = createIsolatedManager();
    expect((await decide(pm, externalUnproven)).type).toBe(
      PermissionDecisionType.ASK
    );
    expect((await decide(pm, undeclaredUnproven)).type).toBe(
      PermissionDecisionType.ASK
    );
  });

  test('write / read 档不受该判定影响（保持默认放行）', async () => {
    const pm = createIsolatedManager();
    expect((await decide(pm, writeTool)).type).toBe(
      PermissionDecisionType.ALLOW
    );
    expect((await decide(pm, readTool)).type).toBe(
      PermissionDecisionType.ALLOW
    );
  });

  test('显式 allow 规则优先于风险默认档', async () => {
    const pm = createIsolatedManager();
    pm.getRuleManager().addRule(
      createPermissionRule({
        behavior: PermissionBehavior.ALLOW,
        toolName: shellUnproven.name,
      })
    );
    expect((await decide(pm, shellUnproven)).type).toBe(
      PermissionDecisionType.ALLOW
    );
  });

  test('只拿到工具名时经注入端口解析声明（模拟与执行同结论）', async () => {
    const pm = createIsolatedManager();
    try {
      setPermissionToolResolver((name) =>
        name === shellUnproven.name ? shellUnproven : undefined
      );
      // 字符串形态（模拟路径）：解析到未自证的 shell ⇒ 与传对象同结论
      const decision = await pm.checkPermission(
        shellUnproven.name,
        {},
        createPermissionContext({
          toolName: shellUnproven.name,
          input: {},
          permissionMode: PermissionMode.DEFAULT,
          sessionId: 's6',
        }) as PermissionContext
      );
      expect(decision.type).toBe(PermissionDecisionType.ASK);
      expect(decision.context?.['reasonCode']).toBe('risk_isolation_unproven');
    } finally {
      // 还原为"无声明"（本文件内不依赖生产注册表注入）
      setPermissionToolResolver(() => undefined);
      expect(resolvePermissionToolDeclaration('anything')).toBeUndefined();
    }
  });
});

describe('S6：执行类工具的自证能力位', () => {
  test('bash / powershell / code_run / repl / notebook 都实现了 sandboxCoversAsk', async () => {
    expect(typeof new BashTool().sandboxCoversAsk).toBe('function');
    expect(typeof new CodeRunnerTool().sandboxCoversAsk).toBe('function');
    const { PowerShellTool } =
      await import('@openliri/tool-runtime/PowerShellTool/PowerShellTool');
    const { REPLToolAdapter } = await import('@openliri/tool-code');
    const { NotebookToolAdapter } = await import('@openliri/tool-code');
    expect(typeof new PowerShellTool().sandboxCoversAsk).toBe('function');
    expect(typeof new REPLToolAdapter().sandboxCoversAsk).toBe('function');
    expect(typeof new NotebookToolAdapter().sandboxCoversAsk).toBe('function');
  });

  test('code_run：写隔离生效 + failClosed=true 才自证；failClosed=false 不得自证', () => {
    // S7-b（2026-11-29）起 failClosed 新装默认 true；这里直接断言纯判据的两个分支
    expect(isCodeRunIsolationProvable(true, true)).toBe(true);
    expect(isCodeRunIsolationProvable(false, true)).toBe(false);
    expect(isCodeRunIsolationProvable(true, false)).toBe(false);
    // 工具方法仍存在（接线守卫）
    expect(typeof new CodeRunnerTool().sandboxCoversAsk).toBe('function');
  });

  test('bash：只读命令免问自证成立（不需要隔离 ⇒ 不弹卡）', () => {
    const tool = new BashTool();
    expect(tool.sandboxCoversAsk({ command: 'echo hi' })).toBe(true);
    expect(tool.sandboxCoversAsk({ command: '   ' })).toBe(false);
  });
});

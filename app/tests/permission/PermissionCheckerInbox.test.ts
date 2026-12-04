// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 工具执行审批链路 P1-2 — 统一 Inbox 提交归属测试
 *
 * 覆盖（P1-2 验收）：
 * - ask 决策 → 统一提交 Inbox（卡片含 sessionId + commandHash），返回 submittedToInbox:true
 * - 配置开关 PERMISSION_INBOX_APPROVAL_ENABLED=0 → 不提交，返回纯 ask 决策
 * - 无规则（默认 allow）→ 不触发提交（危险命令由 BashTool 7 层兜底拦截）
 * - 无 sessionId → 不提交（submittedToInbox:false）
 * - 无人值守模式 ask → 仍提交 Inbox（行为不变）
 *
 * 打桩 inboxManager 单例 submit + unattendedMode 单例方法（不打桩整个模块，
 * 避免破坏 src/runtime/__tests__/ 下的 InboxManager/UnattendedModeManager 测试）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join, dirname } from 'path';
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'fs';
import { createPermissionManager } from '@openliri/infra/permission/PermissionManager';
import {
  PermissionBehavior,
  PermissionRuleSource,
  createPermissionRule,
} from '@openliri/infra/permission/types/PermissionRule';
import {
  RuleManager,
  deduplicateRules,
} from '@openliri/infra/permission/RuleManager';
import { inboxManager } from '@openliri/service/runtime/InboxManager';
import { unattendedMode } from '@openliri/service/runtime/UnattendedModeManager';
import {
  getApprovedCommandRegistry,
  hashCommandForExecution,
} from '@openliri/infra/permission/ApprovedCommandRegistry';
import { configManager } from '@openliri/infra/config';
import { resolvePermissionsDir } from '@openliri/infra/environment';
// 2026-09-30（台账 D-132，修复 D-126 引入的 4 处回归）：`PermissionChecker` 的 runtime 依赖
// 自 D-126 起改为**入口注入**（消除 permission→runtime 跨层）；本测试不经 DIContainer/入口
// ⇒ 需在测试内**显式注入**（`app/tests/**` 不在门禁扫描根 `app/src` 内，此跨层导入不触发架构规则）
import {
  setPermissionRuntimeDeps,
  type Tool,
} from '@openliri/infra/permission/PermissionChecker';

/**
 * 2026-12-04（跨平台 CI）：S6 要求 shell 风险工具「隔离自证」（`sandboxCoversAsk`）。
 * Linux CI 无 Landlock helper ⇒ 真实 `BashTool` 自证为 false，本机必然 ask。
 * 本文件只验证权限决策/Inbox 提交链路，**不应依赖平台沙箱能力** ⇒ 显式提供
 * 「已自证隔离」的工具声明，把沙箱可用性从断言中解耦。
 */
const PROVEN_BASH = {
  name: 'bash',
  riskClass: 'shell',
  sandboxCoversAsk: () => true,
} as unknown as Tool;

/** 权限规则持久化文件（addRule 会写入磁盘，测试前后备份/恢复隔离） */
const RULE_FILE = join(resolvePermissionsDir(), 'tool_rules.json');
let rulesBackup: string | null = null;

interface SubmittedItem {
  sessionId: string;
  type: string;
  title: string;
  metadata?: Record<string, unknown>;
  options?: string[];
}

const submittedItems: SubmittedItem[] = [];
let originalSubmit: typeof inboxManager.submit;
let originalIsUnattended: typeof unattendedMode.isUnattended;
let originalShouldAutoApprove: typeof unattendedMode.shouldAutoApprove;

beforeEach(() => {
  // 备份并清空权限规则文件（隔离 addRule 持久化污染）
  if (existsSync(RULE_FILE)) {
    rulesBackup = readFileSync(RULE_FILE, 'utf8');
    rmSync(RULE_FILE);
  } else {
    rulesBackup = null;
  }
  submittedItems.length = 0;
  originalSubmit = inboxManager.submit;
  inboxManager.submit = (async (item: SubmittedItem) => {
    submittedItems.push(item);
    return { id: 'mock-approval', status: 'pending' };
  }) as unknown as typeof inboxManager.submit;
  originalIsUnattended = unattendedMode.isUnattended;
  originalShouldAutoApprove = unattendedMode.shouldAutoApprove;
  // 默认交互模式（非无人值守）
  unattendedMode.isUnattended = () => false;
  unattendedMode.shouldAutoApprove = () => false;
  // D-126 起 runtime 依赖改为**注入**；此处注入的即上面被 monkey-patch 的**同一单例对象**
  // （方法在调用时查找 ⇒ 打桩仍然生效）
  setPermissionRuntimeDeps({ unattendedMode, inboxManager });
});

afterEach(() => {
  // 恢复权限规则文件
  if (rulesBackup === null) {
    if (existsSync(RULE_FILE)) rmSync(RULE_FILE);
  } else {
    mkdirSync(dirname(RULE_FILE), { recursive: true });
    writeFileSync(RULE_FILE, rulesBackup);
  }
  inboxManager.submit = originalSubmit;
  unattendedMode.isUnattended = originalIsUnattended;
  unattendedMode.shouldAutoApprove = originalShouldAutoApprove;
});

describe('PermissionManager 统一 Inbox 提交（P1-2）', () => {
  it('ask 决策 → 统一提交 Inbox（卡片含 commandHash）', async () => {
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'rm -rf /tmp/abc' },
      { sessionId: 'session-1' }
    );
    expect(result.allowed).toBe(false);
    expect(result.decision?.behavior).toBe('ask');
    expect(result.submittedToInbox).toBe(true);
    // 卡片已提交，携带 sessionId + commandHash（供批准后写放行缓存）
    expect(submittedItems.length).toBe(1);
    expect(submittedItems[0].sessionId).toBe('session-1');
    expect(submittedItems[0].type).toBe('approval');
    expect(submittedItems[0].metadata?.commandHash).toBe(
      hashCommandForExecution('rm -rf /tmp/abc')
    );
  });

  it('Inbox 返回无 id ⇒ 不得宣称已提交（P1-5）', async () => {
    // 模拟 Inbox 未真正建卡（返回 null）：此前仍标 submittedToInbox:true ⇒ 任务永久挂起
    inboxManager.submit = (async (item: SubmittedItem) => {
      submittedItems.push(item);
      return null;
    }) as unknown as typeof inboxManager.submit;

    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'rm -rf /tmp/abc' },
      { sessionId: 'session-1' }
    );

    expect(result.decision?.behavior).toBe('ask');
    expect(result.submittedToInbox).toBe(false);
    expect(result.reason).toContain('not created');
  });

  it('配置开关关闭 → 不提交，返回纯 ask 决策', async () => {
    process.env.PERMISSION_INBOX_APPROVAL_ENABLED = '0';
    try {
      const pm = createPermissionManager();
      pm.addRule(PermissionBehavior.ASK, 'bash');
      const result = await pm.checkPermissionForTool(
        'bash',
        { command: 'rm -rf /tmp/abc' },
        { sessionId: 'session-1' }
      );
      expect(result.decision?.behavior).toBe('ask');
      expect(result.submittedToInbox).toBe(false);
      expect(submittedItems.length).toBe(0);
    } finally {
      delete process.env.PERMISSION_INBOX_APPROVAL_ENABLED;
    }
  });

  it('无规则（默认 allow）→ 不触发提交（BashTool 7 层兜底）', async () => {
    const pm = createPermissionManager();
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'rm -rf /tmp/abc' },
      { sessionId: 'session-1', tool: PROVEN_BASH }
    );
    expect(result.allowed).toBe(true);
    expect(submittedItems.length).toBe(0);
  });

  it('无 sessionId → 不提交（submittedToInbox:false）', async () => {
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool('bash', {
      command: 'rm -rf /tmp/abc',
    });
    expect(result.decision?.behavior).toBe('ask');
    expect(result.submittedToInbox).toBe(false);
    expect(submittedItems.length).toBe(0);
  });

  it('无人值守模式 ask → 仍提交 Inbox（行为不变）', async () => {
    unattendedMode.isUnattended = () => true;
    unattendedMode.shouldAutoApprove = () => false;
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'rm -rf /tmp/abc' },
      { sessionId: 'session-1' }
    );
    expect(result.submittedToInbox).toBe(true);
    expect(submittedItems.length).toBe(1);
  });
});

// 2026-11-12（真机 `session_mwd6c9ui384f78c969`）：批准后的续跑会在权限层重新判定同一调用；
// 此时放行缓存已写入，但原实现仍提交新卡（旧卡已 resolved ⇒ 同指纹复用查不到）
// ⇒ 会话残留一张永远无人处理的"待审批"卡（界面表现为「已处理卡 + 同内容待审批卡」）。
describe('放行缓存已命中 ⇒ 不再建卡（2026-11-12）', () => {
  it('批准后重放同一命令：决策为 allow，且不新增 Inbox 卡片', async () => {
    const sessionId = `session-cache-hit-${Date.now()}`;
    const command = 'dir "E:\\tmp\\abc"';
    getApprovedCommandRegistry().approve(
      sessionId,
      hashCommandForExecution(command),
      command
    );
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool(
      'bash',
      { command },
      { sessionId }
    );
    expect(result.allowed).toBe(true);
    expect(result.decision?.behavior).toBe('allow');
    expect(submittedItems.length).toBe(0);
  });

  it('负向对照：未批准过的命令仍然建卡（ask + submittedToInbox）', async () => {
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'net user %username%' },
      { sessionId: `session-no-cache-${Date.now()}` }
    );
    expect(result.decision?.behavior).toBe('ask');
    expect(result.submittedToInbox).toBe(true);
    expect(submittedItems.length).toBe(1);
  });

  it('审批卡 metadata 记下 toolCallId（用户拒绝时据此写终态并续跑）', async () => {
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    await pm.checkPermissionForTool(
      'bash',
      { command: 'net user %username%' },
      { sessionId: 'session-card-ctx', toolCallId: 'call_ctx_1' }
    );
    expect(submittedItems.length).toBe(1);
    expect(submittedItems[0].metadata?.toolCallId).toBe('call_ctx_1');
  });
});

// 2026-11-12（真机 `session_mwd6c9ui384f78c969`）：`echo x > file` 这类含重定向的命令
// 审批卡能点「仅这次执行」，执行时却被 Bash 安全层「复合命令只允许全段只读」无条件拒绝
// ⇒ 用户白批一次。现在建卡前先判，直接 deny 并给出可执行建议。
describe('批了也跑不了的命令 ⇒ 不建卡（直接 deny）', () => {
  it('含重定向的复合命令：deny，且不新增 Inbox 卡片', async () => {
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'echo p12 > out.txt' },
      { sessionId: 'session-redirect-deny' }
    );
    expect(result.allowed).toBe(false);
    expect(result.decision?.behavior).toBe('deny');
    expect(result.reason).toContain('file_write');
    expect(submittedItems.length).toBe(0);
  });

  it('负向对照：可审批形态（非只读命令）仍然建卡', async () => {
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'node --check app.js' },
      { sessionId: 'session-approvable' }
    );
    expect(result.decision?.behavior).toBe('ask');
    expect(result.submittedToInbox).toBe(true);
    expect(submittedItems.length).toBe(1);
  });
});

describe('P1-2 命令内容级黑白名单（设置→自定义规则 commandRules）', () => {
  const originalGetConfigValue = configManager.getConfigValue;

  /** 打桩 configManager.getConfigValue：仅拦截 permission 键返回 commandRules 配置 */
  function stubCommandRules(cfg: {
    /** Q-16：字符串 = 缺省前缀规则；对象可带 `matchType` */
    blacklist?: Array<
      string | { pattern: string; matchType?: 'prefix' | 'regex' }
    >;
    whitelist?: Array<
      string | { pattern: string; matchType?: 'prefix' | 'regex' }
    >;
    mode?: 'whitelist' | 'blacklist';
  }): void {
    const toRule = (
      r: string | { pattern: string; matchType?: 'prefix' | 'regex' }
    ) => (typeof r === 'string' ? { pattern: r } : r);
    configManager.getConfigValue = ((key: string) => {
      if (key === 'permission') {
        return {
          customRules: {
            commandRules: {
              blacklist: (cfg.blacklist || []).map(toRule),
              whitelist: (cfg.whitelist || []).map(toRule),
              mode: cfg.mode || 'blacklist',
            },
          },
        };
      }
      return undefined;
    }) as typeof configManager.getConfigValue;
  }

  afterEach(() => {
    configManager.getConfigValue = originalGetConfigValue;
  });

  it('whitelist 模式命中 → 即使存在工具级 ask 规则也直接 allow（免审批）', async () => {
    stubCommandRules({ whitelist: ['dir'], mode: 'whitelist' });
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'dir /b x' },
      { sessionId: 'session-1' }
    );
    expect(result.allowed).toBe(true);
    expect(result.decision?.behavior).toBe('allow');
    expect(submittedItems.length).toBe(0);
  });

  it('黑名单命中 → deny，不提交 Inbox', async () => {
    stubCommandRules({ blacklist: ['format'], mode: 'blacklist' });
    const pm = createPermissionManager();
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'format c:' },
      { sessionId: 'session-1' }
    );
    expect(result.allowed).toBe(false);
    expect(result.decision?.behavior).toBe('deny');
    expect(submittedItems.length).toBe(0);
  });

  it('whitelist 模式未命中 → deny（严格白名单）', async () => {
    stubCommandRules({ whitelist: ['dir'], mode: 'whitelist' });
    const pm = createPermissionManager();
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'whoami' },
      { sessionId: 'session-1' }
    );
    expect(result.allowed).toBe(false);
    expect(result.decision?.behavior).toBe('deny');
  });

  it('blacklist 模式未命中 → 不阻断（交回工具级决策，默认 allow）', async () => {
    stubCommandRules({ blacklist: ['format'], mode: 'blacklist' });
    const pm = createPermissionManager();
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'echo hi' },
      { sessionId: 'session-1' }
    );
    expect(result.allowed).toBe(true);
    expect(submittedItems.length).toBe(0);
  });

  it('Q-16：白名单按前缀匹配 —— `echo dir` 不再命中 `dir`（旧 includes 会放行）', async () => {
    stubCommandRules({ whitelist: ['dir'], mode: 'whitelist' });
    const pm = createPermissionManager();
    const result = await pm.checkPermissionForTool(
      'bash',
      { command: 'echo dir' },
      { sessionId: 'session-1' }
    );
    expect(result.allowed).toBe(false);
    expect(result.decision?.behavior).toBe('deny');
  });

  it('Q-16：matchType=regex 的规则按正则命中（可表达词边界）', async () => {
    stubCommandRules({
      whitelist: [{ pattern: '^dir\\s', matchType: 'regex' }],
      mode: 'whitelist',
    });
    const pm = createPermissionManager();
    const allowed = await pm.checkPermissionForTool(
      'bash',
      { command: 'dir /b x' },
      { sessionId: 'session-1' }
    );
    expect(allowed.allowed).toBe(true);

    const denied = await pm.checkPermissionForTool(
      'bash',
      { command: 'echo dir' },
      { sessionId: 'session-1' }
    );
    expect(denied.allowed).toBe(false);
  });
});

describe('deduplicateRules（P1-1 规则去重）', () => {
  it('同 (source+behavior+toolName+contentPattern) 合并为 1 条，保留最早创建', () => {
    const early = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    early.createdAt = new Date(1000);
    const late = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    late.createdAt = new Date(2000);
    const askOther = createPermissionRule({
      behavior: PermissionBehavior.ASK,
      toolName: 'bash',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    askOther.createdAt = new Date(1500);

    const out = deduplicateRules([early, late, askOther]);
    expect(out).toHaveLength(2); // allow 合并 + ask 保留
    expect(out.find((r) => r.behavior === PermissionBehavior.ALLOW)?.id).toBe(
      early.id
    );
  });

  it('contentPattern 不同 → 不去重', () => {
    const a = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      contentPattern: 'dir.*',
    });
    const b = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      contentPattern: 'net.*',
    });
    expect(deduplicateRules([a, b])).toHaveLength(2);
  });
});

describe('RuleManager.addRule 幂等去重（P1-1）', () => {
  it('连续添加相同规则仅保留 1 条（updatedAt 刷新）', () => {
    const rm = new RuleManager();
    rm.loadRules();
    const rule = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    rm.addRule(rule);
    rm.addRule(rule);
    const matches = rm
      .getRules()
      .filter(
        (r) => r.toolName === 'bash' && r.behavior === PermissionBehavior.ALLOW
      );
    expect(matches).toHaveLength(1);
    expect(matches[0].id).toBe(rule.id);
  });

  it('loadRules 清理历史重复项并回写', () => {
    const rm = new RuleManager();
    const rule = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    // 先构造 2 条完全重复的规则（手动改 id 模拟历史重复文件）
    const dup1 = { ...rule, id: 'dup-1' };
    const dup2 = { ...rule, id: 'dup-2' };
    rm.addRule(dup1);
    rm.addRule(dup2);
    expect(rm.getRules().length).toBe(1); // addRule 已幂等

    // 直接写入重复文件模拟历史数据 → loadRules 应清理
    writeFileSync(RULE_FILE, JSON.stringify([dup1, dup2], null, 2));
    const rm2 = new RuleManager();
    rm2.loadRules();
    expect(rm2.getRules()).toHaveLength(1);
    const onDisk = JSON.parse(readFileSync(RULE_FILE, 'utf8'));
    expect(onDisk).toHaveLength(1); // 已回写
  });
});

describe('P2-4 白名单按钮（approval options）', () => {
  it('命令类工具审批卡片携带 allowlist_tool + allowlist_command 按钮', async () => {
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'bash');
    const result = await pm.checkPermissionForTool(
      'bash',
      // 2026-11-25：改用非危险命令（`net user` 属危险命令头，已按设计只给 approve/deny）
      { command: 'git status' },
      { sessionId: 'session-1' }
    );
    expect(result.decision?.behavior).toBe('ask');
    expect(submittedItems.length).toBe(1);
    expect(submittedItems[0].options).toContain('allowlist_tool');
    expect(submittedItems[0].options).toContain('allowlist_command');
  });

  it('非命令类工具审批卡片不含白名单按钮（保持原 options）', async () => {
    const pm = createPermissionManager();
    pm.addRule(PermissionBehavior.ASK, 'write_file');
    const result = await pm.checkPermissionForTool(
      'write_file',
      { path: '/tmp/x', content: 'hi' },
      { sessionId: 'session-1' }
    );
    expect(result.decision?.behavior).toBe('ask');
    const opts = submittedItems[0]?.options ?? [];
    expect(opts).not.toContain('allowlist_tool');
    expect(opts).not.toContain('allowlist_command');
    // 基础按钮仍在
    expect(opts).toContain('approve');
    expect(opts).toContain('deny');
  });
});

describe('P2-5 规则文件外部修改自动重载（hash 校验）', () => {
  /** 绕过 30s 轮询间隔，直接触发校验 */
  function forceCheck(rm: RuleManager): void {
    (rm as unknown as { lastHashCheckTime: number }).lastHashCheckTime = 0;
    rm.checkExternalChanges();
  }

  it('tool_rules.json 被外部修改后自动重载规则', () => {
    const initial = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    writeFileSync(RULE_FILE, JSON.stringify([initial], null, 2));

    const rm = new RuleManager();
    rm.loadRules();
    expect(rm.getRules()).toHaveLength(1);

    // 模拟外部修改：直接写文件，绕过 RuleManager API
    const external = createPermissionRule({
      behavior: PermissionBehavior.DENY,
      toolName: 'bash',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    writeFileSync(RULE_FILE, JSON.stringify([external], null, 2));

    forceCheck(rm);

    const after = rm.getRules();
    expect(after).toHaveLength(1);
    expect(after[0].behavior).toBe(PermissionBehavior.DENY);
  });

  it('自写（saveRules）后不误判为外部修改', () => {
    const rm = new RuleManager();
    rm.loadRules();
    const rule = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    rm.addRule(rule);

    // 绕过间隔后校验：hash 与自写一致，不应重载
    forceCheck(rm);

    const matches = rm
      .getRules()
      .filter(
        (r) => r.toolName === 'bash' && r.behavior === PermissionBehavior.ALLOW
      );
    expect(matches).toHaveLength(1);
  });

  it('外部追加规则后保留现有规则并加载新增（增量感知）', () => {
    const initial = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    writeFileSync(RULE_FILE, JSON.stringify([initial], null, 2));

    const rm = new RuleManager();
    rm.loadRules();
    expect(rm.getRules()).toHaveLength(1);

    // 外部追加一条 deny 规则（保留原 allow）
    const denied = createPermissionRule({
      behavior: PermissionBehavior.DENY,
      toolName: 'write_file',
      source: PermissionRuleSource.USER_SETTINGS,
    });
    writeFileSync(RULE_FILE, JSON.stringify([initial, denied], null, 2));

    forceCheck(rm);

    const after = rm.getRules();
    expect(after).toHaveLength(2);
    expect(after.some((r) => r.behavior === PermissionBehavior.DENY)).toBe(
      true
    );
  });
});

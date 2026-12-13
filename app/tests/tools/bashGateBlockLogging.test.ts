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
 * BashTool 硬拦截分支可观测性（2026-10-25 补日志）
 *
 * 缺陷背景：`bash: security_gate_blocked` 此前**零日志** —— 拦截事件只落会话消息、
 * 不进 app.log（用户会话 `session_mvl0d0a3d6e2e9a764` 实证「bash 构建命令被安全策略拦截」
 * 无法在服务端日志检索）。修复参照 `powershell_wrapper_blocked` 先例，给
 * `checkPathSafety` / `checkBashDangerousCommand` / `checkAstAndAnalyzer` 三个分支补
 * `logger.warn`（字段同构：sessionId + commandPreview + reason）。
 *
 * 覆盖：
 * - 路径拦截（path_safety）⇒ warn 记录 reason
 * - 危险命令拦截（dangerous_command）⇒ warn 记录 reason
 * - 分析器 deny（security_analyzer_deny）⇒ warn 记录 reason
 * - 负向对照：正常放行命令 ⇒ 零条 security_gate_blocked（不误报）
 *
 * 日志断言方式与 `bashSecuritySwitchDefaults.test.ts` 同构：spy `getLogger('tools:bash:BashTool')`
 * 的 `warn`（同一 logger 单例），按消息 key 过滤。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { getLogger } from '@openliri/infra/monitoring';
import {
  BashTool,
  resetGraySwitchWarningForTest,
} from '@openliri/tool-runtime/bash/BashTool';
import { ApprovedCommandRegistry } from '@openliri/infra/permission/ApprovedCommandRegistry';
import type { BashSecurityAnalyzer } from '@openliri/infra/security/BashSecurityAnalyzer';
import type { ToolUseContext } from '../../src/tools/types/Tool.js';

/** 最小可用的 ToolUseContext（仅 execute 用到 sessionId / policyContext） */
function makeContext(
  sessionId: string,
  policyContext?: ToolUseContext['policyContext']
): ToolUseContext {
  return {
    sessionId,
    options: {} as ToolUseContext['options'],
    abortController: new AbortController(),
    readFileState: {},
    ...(policyContext ? { policyContext } : {}),
  } as unknown as ToolUseContext;
}

/** BashTool 使用的 logger 单例（与 `BashTool.ts` 同一字面量 ⇒ 同一实例） */
const bashLogger = getLogger('tools:bash:BashTool');

/** 安全门拦截日志 key（与 BashTool.ts 新增 warn 一致） */
const GATE_BLOCKED_KEY = 'bash: security_gate_blocked';

type WarnCall = [string, Record<string, unknown>];

let warnSpy: ReturnType<typeof spyOn> | undefined;

/** 过滤出安全门拦截日志（避免与灰度告警等其它 warn 混淆） */
function gateBlockCalls(): WarnCall[] {
  const calls = (warnSpy?.mock.calls ?? []) as WarnCall[];
  return calls.filter((c) => c[0] === GATE_BLOCKED_KEY);
}

afterEach(() => {
  warnSpy?.mockRestore();
  warnSpy = undefined;
  resetGraySwitchWarningForTest();
});

describe('BashTool 硬拦截分支可观测性（2026-10-25 补日志）', () => {
  it('checkPathSafety 拦截 ⇒ warn 记录 reason=path_safety + commandPreview + sessionId', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      warnSpy = spyOn(bashLogger, 'warn');
      const result = await tool.execute(
        { command: 'echo /etc/passwd' },
        makeContext('sess-path')
      );
      // 门本身语义不变：仍拦截（本测试只验日志，不改变拦截行为）
      expect(result.metadata?.securityIntercepted).toBe(true);
      expect(result.metadata?.reason).toBe('path_safety');

      const calls = gateBlockCalls();
      expect(calls.length).toBe(1);
      expect(calls[0][1]).toMatchObject({
        sessionId: 'sess-path',
        reason: 'path_safety',
      });
      expect(String(calls[0][1].commandPreview ?? '')).toContain('/etc/passwd');
    } finally {
      reg.dispose();
    }
  });

  it('checkBashDangerousCommand 拦截 ⇒ warn 记录 reason=dangerous_command', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      warnSpy = spyOn(bashLogger, 'warn');
      const result = await tool.execute(
        { command: 'echo format' },
        makeContext('sess-danger')
      );
      expect(result.metadata?.reason).toBe('dangerous_command');

      const calls = gateBlockCalls();
      expect(calls.length).toBe(1);
      expect(calls[0][1]).toMatchObject({
        sessionId: 'sess-danger',
        reason: 'dangerous_command',
      });
    } finally {
      reg.dispose();
    }
  });

  it('checkAstAndAnalyzer deny ⇒ warn 记录 reason=security_analyzer_deny', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      // 强制安全分析器 deny（模拟本仓固定安全姿态：BashSecurityAnalyzer 拒绝管道/重定向等）
      const analyzer = (
        tool as unknown as { securityAnalyzer: BashSecurityAnalyzer }
      ).securityAnalyzer;
      const analyzeSpy = spyOn(analyzer, 'analyze').mockReturnValue({
        safe: false,
        behavior: 'deny',
        riskLevel: 'high',
        matchedPatterns: [],
      } as ReturnType<BashSecurityAnalyzer['analyze']>);
      try {
        warnSpy = spyOn(bashLogger, 'warn');
        const result = await tool.execute(
          { command: 'echo deny-mock' },
          makeContext('sess-deny')
        );
        expect(result.metadata?.reason).toBe('security_analyzer_deny');

        const calls = gateBlockCalls();
        expect(calls.length).toBe(1);
        expect(calls[0][1]).toMatchObject({
          sessionId: 'sess-deny',
          reason: 'security_analyzer_deny',
        });
      } finally {
        analyzeSpy.mockRestore();
      }
    } finally {
      reg.dispose();
    }
  });

  it('F1：deny 带原因 ⇒ 工具结果含 matchedRule / code，不再是「命令被阻止执行」', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      const analyzer = (
        tool as unknown as { securityAnalyzer: BashSecurityAnalyzer }
      ).securityAnalyzer;
      const analyzeSpy = spyOn(analyzer, 'analyze').mockReturnValue({
        safe: false,
        behavior: 'deny',
        riskLevel: 'high',
        message: '复合命令被拒绝：重定向（>）',
        matchedPatterns: ['compound-readonly denied: 重定向（>）'],
      } as ReturnType<BashSecurityAnalyzer['analyze']>);
      try {
        const result = await tool.execute(
          { command: 'dir > out.txt' },
          makeContext('sess-deny-reason')
        );
        expect(result.success).toBe(false);
        expect(String(result.error ?? result.data)).toContain(
          '复合命令被拒绝：重定向'
        );
        expect(result.metadata?.matchedRule).toBe(
          'compound-readonly denied: 重定向（>）'
        );
        expect(result.metadata?.code).toBe('SECURITY_ANALYZER_DENY');
      } finally {
        analyzeSpy.mockRestore();
      }
    } finally {
      reg.dispose();
    }
  });

  // 2026-12-13（macOS runner 超时 flake）：该用例要真实 spawn 一次 `echo`；mac arm64 runner
  // 排队/负载高时偶发 >30s 触顶（CI 注解 30036ms，本地 1.3s / 10 用例全过）。
  // 显式放宽本用例超时，避免用"性能抖动"误判安全回归。
  it('负向对照：正常放行命令 ⇒ 零条 security_gate_blocked（不误报）', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      warnSpy = spyOn(bashLogger, 'warn');
      const result = await tool.execute(
        { command: 'echo safe-gate-pass' },
        makeContext('sess-pass')
      );
      expect(result.success).toBe(true);
      expect(String(result.data ?? '')).toContain('safe-gate-pass');
      expect(gateBlockCalls().length).toBe(0);
    } finally {
      reg.dispose();
    }
  }, 120_000);

  // P2-2（2026-11-04）：只读探测（`if exist …`）被拦时给"改用 glob / list"的出路；
  // **不改判定** —— 仍拦截、分类与 reason 不变，只追加可读文案。
  it('P2-2：只读探测被拦 ⇒ 结果带 glob/list 出路提示，分类与 reason 不变', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      const analyzer = (
        tool as unknown as { securityAnalyzer: BashSecurityAnalyzer }
      ).securityAnalyzer;
      const analyzeSpy = spyOn(analyzer, 'analyze').mockReturnValue({
        safe: false,
        behavior: 'deny',
        riskLevel: 'high',
        matchedPatterns: [],
      } as ReturnType<BashSecurityAnalyzer['analyze']>);
      try {
        const result = await tool.execute(
          { command: 'if exist docs echo yes' },
          makeContext('sess-probe')
        );
        // 拦截语义不变
        expect(result.success).toBe(false);
        expect(result.failureKind).toBe('safety_blocked');
        expect(result.metadata?.reason).toBe('security_analyzer_deny');
        // 出路提示已附（error + 回给模型的消息同源）
        expect(String(result.error ?? '')).toContain('只读探测');
        expect(String(result.error ?? '')).toContain('glob');
        expect(String(result.newMessages?.[0]?.content ?? '')).toContain(
          'glob'
        );
      } finally {
        analyzeSpy.mockRestore();
      }
    } finally {
      reg.dispose();
    }
  });

  it('P2-2：非探测命令被拦 ⇒ **不**追加只读探测提示（不误伤）', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      const analyzer = (
        tool as unknown as { securityAnalyzer: BashSecurityAnalyzer }
      ).securityAnalyzer;
      const analyzeSpy = spyOn(analyzer, 'analyze').mockReturnValue({
        safe: false,
        behavior: 'deny',
        riskLevel: 'high',
        matchedPatterns: [],
      } as ReturnType<BashSecurityAnalyzer['analyze']>);
      try {
        const result = await tool.execute(
          { command: 'echo deny-plain' },
          makeContext('sess-plain')
        );
        expect(String(result.error ?? '')).not.toContain('只读探测');
      } finally {
        analyzeSpy.mockRestore();
      }
    } finally {
      reg.dispose();
    }
  });
});

/**
 * 2026-11-09（真机：会话权限选「全自动」仍弹命令审批）：
 * 权限层放宽档 ⇒ 执行入口写 `policyContext.autoApproved` ⇒ bash 安全闸只跳过 **ask 级**
 * 拦截（analyzer ask / 白名单 ask / 解释器确认），**deny 等硬拦截一律照跑**。
 */
describe('2026-11-09：policyContext.autoApproved 只跳过 ask，不放过 deny', () => {
  const askAnalysis = {
    safe: false,
    behavior: 'ask',
    riskLevel: 'medium',
    message: '需要人工确认（测试夹具）',
    matchedPatterns: [],
  } as unknown as ReturnType<BashSecurityAnalyzer['analyze']>;

  it('无自动放行 ⇒ 仍返回待审批（requireApproval）', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      const analyzer = (
        tool as unknown as { securityAnalyzer: BashSecurityAnalyzer }
      ).securityAnalyzer;
      const analyzeSpy = spyOn(analyzer, 'analyze').mockReturnValue(
        askAnalysis
      );
      // 本机可能已有持久化放行规则（`tool_rules.json`）⇒ 显式钉住"未批准"，
      // 否则 ask 根本不会产生（用例变成环境相关）。
      const approvalSpy = spyOn(
        tool as unknown as {
          resolveApprovalState: (
            command: string,
            sessionId?: string,
            approvalScope?: unknown
          ) => Promise<{
            hash: string;
            bypassAsk: boolean;
            source: 'registry' | 'rule' | 'none';
          }>;
        },
        'resolveApprovalState'
      ).mockResolvedValue({
        hash: 'test-hash',
        bypassAsk: false,
        source: 'none',
      });
      try {
        const result = await tool.execute(
          { command: 'echo policy-ask' },
          makeContext('sess-ask')
        );
        expect(result.requireApproval).toBe(true);
        expect(result.metadata?.securityIntercepted).toBe(true);
      } finally {
        approvalSpy.mockRestore();
        analyzeSpy.mockRestore();
      }
    } finally {
      reg.dispose();
    }
  });

  it('autoApproved=true ⇒ 跳过 analyzer ask 并真正执行', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      const analyzer = (
        tool as unknown as { securityAnalyzer: BashSecurityAnalyzer }
      ).securityAnalyzer;
      const analyzeSpy = spyOn(analyzer, 'analyze').mockReturnValue(
        askAnalysis
      );
      try {
        const result = await tool.execute(
          { command: 'echo policy-auto-pass' },
          makeContext('sess-auto', { autoApproved: true })
        );
        expect(result.requireApproval).toBeUndefined();
        expect(result.success).toBe(true);
        expect(String(result.data ?? '')).toContain('policy-auto-pass');
      } finally {
        analyzeSpy.mockRestore();
      }
    } finally {
      reg.dispose();
    }
  });

  it('autoApproved=true 下 deny 仍然硬拦截（不因自动放行而放宽）', async () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      const analyzer = (
        tool as unknown as { securityAnalyzer: BashSecurityAnalyzer }
      ).securityAnalyzer;
      const analyzeSpy = spyOn(analyzer, 'analyze').mockReturnValue({
        safe: false,
        behavior: 'deny',
        riskLevel: 'high',
        message: '危险命令（测试夹具）',
        matchedPatterns: [],
      } as ReturnType<BashSecurityAnalyzer['analyze']>);
      try {
        const result = await tool.execute(
          { command: 'echo policy-deny' },
          makeContext('sess-auto-deny', { autoApproved: true })
        );
        expect(result.success).toBe(false);
        expect(result.metadata?.securityIntercepted).toBe(true);
        expect(result.metadata?.reason).toBe('security_analyzer_deny');
      } finally {
        analyzeSpy.mockRestore();
      }
    } finally {
      reg.dispose();
    }
  });
});

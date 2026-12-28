import { describe, expect, it } from 'bun:test';
import {
  hashMessage,
  resolveRouteDecision,
  shouldUseCodeMode,
  shouldUsePlanDrivenLoop,
} from '../../src/chat/manager/routing';

describe('resolveRouteDecision（#1619 统一路由决策）', () => {
  it('返回结构化决策字段，且既有布尔分流函数与决策字段一致', () => {
    for (const message of [
      '你好',
      '修复登录按钮的样式问题',
      '重构整个支付模块并补全集成测试与回滚方案',
    ]) {
      const decision = resolveRouteDecision(message);
      expect(['plan_driven', 'code_mode', 'standard']).toContain(decision.mode);
      expect(decision.reasons.length).toBeGreaterThan(0);
      expect(typeof decision.complexity).toBe('string');
      expect(typeof decision.dangerousTool).toBe('boolean');
      expect(decision.codeModeHash).toBe(hashMessage(message));
      expect(['coding', 'research', 'agent', 'general']).toContain(
        decision.taskCategory
      );
      expect(['chat', 'coding', 'agent']).toContain(decision.modelTaskType);
      expect(decision.reasons).toContain(
        `task_preset:${decision.taskCategory}`
      );
      expect(shouldUsePlanDrivenLoop(message)).toBe(
        decision.planDrivenEligible
      );
      expect(shouldUseCodeMode(message)).toBe(decision.codeModeHit);
    }
  });

  it('纯函数：同一输入结果一致', () => {
    const first = resolveRouteDecision('实现一个新的导出功能');
    const second = resolveRouteDecision('实现一个新的导出功能');
    expect(second).toEqual(first);
  });
});

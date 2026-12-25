/**
 * 互动动作前后端契约（2026-12-25，评估报告 P1-01/P1-02）。
 *
 * 回归点：
 * - 前端按钮 `praise/scold` 后端不存在 ⇒ 被归一成 `talk`，表扬/批评都变成对话；
 * - `compliment` 无 UI 入口；
 * - 返回未持久化的 `statChanges/affectionChange`，UI 展示成属性变化但真实属性不变。
 */
import { describe, expect, it } from 'bun:test';
import {
  InteractionManager,
  normalizeInteractionAction,
  rollWithSeed,
} from '@modules/buddy';
import type { Companion } from '@modules/buddy';
import { BUDDY_INTERACTIONS } from '../../../client/src/constants/ui';

const makeCompanion = (): Companion => {
  const { bones } = rollWithSeed('interaction-contract');
  return { ...bones, name: 'Contract', personality: 'calm', hatchedAt: 1 };
};

describe('互动动作前后端契约', () => {
  it('UI 动作清单每个动作都必须原样被后端接受（不静默退化为 talk）', () => {
    for (const action of BUDDY_INTERACTIONS) {
      expect(normalizeInteractionAction(action)).toBe(action);
    }
  });

  it('UI 提供对话与表扬入口，且后端动作集合一致', () => {
    expect(BUDDY_INTERACTIONS).toContain('talk');
    expect(BUDDY_INTERACTIONS).toContain('compliment');
    expect(BUDDY_INTERACTIONS).toContain('scold');
  });

  it('旧别名 praise 归一到 compliment', () => {
    expect(normalizeInteractionAction('praise')).toBe('compliment');
  });

  it('scold 是独立动作而非 talk', async () => {
    const result = await new InteractionManager().execute(
      makeCompanion(),
      'scold'
    );
    expect(result.action).toBe('scold');
    expect(result.response.length).toBeGreaterThan(0);
  });

  it('交互结果不包含未持久化的属性/好感字段', async () => {
    const result = (await new InteractionManager().execute(
      makeCompanion(),
      'pet'
    )) as unknown as Record<string, unknown>;
    expect('statChanges' in result).toBe(false);
    expect('affectionChange' in result).toBe(false);
  });
});

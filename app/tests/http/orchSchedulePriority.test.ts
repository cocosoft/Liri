// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B8（2026-12-06）：资源调度优先级来源判定（显式 opt-in）。
 *
 * 口径：显式 `priority` > workItem 存量 `priority`（仅 `useWorkItemPriority === true`）> 默认 0。
 * 不传 opt-in 时与既有 `priority || 0` 完全一致（零行为变更）。
 */
import { describe, expect, it } from 'bun:test';

import { decideSchedulePriority } from '../../src/infrastructure/http/handlers/orch-intelligence-handlers';

describe('decideSchedulePriority：优先级来源', () => {
  it('显式 priority ⇒ request（含显式 0，优先于 workItem）', () => {
    expect(decideSchedulePriority({ priority: 5 })).toEqual({
      priority: 5,
      source: 'request',
    });
    expect(
      decideSchedulePriority({
        priority: 0,
        useWorkItemPriority: true,
        workItemPriority: 9,
      })
    ).toEqual({ priority: 0, source: 'request' });
    expect(
      decideSchedulePriority({
        priority: 2,
        useWorkItemPriority: true,
        workItemPriority: 9,
      })
    ).toEqual({ priority: 2, source: 'request' });
  });

  it('未传 priority + opt-in + workItem 有存量 ⇒ work_item', () => {
    expect(
      decideSchedulePriority({
        useWorkItemPriority: true,
        workItemPriority: 3,
      })
    ).toEqual({ priority: 3, source: 'work_item' });
  });

  it('未传 priority 但未 opt-in ⇒ default 0（既有行为不变）', () => {
    expect(
      decideSchedulePriority({
        useWorkItemPriority: false,
        workItemPriority: 3,
      })
    ).toEqual({ priority: 0, source: 'default' });
  });

  it('opt-in 但 workItem 无存量 ⇒ default 0', () => {
    expect(decideSchedulePriority({ useWorkItemPriority: true })).toEqual({
      priority: 0,
      source: 'default',
    });
  });
});

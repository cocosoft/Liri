/**
 * 2026-12-06（R1-4）：压缩/摘要模型独立路由。
 *
 * 背景：真机 `session_mxaxhbevc6e723c708` 的 Tier3 摘要 5 次全部 60s 超时
 * （摘要与主模型同源）。本文件钉住：
 *  - 未配置 `summary` ⇒ 回退主模型（行为不变）；
 *  - 配置并解析成功 ⇒ 用独立模型；
 *  - 配置但解析为空 ⇒ 仍回退主模型（不拿空模型发请求）。
 */
import { describe, expect, it } from 'bun:test';

import {
  pickCompactionSummaryModel,
  pickCompactionSummaryRoute,
} from '../../src/context/compaction/CompactionOrchestrator';
import { ALL_TASK_TYPES, TASK_DEFINITIONS } from '../../src/ai/modelRouter';
import {
  ROUTE_TO_TASK,
  RouteKey,
} from '@openliri/infra/utils/aiContract/routes';

describe('pickCompactionSummaryModel：摘要模型选择', () => {
  it('未配置 summary ⇒ 回退主模型', () => {
    expect(
      pickCompactionSummaryModel({
        configured: undefined,
        routed: '',
        fallback: 'main-model',
      })
    ).toBe('main-model');
  });

  it('已配置且解析成功 ⇒ 使用独立摘要模型', () => {
    expect(
      pickCompactionSummaryModel({
        configured: 'summary-uuid',
        routed: 'fast-model',
        fallback: 'main-model',
      })
    ).toBe('fast-model');
  });

  it('已配置但解析为空（UUID 未预载等）⇒ 回退主模型', () => {
    expect(
      pickCompactionSummaryModel({
        configured: 'summary-uuid',
        routed: '',
        fallback: 'main-model',
      })
    ).toBe('main-model');
  });

  it('未配置 summary 且存在最近应答模型 ⇒ 使用 answered 路由', () => {
    expect(
      pickCompactionSummaryModel({
        configured: undefined,
        routed: '',
        answered: 'answered-model',
        fallback: 'main-model',
      })
    ).toBe('answered-model');
  });

  it('已配置 summary 时优先使用 summary 路由，不受 answered 影响', () => {
    expect(
      pickCompactionSummaryModel({
        configured: 'summary-uuid',
        routed: '',
        answered: 'answered-model',
        fallback: 'main-model',
      })
    ).toBe('main-model');
    expect(
      pickCompactionSummaryModel({
        configured: 'summary-uuid',
        routed: 'fast-model',
        answered: 'answered-model',
        fallback: 'main-model',
      })
    ).toBe('fast-model');
  });
});

describe('pickCompactionSummaryRoute：路由来源三态', () => {
  it('configured / answered / fallback 三态明确', () => {
    expect(
      pickCompactionSummaryRoute({
        configured: 'summary-uuid',
        routed: 'fast-model',
        fallback: 'main-model',
      })
    ).toEqual({ model: 'fast-model', source: 'configured' });
    expect(
      pickCompactionSummaryRoute({
        routed: '',
        answered: 'answered-model',
        fallback: 'main-model',
      })
    ).toEqual({ model: 'answered-model', source: 'answered' });
    expect(
      pickCompactionSummaryRoute({
        configured: 'summary-uuid',
        routed: '',
        answered: 'answered-model',
        fallback: 'main-model',
      })
    ).toEqual({ model: 'main-model', source: 'fallback' });
    expect(
      pickCompactionSummaryRoute({ routed: '', fallback: 'main-model' })
    ).toEqual({ model: 'main-model', source: 'fallback' });
  });
});

describe('summary 任务类型已接入任务分工', () => {
  it('任务定义与枚举包含 summary', () => {
    expect(ALL_TASK_TYPES).toContain('summary');
    expect(TASK_DEFINITIONS.some((t) => t.type === 'summary')).toBe(true);
  });

  it('RouteKey.SUMMARY 映射到 TaskType summary', () => {
    expect(RouteKey.SUMMARY).toBe('summary');
    expect(ROUTE_TO_TASK[RouteKey.SUMMARY]).toBe('summary');
  });
});

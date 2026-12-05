// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `resolveModelIdentifier` —— 模型标识（UUID / 名称）解析的**纯分支**锁。
 *
 * 背景（2026-12-06，真机 `session_mxaxhbevc6e723c708`）：审批续跑要按会话模型取客户端，
 * UUID 未解析时必须 fail-closed。这里只覆盖不依赖 DB 的分支；UUID 命中/未命中的行为由
 * 调用方（续跑 / HTTP 边界）的集成用例与真机回归兜底（本 repo 禁止 mock `@modules/ai`）。
 */
import { describe, expect, it } from 'bun:test';
import { resolveModelIdentifier } from '../../src/ai/models/resolveModelIdentifier';

describe('resolveModelIdentifier', () => {
  it('空输入 ⇒ 视为已解析、无模型（调用方保持既有"当前客户端"行为）', async () => {
    expect(await resolveModelIdentifier(undefined)).toEqual({
      isUuid: false,
      resolved: true,
    });
    expect(await resolveModelIdentifier(null)).toEqual({
      isUuid: false,
      resolved: true,
    });
    expect(await resolveModelIdentifier('   ')).toEqual({
      isUuid: false,
      resolved: true,
    });
  });

  it('非 UUID（已是模型名）⇒ 原样返回，零行为变化', async () => {
    expect(await resolveModelIdentifier('deepseek-v4-flash')).toEqual({
      model: 'deepseek-v4-flash',
      isUuid: false,
      resolved: true,
    });
    expect(await resolveModelIdentifier('  deepseek-v4-pro  ')).toEqual({
      model: 'deepseek-v4-pro',
      isUuid: false,
      resolved: true,
    });
  });
});

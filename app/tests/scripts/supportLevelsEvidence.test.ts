// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-19：支持等级台账的「浅层测试」判据守卫。
 *
 * `*Stub` / `*Config` 测试只验证配置解析或占位实现，不作为 `core` 的专属验证信号。
 */
import { describe, expect, test } from 'bun:test';

import {
  isShallowEvidenceTest,
  parseChannelCapabilities,
} from '../../scripts/gen-support-levels';

describe('gen-support-levels：浅层证据判定', () => {
  test('归一化后以 stub / config 结尾 ⇒ 浅层证据', () => {
    expect(isShallowEvidenceTest('signalstub')).toBe(true);
    expect(isShallowEvidenceTest('ircstub')).toBe(true);
    expect(isShallowEvidenceTest('nostrstub')).toBe(true);
    expect(isShallowEvidenceTest('whatsappconfig')).toBe(true);
    expect(isShallowEvidenceTest('facebookmessengerconfig')).toBe(true);
  });

  test('普通专属测试名不误判', () => {
    expect(isShallowEvidenceTest('signalbaseline')).toBe(false);
    expect(isShallowEvidenceTest('wechatingress')).toBe(false);
    expect(isShallowEvidenceTest('configlayers')).toBe(false);
    expect(isShallowEvidenceTest('notebook')).toBe(false);
  });
});

describe('gen-support-levels：通道能力解析', () => {
  test('解析 ChannelCapabilities 三项能力位', () => {
    const block = `
  directMessage: true,
  interactive: false,
  fileUpload: true,
  imageMessage: true,
`;
    expect(parseChannelCapabilities(block)).toEqual({
      interactive: false,
      fileUpload: true,
      imageMessage: true,
    });
  });

  test('缺少能力字段 ⇒ 抛错（不静默降级）', () => {
    expect(() =>
      parseChannelCapabilities('interactive: true, fileUpload: false')
    ).toThrow('缺少字段 imageMessage');
  });
});

// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-19：支持等级台账的「浅层测试」与能力解析判据守卫。
 *
 * `*Stub` / `*Config` 测试的文件名不再直接作为 `core` 证据；但直接 import 实现类/工厂的测试
 * 仍按「实现类导入」计入（如 `signalStub` / `ircStub`）。
 */
import { describe, expect, test } from 'bun:test';

import {
  isShallowEvidenceTest,
  parseChannelCapabilities,
  resolveEvidence,
  type TestFile,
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

describe('gen-support-levels：证据归属规则', () => {
  test('浅层文件名不直判；import 实现工厂仍计证据', () => {
    const tests: TestFile[] = [
      {
        rel: 'app/tests/channels/signalStub.test.ts',
        stemNorm: 'signalstub',
        imports: ['createsignalchannel'],
      },
      {
        rel: 'app/tests/channels/ircStub.test.ts',
        stemNorm: 'ircstub',
        imports: [],
      },
      {
        rel: 'app/tests/channels/whatsappConfig.test.ts',
        stemNorm: 'whatsappconfig',
        imports: ['validatewhatsappconfig'],
      },
    ];
    const ev = resolveEvidence(tests, ['signal', 'irc', 'whatsapp'], {
      channelDomain: true,
    });
    expect(ev.get('signal')).toEqual({
      rel: 'app/tests/channels/signalStub.test.ts',
      via: '实现类导入',
    });
    expect(ev.has('irc')).toBe(false);
    expect(ev.has('whatsapp')).toBe(false);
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

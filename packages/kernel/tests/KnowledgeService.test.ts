import { afterEach, describe, expect, it } from 'bun:test';

import { DIContainer } from '../src/core/di/DIContainer';
import {
  registerKnowledgeSpi,
  resolveKnowledge,
  type KnowledgeCompileOptionsDto,
} from '../src/core/spi/KnowledgeService';
import {
  markSpiRegistered,
  resetSpiRegistryForTest,
} from '../src/core/spi/wiringGuard';

describe('KnowledgeService SPI 转发', () => {
  afterEach(() => {
    resetSpiRegistryForTest();
  });

  it('runCompile 将 options 原样转发给已注册实现，未注册时保持空结果降级', async () => {
    const empty = await resolveKnowledge().runCompile({ force: true });
    expect(empty).toEqual({ compiled: 0, skipped: 0, errors: [] });

    resetSpiRegistryForTest();
    markSpiRegistered('aiAccess');
    const container = new DIContainer();
    const received: Array<KnowledgeCompileOptionsDto | undefined> = [];
    await registerKnowledgeSpi(container, {
      runCompile: async (options) => {
        received.push(options);
        return { compiled: 3, skipped: 1, errors: ['e1'] };
      },
      runLint: async () => ({ issues: [] }),
      buildDigest: async () => {},
    });

    const options = { force: false, model: 'm1', domain: 'd1' };
    const result = await resolveKnowledge().runCompile(options);

    expect(result).toEqual({ compiled: 3, skipped: 1, errors: ['e1'] });
    expect(received).toEqual([options]);
  });
});

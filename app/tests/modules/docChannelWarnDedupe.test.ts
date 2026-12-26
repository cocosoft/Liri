import { describe, expect, it, spyOn } from 'bun:test';
import { getLogger } from '@openliri/kernel/loggerFacade';
import {
  DocChannelHandler,
  resetDocChannelWarnState,
} from '../../../packages/office/src/office/doc/channel/DocChannelHandler';

describe('DocChannelHandler 未接线告警去重', () => {
  it('registerTools 同进程只 warn 一次，重复调用降级 debug', () => {
    resetDocChannelWarnState();
    const logger = getLogger('doc:channel');
    const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const handler = new DocChannelHandler();
      handler.registerTools();
      handler.registerTools();
      handler.registerTools();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      resetDocChannelWarnState();
    }
  });
});

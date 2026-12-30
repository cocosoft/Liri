/**
 * ModelRouter.resolveAsync 失败告警按 taskType 去重回归（issue #2611）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { getLogger } from '@openliri/infra/monitoring';
import { modelRouter } from '../../src/ai/modelRouter';

const logger = getLogger('ai:model-router');
const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

describe('ModelRouter.resolveAsync 告警去重（issue #2611）', () => {
  it('同一 taskType 多次失败只记录一次 warn', async () => {
    const resolveSpy = spyOn(modelRouter, 'resolve').mockReturnValue(
      '' as never
    );
    const tasksSpy = spyOn(modelRouter, 'readTasks').mockReturnValue(
      {} as never
    );
    const currentSpy = spyOn(modelRouter, 'readCurrentModel').mockReturnValue(
      ''
    );
    const warnSpy = spyOn(logger, 'warning').mockImplementation(() => {});
    restoreFns.push(
      () => resolveSpy.mockRestore(),
      () => tasksSpy.mockRestore(),
      () => currentSpy.mockRestore(),
      () => warnSpy.mockRestore()
    );
    await modelRouter.resolveAsync('embedding');
    await modelRouter.resolveAsync('embedding');
    const warnings = warnSpy.mock.calls.filter((args) =>
      String(args[0]).includes('所有路径均未解析到有效模型')
    );
    expect(warnings.length).toBe(1);
  });
});

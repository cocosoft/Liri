// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #760：用户显式任务配置（source=user）在 UUID 缓存未命中时，
 * resolveModelRoute 必须用 resolveAsync 走 DB 兜底，而不是绕过显式配置落到 SmartRouter。
 */
import { afterEach, beforeEach, describe, expect, test, spyOn } from 'bun:test';
import { RouteKey } from '@openliri/infra/utils/aiContract/routes';
import { ModelRouter } from '../../src/ai/modelRouter.js';
import { appModelConfigService } from '../../src/ai/models/AppModelConfigService.js';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl.js';
import { resolveModelRoute } from '../../src/ai/router/resolveModelRoute.js';

let smartCalled = false;
let restoreSpies: Array<() => void> = [];

beforeEach(() => {
  smartCalled = false;
  restoreSpies = [
    spyOn(appModelConfigService, 'initialize').mockResolvedValue(undefined),
    spyOn(appModelConfigService, 'getConfig').mockResolvedValue({
      appType: 'chat',
      model: 'uuid-explicit',
      source: 'user',
      updatedAt: 0,
    } as never),
    spyOn(coreAPIModule, 'getCoreAPI').mockImplementation(
      () =>
        ({
          getSmartRouter: () => ({
            resolve: async () => {
              smartCalled = true;
              return { model: 'deepseek-smart' };
            },
          }),
        }) as unknown as ReturnType<typeof coreAPIModule.getCoreAPI>
    ),
    spyOn(ModelRouter, 'getInstance').mockImplementation(
      () =>
        ({
          resolve: () => '',
          resolveAsync: async () => 'deepseek-explicit',
        }) as unknown as ModelRouter
    ),
  ].map((s) => () => s.mockRestore());
});

afterEach(() => {
  for (const restore of restoreSpies) restore();
  restoreSpies = [];
});

describe('resolveModelRoute 显式配置 UUID 异步解析（Issue #760）', () => {
  test('resolve 缓存 miss 时 resolveAsync DB 兜底命中显式配置，不调用 SmartRouter', async () => {
    const model = await resolveModelRoute(RouteKey.CHAT);
    expect(model).toBe('deepseek-explicit');
    expect(smartCalled).toBe(false);
  });
});

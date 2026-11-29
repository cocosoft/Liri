/**
 * 启动步骤上下文（S1，2026-11-29）
 *
 * 验收（方案 §5 S1）：非 critical 记录后继续 / critical 中止并上报。
 * 这是"唯一实现"的契约测试 —— 内联路径的 `wrapInit` 与管道路径的 `ctx.runStep`
 * 都走 `createBootStepContext`，此处锁死其失败语义。
 */
import { describe, expect, it, spyOn } from 'bun:test';

import type { Logger } from '@openliri/infra/monitoring';

import { createBootStepContext } from '../../src/bootstrap/bootContext.js';

function createFakeLogger(): {
  logger: Logger;
  errors: Array<[string, unknown]>;
  warnings: Array<[string, unknown]>;
} {
  const errors: Array<[string, unknown]> = [];
  const warnings: Array<[string, unknown]> = [];
  const logger = {
    error: (message: string, err?: unknown) => {
      errors.push([message, err]);
    },
    warning: (message: string, err?: unknown) => {
      warnings.push([message, err]);
    },
  } as unknown as Logger;
  return { logger, errors, warnings };
}

describe('createBootStepContext', () => {
  it('成功时透传返回值，且不记录失败', async () => {
    const { logger } = createFakeLogger();
    const ctx = createBootStepContext({ logger });

    await expect(ctx.runStep('ok', async () => 'value')).resolves.toBe('value');
    expect(ctx.failures).toEqual([]);
  });

  it('非 critical：记录后继续（返回 undefined，不抛，后续步骤仍执行）', async () => {
    const { logger, warnings } = createFakeLogger();
    const ctx = createBootStepContext({ logger });
    const ran: string[] = [];

    const result = await ctx.runStep(
      'Optional',
      async () => {
        throw new Error('boom');
      },
      { fallbackMsg: '使用静态路由' }
    );
    ran.push('after');

    expect(result).toBeUndefined();
    expect(ctx.failures).toEqual([
      { module: 'Optional', error: 'boom', critical: false },
    ]);
    expect(ran).toEqual(['after']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[0]).toBe(
      'Optional 初始化失败（非致命，使用静态路由）'
    );
  });

  it('critical：记录 critical=true、logger.error 上报并 process.exit(1)', async () => {
    const { logger, errors, warnings } = createFakeLogger();
    const ctx = createBootStepContext({ logger });
    const exitSpy = spyOn(process, 'exit').mockImplementation(((
      code?: number
    ) => {
      return undefined as never;
    }) as never);

    try {
      const result = await ctx.runStep(
        'Critical',
        async () => {
          throw new Error('fatal');
        },
        { critical: true }
      );

      expect(result).toBeUndefined();
      expect(ctx.failures).toEqual([
        { module: 'Critical', error: 'fatal', critical: true },
      ]);
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.[0]).toBe('关键模块 Critical 初始化失败，应用终止');
      // critical 分支不得再打"非致命"降级日志
      expect(warnings).toEqual([]);
    } finally {
      exitSpy.mockRestore();
    }
  });
});

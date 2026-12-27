/**
 * Issue #1639：ImageGenerateTool 的 n 必须校验为有限整数，
 * 1.5 / NaN 不得绕过范围检查进入生成流程。
 */
import { describe, it, expect } from 'bun:test';
import { ImageGenerateTool } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerateTool';

interface FakeRouterState {
  calls: number[];
}

async function withFakeRouter(
  run: (state: FakeRouterState) => Promise<void>
): Promise<void> {
  const originalRouter = (ImageGenerateTool as unknown as { router: unknown })
    .router;
  const state: FakeRouterState = { calls: [] };
  const fakeProvider = {
    name: 'fake-provider',
    type: 'openai',
    providerId: 'fake-provider',
    estimateCost: async () => ({
      estimatedUsd: 0,
      currency: 'USD',
      confidence: 'exact',
    }),
    generate: async () => ({
      success: false,
      data: [],
      error: 'fake-stop',
      durationMs: 0,
    }),
  };
  const fakeRouter = {
    getProviders: () => [fakeProvider],
    generate: async (params: { n?: number }) => {
      state.calls.push(params.n ?? 1);
      return {
        result: {
          success: false,
          data: [],
          error: 'fake-stop',
          durationMs: 0,
        },
        costBreakdown: [],
        totalCostUsd: 0,
        usedProvider: 'none',
      };
    },
  };
  (ImageGenerateTool as unknown as { router: unknown }).router = fakeRouter;
  try {
    await run(state);
  } finally {
    (ImageGenerateTool as unknown as { router: unknown }).router =
      originalRouter;
  }
}

describe('ImageGenerateTool n 数量校验（Issue #1639）', () => {
  it('n=1.5 与 n=NaN 被拒绝且不调用 router.generate', async () => {
    await withFakeRouter(async (state) => {
      const tool = new ImageGenerateTool();
      const r1 = await tool.execute({ prompt: 'cat', n: 1.5 }, {} as never);
      expect(r1.success).toBe(false);
      expect(r1.failureKind).toBe('tool_error');
      expect(String(r1.error)).toContain('n must be between');

      const r2 = await tool.execute(
        { prompt: 'cat', n: Number.NaN },
        {} as never
      );
      expect(r2.success).toBe(false);
      expect(r2.failureKind).toBe('tool_error');
      expect(String(r2.error)).toContain('n must be between');
      expect(state.calls).toHaveLength(0);
    });
  });

  it('负向对照：合法 n=2 与缺省 n=1 通过校验并进入 generate', async () => {
    await withFakeRouter(async (state) => {
      const tool = new ImageGenerateTool();
      const r1 = await tool.execute({ prompt: 'cat', n: 2 }, {} as never);
      expect(String(r1.error)).not.toContain('n must be between');

      const r2 = await tool.execute({ prompt: 'cat' }, {} as never);
      expect(String(r2.error)).not.toContain('n must be between');
      expect(state.calls).toEqual([2, 1]);
    });
  });
});

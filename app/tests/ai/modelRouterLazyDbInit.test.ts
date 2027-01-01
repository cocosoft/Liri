/**
 * Issue #2804：EmbeddingManager 在启动早期（ModelRouter DB 未就绪）调用
 * resolveModelRoute(RouteKey.EMBEDDING) 时，resolveAsync 必须自洽地先初始化 DB，
 * 不能返回空导致已配置的嵌入模型被静默降级为 local(Ollama)。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { modelRouter } from '../../src/ai/modelRouter';

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()!();
});

describe('ModelRouter.resolveAsync 懒初始化（#2804）', () => {
  it('DB 未就绪时先 await initFromDb 再解析任务模型', async () => {
    const internals = modelRouter as unknown as { _dbReady: boolean };
    const prevReady = internals._dbReady;
    internals._dbReady = false;
    const initSpy = spyOn(modelRouter, 'initFromDb').mockImplementation(
      async () => {
        internals._dbReady = true;
      }
    );
    const routerAny = modelRouter as unknown as {
      resolveAsyncCore: (task: string) => Promise<string>;
      assertToolCapability: (task: string, model: string) => void;
    };
    const coreSpy = spyOn(routerAny, 'resolveAsyncCore').mockResolvedValue(
      'BAAI/bge-m3'
    );
    const gateSpy = spyOn(routerAny, 'assertToolCapability').mockImplementation(
      () => {}
    );
    restores.push(
      () => initSpy.mockRestore(),
      () => coreSpy.mockRestore(),
      () => gateSpy.mockRestore(),
      () => {
        internals._dbReady = prevReady;
      }
    );

    const result = await modelRouter.resolveAsync('embedding');
    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(coreSpy).toHaveBeenCalledWith('embedding');
    expect(result).toBe('BAAI/bge-m3');
  });

  it('DB 已就绪时不重复 initFromDb', async () => {
    const internals = modelRouter as unknown as { _dbReady: boolean };
    const prevReady = internals._dbReady;
    internals._dbReady = true;
    const initSpy = spyOn(modelRouter, 'initFromDb').mockResolvedValue(
      undefined
    );
    const routerAny = modelRouter as unknown as {
      resolveAsyncCore: (task: string) => Promise<string>;
      assertToolCapability: (task: string, model: string) => void;
    };
    const coreSpy = spyOn(routerAny, 'resolveAsyncCore').mockResolvedValue(
      'BAAI/bge-m3'
    );
    const gateSpy = spyOn(routerAny, 'assertToolCapability').mockImplementation(
      () => {}
    );
    restores.push(
      () => initSpy.mockRestore(),
      () => coreSpy.mockRestore(),
      () => gateSpy.mockRestore(),
      () => {
        internals._dbReady = prevReady;
      }
    );
    const result = await modelRouter.resolveAsync('embedding');
    expect(initSpy).not.toHaveBeenCalled();
    expect(result).toBe('BAAI/bge-m3');
  });
});

/**
 * #2976：未配置独立 verifierModel 时，TAOR 验证器应共享主模型 callModel。
 */
import { describe, expect, it } from 'bun:test';
import {
  TAORLoop,
  createTAORLoopDeps,
  type TAORLoopConfig,
} from '@modules/query';

type LoopInternals = {
  deps: ReturnType<typeof createTAORLoopDeps>;
  runtime: {
    verifier: {
      callModel?: unknown;
    };
  };
  _initRunState: () => void;
};

describe('#2976 TAORLoop verifier callModel 回落', () => {
  it('未注入 verifierModel ⇒ 使用 deps.callModel 作为验证器模型', () => {
    const mainCallModel: ReturnType<typeof createTAORLoopDeps>['callModel'] =
      async function* () {
        yield { type: 'text', content: 'ok' };
      };
    const deps = createTAORLoopDeps({
      callModel: mainCallModel,
      executeTools: async () => [],
      persistMessages: async () => {},
    });
    const loop = new TAORLoop({} as never, {
      sessionId: 'verifier-fallback',
      enableVerifier: true,
    });
    const internals = loop as unknown as LoopInternals;
    internals.deps = deps;
    internals._initRunState();

    expect(internals.runtime.verifier.callModel).toBe(mainCallModel);
  });

  it('显式配置 verifierModel ⇒ 独立验证器模型优先', () => {
    const mainCallModel: ReturnType<typeof createTAORLoopDeps>['callModel'] =
      async function* () {
        yield { type: 'text', content: 'main' };
      };
    const verifierModel: NonNullable<TAORLoopConfig['verifierModel']> =
      async function* () {
        yield { content: 'verifier' };
      };
    const deps = createTAORLoopDeps({
      callModel: mainCallModel,
      executeTools: async () => [],
      persistMessages: async () => {},
    });
    const loop = new TAORLoop({} as never, {
      sessionId: 'verifier-dedicated',
      enableVerifier: true,
      verifierModel,
    });
    const internals = loop as unknown as LoopInternals;
    internals.deps = deps;
    internals._initRunState();

    expect(internals.runtime.verifier.callModel).toBe(verifierModel);
  });

  it('步骤级 fallback 不覆盖显式 verifierModel，缺省时可被验证器使用', () => {
    const explicitVerifier: NonNullable<TAORLoopConfig['verifierModel']> =
      async function* () {
        yield { content: 'explicit' };
      };
    const fallback: NonNullable<TAORLoopConfig['verifierModel']> =
      async function* () {
        yield { content: 'fallback' };
      };
    const withExplicit = new TAORLoop({} as never, {
      sessionId: 'verifier-explicit',
      verifierModel: explicitVerifier,
    });
    expect(withExplicit.setVerifierModelFallback(fallback)).toBe(false);

    const withoutExplicit = new TAORLoop({} as never, {
      sessionId: 'verifier-fallback',
    });
    expect(withoutExplicit.setVerifierModelFallback(fallback)).toBe(true);
    const internals = withoutExplicit as unknown as LoopInternals;
    internals._initRunState();
    expect(internals.runtime.verifier.callModel).toBe(fallback);
  });
});

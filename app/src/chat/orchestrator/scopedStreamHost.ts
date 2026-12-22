// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 流式执行作用域宿主包装（P1-3 生产接线，2026-12-22）。
 *
 * 每次 `streamMessage` 创建一个宿主代理：本次流执行的 `appendStreamEvent`
 * 自动携带 `executionScope`；会话被切换/续跑推进 epoch 后，旧流异步回调的提交
 * 由事件追加边界统一拒绝（`STALE_EXECUTION_COMMIT`）。
 */

import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import {
  activateExecutionScope,
  createScopedStreamAppender,
  deactivateExecutionScope,
  type SessionExecutionScope,
} from '../manager/sessionExecutionScope';

export interface ScopedStreamHost {
  host: ChatOrchestratorHost;
  dispose: () => void;
}

export function createScopedStreamHost(
  host: ChatOrchestratorHost,
  initialSessionId?: string
): ScopedStreamHost {
  const baseHost = host;
  let currentScope: SessionExecutionScope | null = null;
  const scopedAppend = createScopedStreamAppender(
    (sid, event, options) => baseHost.appendStreamEvent(sid, event, options),
    initialSessionId,
    (scope) => {
      currentScope = scope;
      activateExecutionScope(scope);
    }
  );
  const scopedHost = new Proxy(baseHost, {
    get(target, prop, receiver) {
      if (prop === 'appendStreamEvent') return scopedAppend;
      return Reflect.get(target, prop, receiver);
    },
  });
  return {
    host: scopedHost,
    dispose: () => {
      if (currentScope) deactivateExecutionScope(currentScope);
      currentScope = null;
    },
  };
}

export function withScopedStreamHost(
  host: ChatOrchestratorHost,
  initialSessionId?: string
): ChatOrchestratorHost {
  return createScopedStreamHost(host, initialSessionId).host;
}

/**
 * #2745：abort 入口只标记中止，不提前把 controller 从会话表删除。
 * 删除统一由流收尾 `_finalizeStreamMessage` 按同一实例完成，避免 finalize 期间
 * `isSessionStreaming` 误报空闲而与仍被持有的 mutex 不一致。
 */
import { describe, expect, it } from 'bun:test';
import { getMetricsService } from '@openliri/infra/monitoring';
import { abortSessionStream } from '../../../src/chat/manager/streamAbort.js';

describe('#2745 abortSessionStream 状态一致性', () => {
  it('中止幂等且不提前删除 controller', () => {
    const svc = getMetricsService();
    const beforeAbort =
      svc
        .getMetric('session_abort_total', { reason: 'system' })
        ?.get() ?? 0;
    const controller = new AbortController();
    const controllers = new Map<string, AbortController>([
      ['s-abort-state', controller],
    ]);
    let deleteCalls = 0;
    const host = {
      getAbortController: (sid: string) => controllers.get(sid),
      deleteAbortControllerIfSame: (sid: string, ac: AbortController) => {
        deleteCalls++;
        if (controllers.get(sid) === ac) controllers.delete(sid);
      },
    };

    abortSessionStream(host, 's-abort-state');
    abortSessionStream(host, 's-abort-state');

    expect(controller.signal.aborted).toBe(true);
    expect(deleteCalls).toBe(0);
    expect(controllers.get('s-abort-state')).toBe(controller);
    // 重复 abort 不重复计数
    expect(
      svc
        .getMetric('session_abort_total', { reason: 'system' })
        ?.get()
    ).toBe(beforeAbort + 1);
  });

  it('显式用户停止按 reason=user 计数，与系统中止分维', () => {
    const svc = getMetricsService();
    const beforeUser =
      svc.getMetric('session_abort_total', { reason: 'user' })?.get() ?? 0;
    const controller = new AbortController();
    const controllers = new Map<string, AbortController>([
      ['s-user-stop', controller],
    ]);
    const host = {
      getAbortController: (sid: string) => controllers.get(sid),
      deleteAbortControllerIfSame: () => {},
    };
    abortSessionStream(host, 's-user-stop', 'user');
    expect(controller.signal.aborted).toBe(true);
    expect(
      svc.getMetric('session_abort_total', { reason: 'user' })?.get()
    ).toBe(beforeUser + 1);
  });
});

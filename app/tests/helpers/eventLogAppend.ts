import type { TestEventLog } from './TestEventLog';
import type { LiriEvent } from '@modules/session/types/events';

/** 测试用内核 appendEventChecked 适配器：把事件包装到 legacy TestEventLog 以便断言。 */
export function appendEventCheckedFor(log: TestEventLog) {
  return async (_sessionId: string, event: LiriEvent) => {
    const r = await log.append(event);
    return { ok: r.ok, reason: r.reason, tailSeq: r.tailSeq };
  };
}


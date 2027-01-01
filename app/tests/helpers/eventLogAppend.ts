import type { TestEventLog as EventLogStorage } from './TestEventLog';
import type { LiriEvent } from '@modules/session/types/events';

/** 测试用内核 appendEventChecked 适配器：把事件包装到 legacy EventLogStorage 以便断言。 */
export function appendEventCheckedFor(log: EventLogStorage) {
  return async (_sessionId: string, event: LiriEvent) => {
    const r = await log.append(event);
    return { ok: r.ok, reason: r.reason, tailSeq: r.tailSeq };
  };
}

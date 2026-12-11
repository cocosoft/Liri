// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * messageProjection —— 消息投影总线（S0，2026-12-11）
 *
 * **来源**：`dev_docs/loop/循环体系简化与对标方案-20261211.md` §3 S0「循环内落盘直调清零」。
 *
 * **问题**：`addAndPersistMessage` / `updateMessageBlocks` 在循环路径上被 7 处直调
 * （`ReActToolLoop` ×2 / `toolOrderPersist` / `toolResultPostProcess` / `streamFinalize` /
 * `StreamPipeline` / `sendMessageFlow`），写盘时机与字段来源散落 ⇒ 同 id 多行、字段倒退。
 *
 * **做法**：循环体只 `emit(event)`；本总线按登记顺序分发给订阅者，唯一订阅者是
 * `ChatMessagePersistence`（复用已收敛的 `buildUnifiedMessage` 唯一构造点写盘）。
 *
 * **不是第二套写盘实现（实现唯一性）**：总线**不碰存储**，只做"事件 → 订阅者"投递与
 * `flush` 屏障；事件载荷就是投影所需的**消息对象 / blocks** 本身，不另造数据结构。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type { Message } from '@modules/session/types/message.js';

const logger = getLogger('chat:messageProjection');

/**
 * 消息投影事件（循环体 → 投影写入器的**唯一**通道）。
 *
 * - `message/append`：一条消息的投影状态（新建或按 id 覆盖）。写盘入口唯一 =
 *   `ChatMessagePersistence.addAndPersistMessage`（内含同 id 幂等闸门、事件溯源、限额改写）。
 * - `message/blocks`：按 id 回写终态 blocks（含正文），入口唯一 =
 *   `ChatMessagePersistence.updateMessageBlocks`（内含载荷签名幂等与折叠）。
 */
export type MessageProjectionEvent =
  | { type: 'message/append'; sessionId: string; message: Message }
  | {
      type: 'message/blocks';
      sessionId: string;
      messageId: string;
      blocks: Array<Record<string, unknown>>;
      text?: string;
    };

/** 投影订阅者：消费事件并写盘（同步抛错与 Promise 拒绝都由总线统一记录，不上抛调用方） */
export type MessageProjectionSubscriber = (
  event: MessageProjectionEvent
) => void | Promise<void>;

/**
 * 消息投影总线。
 *
 * **投递语义**：`emit` 同步开始分发（与逐处直调写盘的相对时序一致），返回
 * "本次投递全部订阅者完成"的 Promise；调用方需要保证顺序时 `await` 它，或走 `flush()`。
 *
 * **失败语义**：订阅者抛错/拒绝 ⇒ 记录（`handleError`），**不向调用方上抛**——与改造前
 * fire-and-forget 的 `addAndPersistMessage` 一致（落盘失败不阻断对话主流程）。
 */
export class MessageProjectionBus {
  private readonly subscribers: MessageProjectionSubscriber[] = [];
  /** 在飞投递（`flush` 屏障消费；完成后自动移除，避免内存泄漏） */
  private readonly inFlight = new Set<Promise<void>>();

  /** 登记订阅者；返回取消登记函数（测试/热重载用） */
  subscribe(subscriber: MessageProjectionSubscriber): () => void {
    this.subscribers.push(subscriber);
    return () => {
      const index = this.subscribers.indexOf(subscriber);
      if (index >= 0) this.subscribers.splice(index, 1);
    };
  }

  /** 在飞投递数（读数用：0 = 无待写盘投影） */
  get pendingCount(): number {
    return this.inFlight.size;
  }

  /**
   * 投递一条投影事件。
   *
   * **顺序**：多订阅者按登记顺序**串行**（前一个写完才轮到下一个），避免未来新增订阅者
   * 与写盘并发交错、把磁盘顺序打乱。
   * **丢失**：不 await 也不会丢——写入 Promise 由 `inFlight` 持有，`flush()` 可作屏障。
   */
  emit(event: MessageProjectionEvent): Promise<void> {
    if (this.subscribers.length === 0) {
      // 无订阅者 = 装配漏接（投影事件将静默丢失）⇒ 必须可见，不能当成"没事发生"
      logger.warn('messageProjection 无订阅者，投影事件未被消费', {
        type: event.type,
        sessionId: event.sessionId,
      });
      return Promise.resolve();
    }
    let chain: Promise<void> = Promise.resolve();
    for (const subscriber of this.subscribers) {
      // 单个订阅者失败不阻断后续订阅者（落盘失败不得连带丢掉其它消费者）
      chain = chain.then(async () => {
        try {
          await subscriber(event);
        } catch (err) {
          this.recordFailure(event, err);
        }
      });
    }
    this.inFlight.add(chain);
    void chain.finally(() => this.inFlight.delete(chain));
    return chain;
  }

  /**
   * 屏障：等待当前及此前投递的投影全部写盘完成。
   *
   * 循环内"先落声明、再落工具结果"的顺序依赖此屏障（取代原先对 fire-and-forget
   * 写盘的隐式时序假设）。
   */
  async flush(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all([...this.inFlight]);
    }
  }

  /** CS03-002：失败不静默（订阅者通常已自记日志，这里保底留痕，且**不上抛调用方**） */
  private recordFailure(event: MessageProjectionEvent, err: unknown): void {
    handleError(err, {
      module: 'chat:messageProjection',
      action: `write:${event.type}`,
      context: { sessionId: event.sessionId },
    }).catch(() => {});
  }
}

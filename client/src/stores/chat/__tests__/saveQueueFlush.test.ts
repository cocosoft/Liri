/**
 * P2-7（2026-12-20）：SaveQueue.flush 必须等待在途 flush 完成，再保证最新 pending 落盘。
 *
 * 回归：原实现 `_doFlush` 在 `_isFlushing` 时直接 return ⇒ `flush()` 在首个中间态 PUT
 * 仍在途时即 resolve，调用方以为已落盘；且旧中间态可能晚于最终状态覆盖。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ updateMessageBlocks: vi.fn() }));

vi.mock("@/services/chatService", () => ({
  chatService: { updateMessageBlocks: mocks.updateMessageBlocks },
}));

import { SaveQueue } from "../chat-history.slice";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function blocksOf(content: string) {
  return [{ id: "b1", type: "text", content }] as never;
}

describe("P2-7：SaveQueue.flush 等待在途 flush", () => {
  beforeEach(() => {
    mocks.updateMessageBlocks.mockReset();
  });

  it("在途 PUT 未完成时 flush 不提前 resolve，且最终状态在旧 PUT 之后落盘", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const order: string[] = [];
    mocks.updateMessageBlocks.mockImplementation(
      async (
        _sid: string,
        _mid: string,
        blocks: Array<{ content?: string }>,
      ) => {
        const tag = blocks?.[0]?.content ?? "";
        order.push(`start:${tag}`);
        await (tag === "old" ? first.promise : second.promise);
        order.push(`end:${tag}`);
      },
    );

    const q = new SaveQueue(60_000);
    q.enqueue("s1", "m1", blocksOf("old"), true);
    expect(order).toContain("start:old");

    q.enqueue("s1", "m1", blocksOf("new"), true);
    let flushed = false;
    const flushPromise = q.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);

    first.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toContain("start:new");
    expect(flushed).toBe(false);

    second.resolve();
    await flushPromise;
    expect(flushed).toBe(true);
    expect(order).toEqual(["start:old", "end:old", "start:new", "end:new"]);
  });

  it("无效 pending 不会让 flush 死循环，且不会卡死后续落盘", async () => {
    const q = new SaveQueue(60_000);
    // 缺 sessionId：旧实现的条件分支同步结束 ⇒ _flushPromise 变成已结算但非空的残留值
    q.enqueue("", "m1", blocksOf("bad"), true);
    await q.flush();
    expect(mocks.updateMessageBlocks).not.toHaveBeenCalled();
    expect(q.hasPending).toBe(false);

    q.enqueue("s1", "m1", blocksOf("ok"), true);
    await q.flush();
    expect(mocks.updateMessageBlocks).toHaveBeenCalledTimes(1);
  });

  it("此前坏掉的 flush 不应阻塞后续链式 flush", async () => {
    const q = new SaveQueue(60_000);
    q.enqueue("", "m1", blocksOf("bad"), true);
    q.enqueue("", "m1", blocksOf("bad2"), true);
    await Promise.race([
      q.flush(),
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error("flush hang")), 300),
      ),
    ]);
    expect(q.hasPending).toBe(false);
    expect(mocks.updateMessageBlocks).not.toHaveBeenCalled();
  });
});

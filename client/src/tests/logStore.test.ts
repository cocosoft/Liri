import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const STORAGE_KEY = "liri-frontend-logs";

async function loadStore() {
  vi.resetModules();
  return (await import("../utils/logStore")).logStore;
}

describe("logStore 前端日志存储", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("写入前脱敏并归一化 Error/循环引用/BigInt", async () => {
    const store = await loadStore();
    const error = new Error("boom");
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;

    store.add("info", "test:module", "request failed token: secret123", {
      error,
      circular,
      big: 10n,
    });
    store.flush();

    const entry = store.getAll()[0];
    expect(entry.message).not.toContain("secret123");
    expect(entry.message).toContain("***REDACTED***");
    const data = entry.data as Record<string, unknown>;
    const normalizedError = data.error as Record<string, unknown>;
    expect(normalizedError.name).toBe("Error");
    expect(normalizedError.message).toBe("boom");
    expect(typeof normalizedError.stack).toBe("string");
    const normalizedCircular = data.circular as Record<string, unknown>;
    expect(normalizedCircular.self).toBe("[Circular]");
    expect(data.big).toBe("10");
  });

  it("批量防抖落盘并限制条数/字节上限", async () => {
    const store = await loadStore();
    store.add("info", "test:batch", "first");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

    vi.advanceTimersByTime(300);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]")).toHaveLength(
      1,
    );

    store.clear();
    for (let i = 0; i < 505; i++) {
      store.add("info", "test:cap", `line-${i}`);
    }
    store.flush();
    expect(store.count()).toBeLessThanOrEqual(500);
    expect(store.count()).toBeGreaterThan(0);

    store.clear();
    store.add("info", "test:bytes", "big-1", {
      payload: "x".repeat(400 * 1024),
    });
    store.add("info", "test:bytes", "big-2", {
      payload: "y".repeat(400 * 1024),
    });
    store.flush();
    const persisted = localStorage.getItem(STORAGE_KEY) ?? "";
    expect(persisted.length).toBeLessThan(600 * 1024);
    expect(store.count()).toBe(1);
    expect(store.getAll()[0].message).toBe("big-2");
  });

  it("订阅变更通知，clear 重置计数", async () => {
    const store = await loadStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.add("warn", "test:sub", "warn-1");
    store.flush();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.countByLevel("warn")).toBe(1);
    expect(store.getSnapshot()).toBe(store.getSnapshot());

    store.clear();
    expect(store.count()).toBe(0);
    expect(store.countByLevel("warn")).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("只读 query/getAll/getSnapshot 不改变快照引用（useSyncExternalStore 稳定）", async () => {
    const store = await loadStore();
    store.add("info", "test:stable", "stable-log");
    store.flush();

    const snapshot = store.getSnapshot();
    expect(store.query({ search: "stable" }).total).toBe(1);
    expect(store.getSnapshot()).toBe(snapshot);
    const all = store.getAll();
    expect(all).toHaveLength(1);
    expect(all).not.toBe(snapshot);
    expect(store.getSnapshot()).toBe(snapshot);
    expect(store.countByLevel("info")).toBe(1);
    expect(store.getSnapshot()).toBe(snapshot);
  });

  it("query 支持按时间戳范围过滤（闭区间）", async () => {
    const store = await loadStore();
    vi.setSystemTime(new Date("2026-12-27T10:00:00.000Z"));
    store.add("info", "test:range", "early");
    vi.setSystemTime(new Date("2026-12-27T11:00:00.000Z"));
    store.add("info", "test:range", "mid");
    vi.setSystemTime(new Date("2026-12-27T12:00:00.000Z"));
    store.add("info", "test:range", "late");

    const midOnly = store.query({
      startTime: Date.parse("2026-12-27T10:30:00.000Z"),
      endTime: Date.parse("2026-12-27T11:30:00.000Z"),
    });
    expect(midOnly.total).toBe(1);
    expect(midOnly.logs[0]?.message).toBe("mid");

    expect(
      store.query({ startTime: Date.parse("2026-12-27T11:00:00.000Z") }).total,
    ).toBe(2);
    expect(
      store.query({ endTime: Date.parse("2026-12-27T10:00:00.000Z") }).total,
    ).toBe(1);
  });

  it("localStorage 写入失败时暴露 persistError", async () => {
    const store = await loadStore();
    const spy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota exceeded");
      });

    store.add("error", "test:fail", "will-fail-persist");
    store.flush();

    expect(store.getPersistError()).toContain("quota exceeded");
    spy.mockRestore();
  });
});

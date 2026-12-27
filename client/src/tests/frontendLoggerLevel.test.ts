import { afterEach, describe, expect, it, vi } from "vitest";

describe("前端 Logger 日志级别配置", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("非法 VITE_LOG_LEVEL 回退默认级别而不是抑制全部日志", async () => {
    vi.stubEnv("VITE_LOG_LEVEL", "verbose");
    vi.resetModules();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const { createLogger } = await import("../utils/logger");
    const { logStore } = await import("../utils/logStore");
    logStore.clear();

    createLogger("test:level").info("hello-invalid-level");

    expect(infoSpy).toHaveBeenCalledWith(
      "[test:level]",
      "hello-invalid-level",
      "",
    );
    logStore.clear();
  });

  it("WARNING 别名与大小写归一化为 warn 并过滤 info", async () => {
    vi.stubEnv("VITE_LOG_LEVEL", "WARNING");
    vi.resetModules();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { createLogger } = await import("../utils/logger");
    const logger = createLogger("test:level-alias");

    logger.info("should-be-filtered");
    logger.warn("should-be-kept");

    expect(infoSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      "[test:level-alias]",
      "should-be-kept",
      "",
    );
  });
});

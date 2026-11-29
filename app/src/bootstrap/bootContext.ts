/**
 * 启动步骤上下文（S1，2026-11-29）
 *
 * 上位方案：`.trae/specs/boot-pipeline-switch-plan.md` §4.3 **P2** —— 把
 * `main.ts#wrapInit` + 局部 `initFailures` 收敛为**唯一实现**，供两条调度路径共用：
 * - 内联路径（当前）：`main.ts` 的 `wrapInit` 是它的**薄封装**；
 * - 管道路径（S4）：`BootPipeline.execute()` 把它装进 `BootContext.failures` / `ctx.runStep`。
 *
 * 语义与 `wrapInit` 逐项一致（S1 不改行为）：
 * - 失败 → 记入 `failures`（`{ module, error, critical }`）；
 * - `critical` → `logger.error` + `process.exit(1)`（应用终止）；
 * - 非 `critical` → `logger.warning`（含可选 `fallbackMsg`），调用方继续。
 */
/** 步骤上下文只用到 `error` / `warning` 两面 ⇒ 按结构取型（infra `Logger` 与 kernel `ILogger` 都满足） */
export interface BootStepLogger {
  error(message: string, meta?: unknown): void;
  warning(message: string, meta?: unknown): void;
}

/** 单步失败记录（`critical` 供 S2 的"阶段失败中止"判定使用） */
export interface BootStepFailure {
  module: string;
  error: string;
  critical: boolean;
}

/** 单步执行选项（与 `main.ts#wrapInit` 的 `opts` 同形） */
export interface BootStepOptions {
  /** 失败即终止进程（默认 false） */
  critical?: boolean;
  /** 非致命失败时的降级说明，拼进 warning 文本 */
  fallbackMsg?: string;
}

/** 步骤上下文：失败清单 + 单步执行器 */
export interface BootStepContext {
  /** 累积的失败（启动末尾统一汇总报告） */
  readonly failures: BootStepFailure[];
  /** 执行一步；失败按 `critical` 语义处理，非致命返回 `undefined` */
  runStep<T>(
    name: string,
    fn: () => Promise<T>,
    opts?: BootStepOptions
  ): Promise<T | undefined>;
}

/**
 * 构造步骤上下文。
 *
 * `logger` 由调用方注入（`main.ts` 传自己的 `main` logger，以保持既有日志 module 名）。
 * 返回的 `runStep` 是**闭包**（不依赖 `this`）⇒ 可直接作为方法值传递。
 */
export function createBootStepContext(options: {
  logger: BootStepLogger;
}): BootStepContext {
  const { logger } = options;
  const failures: BootStepFailure[] = [];

  async function runStep<T>(
    name: string,
    fn: () => Promise<T>,
    opts?: BootStepOptions
  ): Promise<T | undefined> {
    try {
      return await fn();
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      failures.push({
        module: name,
        error: errMsg,
        critical: opts?.critical === true,
      });
      if (opts?.critical) {
        logger.error(`关键模块 ${name} 初始化失败，应用终止`, e as Error);
        process.exit(1);
      } else {
        logger.warning(
          `${name} 初始化失败（非致命${opts?.fallbackMsg ? `，${opts.fallbackMsg}` : ''}）`,
          e as Error
        );
      }
      return undefined;
    }
  }

  return { failures, runStep };
}

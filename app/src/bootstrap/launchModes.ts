/**
 * 启动模式注册表（S3，2026-11-29）
 *
 * 上位方案：`.trae/specs/boot-pipeline-switch-plan.md` §4.2 **P1** —— 让 `BootPipeline`
 * 的 Phase 7 能分发到各模式启动器，而**不反向依赖** `main.ts`：
 * - `main.ts` 在 `launch()` 开头注册 5 个启动器（`launchREPL` / `launchMCPServer` /
 *   `launchDaemon` / `launchTest` / `launchHealthcheck`，原样传入，不做包装语义）；
 * - Phase 7 只做查表分发；**缺注册 ⇒ 抛错**（fail-closed），不静默回退 REPL
 *   —— 现有 `switch` 的 `default:` 会静默按 REPL 启动，属误导。
 *
 * 放在 `bootstrap/` **根**而非 `pipeline/` 子目录：`main.ts` 需直接引用它，
 * 而 R03-002（模块出口单一）禁止入口从模块子目录直连。
 */
import type { BootContext } from './pipeline/BootPipeline';

/** Phase 7 分发时传给启动器的上下文（= 管道上下文） */
export type LaunchModeContext = BootContext;

/** 模式启动器：`launchDaemon` 这类永不返回的实现也符合此签名 */
export type LaunchModeHandler = (
  ctx: LaunchModeContext
) => Promise<void> | void;

/** 模式 → 启动器（键与 `BootContext['mode']` 同域，实际启动路径只用到 5 个） */
const registry = new Map<LaunchModeContext['mode'], LaunchModeHandler>();

/** 注册（同一模式重复注册以最后一次为准 —— `launch()` 每进程只执行一次） */
export function registerLaunchMode(
  mode: LaunchModeContext['mode'],
  handler: LaunchModeHandler
): void {
  registry.set(mode, handler);
}

/** 查询已注册的启动器（未注册返回 `undefined`，由调用方决定 fail-closed） */
export function resolveLaunchMode(
  mode: LaunchModeContext['mode']
): LaunchModeHandler | undefined {
  return registry.get(mode);
}

/** 清空注册表（**仅测试用**：用例间隔离） */
export function resetLaunchModes(): void {
  registry.clear();
}

/**
 * Phase 7 分发：查表并执行启动器。
 *
 * @throws 模式未注册 ⇒ 抛错点名（fail-closed，不静默回退）
 */
export async function dispatchLaunchMode(
  ctx: LaunchModeContext
): Promise<void> {
  const handler = resolveLaunchMode(ctx.mode);
  if (!handler) {
    throw new Error(
      `未注册的启动模式: ${ctx.mode}（Phase 7 fail-closed，不做静默回退 REPL）`
    );
  }
  await handler(ctx);
}

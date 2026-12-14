/**
 * T1 启动管道（S4，2026-11-29）
 *
 * 上位方案：`.trae/specs/boot-pipeline-switch-plan.md` §4.4 —— 双轨开关
 * `LIRI_BOOT_PIPELINE=1` 时，`launch()` 的 **T1**（模块系统启动 + 领域步骤）改由
 * `BootPipeline` 调度；否则走原有内联顺序。
 *
 * **核心约束（方案 §4.4）**：两轨共用**同一组实现**，差别只在"谁调度" ——
 * - `bootstrapModuleSystem()`：DIContainer 启动（含入口注入的 env 初始化 / SPI / VFS 回调），
 *   内联路径与管道路径都调用它；
 * - 领域步骤 = S0 抽出的 `bootstrap/*Steps` 命名函数，管道路径把它们放进 Phase 5 的**一个**
 *   handler（顺序与 `launch()` 内联路径逐行一致），失败经 `ctx.runStep` 记入 `ctx.failures`。
 *
 * **边界（如实）**：
 * - T2 模式分发与 T3 收尾**仍留在 `launch()`**（两轨一致）：Phase 7 的查表分发（S3）目前只服务
 *   `benchmark-startup` 轨道；把 T2/T3 一起搬进管道要连带搬运 `reportBootCompletion` 与
 *   各模式的专属语义（`--http-only` 分支、DAEMON 永久挂起），属 S6 观察期后的裁定范围。
 * - 本文件只注册 `di:startup` 与 `domain:t1-steps` 两个 handler ⇒ 其余阶段为空操作；
 *   不复用全局单例 `bootPipeline`（避免与 benchmark 轨道的注册相互污染）。
 */
import type { Logger } from '@openliri/infra/monitoring';
import {
  profileCheckpoint,
  profilePhaseEnd,
} from '@openliri/infra/performance/StartupProfiler';

import type { BootStepFailure } from './bootContext';
import type { BootStepRunner } from './bootStepTypes';
import { startPdcaPreheat } from './pdcaPreheatStep';
import {
  awaitCriticalPrefetches,
  startAcpModuleBridge,
  startEnvironmentProfileProbe,
} from './prefetchSteps';
import { initializeAgentRuntime } from './agentRuntimeSteps';
import {
  injectTrustedWorkspaces,
  loadModelRegistry,
  startLocalModelProviders,
} from './modelRuntimeSteps';
import { initializeNotifications } from './notificationSteps';
import {
  hydrateContextStore,
  initializeObservability,
} from './observabilitySteps';
import { BootPhase } from './pipeline/BootPhase';
import { BootPipeline, type BootContext } from './pipeline/BootPipeline';
import { initializeSmartRouter, type DefaultTiers } from './smartRouterStep';

/** DIContainer 启动所需的模式信息（`LaunchOptions` 的子集，避免反向依赖 main.ts） */
export interface ModuleSystemOptions {
  mode: BootContext['mode'];
  args?: string[];
  debug?: boolean;
  verbose?: boolean;
}

/** 管道 T1 的依赖（logger 由 `main.ts` 注入 ⇒ 日志 module 仍为 `main`） */
export interface T1PipelineOptions extends ModuleSystemOptions {
  logger: Logger;
  /** `main.ts#resolveDefaultTiersFromDb`（DB 派生的 SmartRouter 档位默认值） */
  resolveDefaultTiers: () => Promise<DefaultTiers>;
}

/** 管道 T1 的执行结果 */
export interface T1PipelineResult {
  /** 是否无 critical 阶段失败 */
  success: boolean;
  /** 步骤失败清单（供 T3 的启动完成汇总，与内联路径 `initFailures` 同形） */
  failures: BootStepFailure[];
}

/** 双轨开关：`LIRI_BOOT_PIPELINE=1` ⇒ T1 走管道（默认关，回滚 = 关开关） */
export function shouldUseBootPipeline(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.LIRI_BOOT_PIPELINE === '1';
}

/**
 * 模块系统启动（内联路径与管道路径的**唯一实现**）。
 *
 * 与 `main.ts` 原内联调用逐项同构：环境初始化 / SPI 装配 / VFS 挂载三个回调都**惰性导入**
 * （保持启动时序，避免顶层 import 把 `entrypoints/init` 提前拉进模块图）。
 */
export async function bootstrapModuleSystem(
  options: ModuleSystemOptions
): Promise<void> {
  const { getDIContainer } = await import('@openliri/kernel');
  const { moduleRegistry } = await import('../modules/ModuleRegistry');
  // PR-1（A1）：entry 层在模块注册前注入 modules 启停配置（与管道路径共用同一提取 helper；
  // 非法配置在此 fail-fast；`init()` 内仍保留原有 loadStartupConfig 调用，仅多一次只读解析）
  const { loadStartupConfig, extractModuleEnablementConfig } =
    await import('./StartupYamlLoader');
  moduleRegistry.configureModuleEnablement(
    extractModuleEnablementConfig(loadStartupConfig())
  );
  await getDIContainer().bootstrap(moduleRegistry, {
    mode: options.mode,
    args: options.args,
    debug: options.debug,
    verbose: options.verbose,
    // 2026-09-30（D-127，`R00-003` ⑤）：环境初始化回调**由入口注入**（惰性）
    initializeEnvironment: async () => {
      const { init } = await import('../entrypoints/init');
      await init();
    },
    // 2026-09-30（D-128，`R00-003` ②）：SPI 实现**由入口推送注册**（惰性）
    registerSpis: async (container) => {
      const { registerAllSpis } = await import('../entrypoints/spiWiring');
      await registerAllSpis(container);
      // AI-VFS 只读试点（2026-10-08）：组合根装配内置挂载点（`dev_docs://`）
      const { registerVfsMounts } = await import('../entrypoints/vfsWiring');
      await registerVfsMounts();
    },
  });
}

/**
 * 构造"只负责 T1"的管道实例（便于单测直接检查注册项）。
 *
 * - Phase 4 `di:startup`：**critical** —— 模块系统起不来就没有后续可言（与内联路径
 *   "bootstrap 抛错即中止启动"同义）；
 * - Phase 5 `domain:t1-steps`：非 critical —— 内部每一步都经 `ctx.runStep` 记录失败后继续
 *   （与 `wrapInit` 的非致命语义一致）。
 */
export function createT1Pipeline(options: T1PipelineOptions): BootPipeline {
  const pipeline = new BootPipeline();
  const { logger, resolveDefaultTiers } = options;

  pipeline.register({
    id: 'di:startup',
    phase: BootPhase.DI_STARTUP,
    critical: true,
    handler: async (ctx: BootContext) => {
      await bootstrapModuleSystem(ctx);
    },
    priority: 0,
    description: 'DIContainer 启动 — 服务注册 → 依赖解析 → 自动装配',
  });

  pipeline.register({
    id: 'domain:t1-steps',
    phase: BootPhase.DOMAIN_INIT,
    handler: async (ctx: BootContext) => {
      // `ctx.runStep` 与内联路径的 `wrapInit` 是同一实现（`bootstrap/bootContext.ts`）
      const run: BootStepRunner = async (module, fn, opts) => {
        await ctx.runStep(module, fn, opts);
      };
      const stepDeps = { logger, run };

      // ⚠️ 顺序必须与 `main.ts` 内联路径逐行一致（见 `launch()` 的 T1 段）

      // OTel 观测系统 + Trace 引擎 + LLM 调用跟踪器
      await initializeObservability(stepDeps);

      // T1 的"模块初始化"性能段到此为止（与内联路径同一打点位置）
      profilePhaseEnd('T1_module_init');
      profileCheckpoint('module_init_end');

      // Phase 2.7: 从 JSONL 恢复 ContextStore 持久化数据（失败不阻塞启动）
      hydrateContextStore();

      // T1.2: `LIRI_TRUSTED_WORKSPACE` → `permission.trustedWorkspaces`
      injectTrustedWorkspaces();

      // T1.25: 加载模型配置（DB 优先，空库回退 YAML）
      await loadModelRegistry(stepDeps);

      // T1.25.1–3: llama.cpp / Ollama / 官方价格同步（均非阻塞）
      startLocalModelProviders(stepDeps);

      // T1.26: 通知持久化 + 预算档位告警端口 + 主动消息运行时
      await initializeNotifications(stepDeps);

      // T1.5: 等待关键预读取完成
      await awaitCriticalPrefetches();

      // T1.75: 初始化 ACP 模块桥接（非阻塞，失败不影响主流程）
      startAcpModuleBridge(stepDeps);
      // T1.76: 环境能力探测（非阻塞；结果注入系统提示）
      startEnvironmentProfileProbe(stepDeps);

      // T1.8: 初始化 SmartRouter 智能路由
      await initializeSmartRouter({ ...stepDeps, resolveDefaultTiers });

      // Phase 3 + 自主执行运行时：连接校验 → SelfWake → AlwaysOn → 启动恢复
      // → 目标续接 → 计划续跑（顺序不可换）
      await initializeAgentRuntime(stepDeps);

      // PDCA：检查点迁移 / 启动扫描 / 审批过期收口 / 留存清理（必须在模式分发之前）
      startPdcaPreheat(stepDeps);
    },
    priority: 0,
    description: 'T1 领域步骤（与 launch() 内联顺序一致）',
  });

  return pipeline;
}

/**
 * 通过管道执行 T1。
 *
 * @returns `{ success, failures }`：`success=false` 表示关键阶段失败（调用方沿用
 *          内联路径的"启动中止"语义）；`failures` 供启动完成汇总。
 */
export async function runT1ViaPipeline(
  options: T1PipelineOptions
): Promise<T1PipelineResult> {
  const pipeline = createT1Pipeline(options);
  const result = await pipeline.execute({
    mode: options.mode,
    args: options.args,
    debug: options.debug,
    verbose: options.verbose,
  });
  return { success: result.success, failures: result.ctx.failures };
}

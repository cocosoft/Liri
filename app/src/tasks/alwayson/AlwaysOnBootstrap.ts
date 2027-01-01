/**
 * AlwaysOn 启动接线（U-02，2026-10-20 最小可用自主执行 v1）。
 *
 * 只做三件事：**注册项目 → 注入 4 阶段实现 → 打开门控并启动**。
 * 开关关闭时**零副作用**（不注册、不 start），与接线前逐字一致。
 */
import { existsSync } from 'node:fs';
import { AlwaysOnManager } from './AlwaysOnManager';
import type { AlwaysOnRuntime } from './AlwaysOnRuntime';
import type { AlwaysOnBridge } from './AlwaysOnBridge';
import { DEFAULT_ALWAYSON_CONFIG } from './types';
import { cg3Log } from '../cg3Env';

/** 一个可自主执行的项目（`path` 必须是真实存在的目录） */
export interface AlwaysOnProject {
  id: string;
  name: string;
  path: string;
  /**
   * 归属键（多租户 P3）：`<tenantId>:<userId>`。
   * 缺失 ⇒ 本地项目（不查归属配额、不加身份作用域），与改造前一致。
   */
  ownerKey?: string;
  /**
   * 该项目的自主执行开关（2026-11-03）：显式 `false` ⇒ 注册但**不启动**调度
   * （运行期可经 `AlwaysOnManager.getRuntime(id).start()` 恢复）。
   * 缺省 / `true` ⇒ 正常运行。
   */
  enabled?: boolean;
}

export interface AlwaysOnBootstrapDeps {
  /** `feature('ALWAYSON')` */
  enabled: boolean;
  projects: readonly AlwaysOnProject[];
  manager: AlwaysOnManager;
  /** 每项目一个桥接器（同一实例的 discovery/execution 共享 `lastPlan`） */
  createBridge: (
    project: AlwaysOnProject,
    limits: { maxToolCalls: number; timeoutMinutes: number }
  ) => AlwaysOnBridge;
  /** 路径存在性判定（测试可注入） */
  pathExists?: (path: string) => boolean;
  /**
   * 每轮执行预算（2026-11-03 可配置；缺省回落到 `DEFAULT_ALWAYSON_CONFIG.execution`）。
   * 由入口从 `autonomy.limits` 读出后传入 —— `tasks` 层不直接读配置（保持可测）。
   */
  limits?: { maxToolCalls: number; timeoutMinutes: number };
}

export interface AlwaysOnBootstrapResult {
  /** 实际注册（并启动）的项目 id */
  registered: string[];
  started: boolean;
  teardown: () => void;
  /**
   * 2026-11-03（缺口 #2）：**运行期注册单个项目**（新建项目接线用）。
   *
   * 与启动期批量注册**同一实现**（`registerOne`）⇒ 不产生第二套注册逻辑。
   * 未启动 / 路径不存在 / 已注册 ⇒ 返回 `undefined`（幂等，不抛）。
   */
  registerProject: (project: AlwaysOnProject) => AlwaysOnRuntime | undefined;
}

/**
 * @returns 注册结果；`enabled=false` 或无可执行项目 ⇒ `started:false`
 */
export function bootstrapAlwaysOn(
  deps: AlwaysOnBootstrapDeps
): AlwaysOnBootstrapResult {
  const pathExists = deps.pathExists ?? existsSync;
  /** 未启动时的空结果（形状一致 ⇒ 调用方无需分支；注册器为 no-op） */
  const empty = (): AlwaysOnBootstrapResult => ({
    registered: [],
    started: false,
    teardown: () => {},
    registerProject: () => undefined,
  });
  if (!deps.enabled) {
    return empty();
  }

  const limits = deps.limits ?? {
    maxToolCalls: DEFAULT_ALWAYSON_CONFIG.execution.maxToolCalls,
    timeoutMinutes: DEFAULT_ALWAYSON_CONFIG.execution.timeoutMinutes,
  };
  const registered: string[] = [];
  /** 显式暂停的项目：仍注册（便于运行期恢复），manager.start() 会跳过其运行时 */
  const paused: AlwaysOnRuntime[] = [];

  /**
   * 注册单个项目 —— **启动期批量与运行期新增共用同一实现**（2026-11-03 缺口 #2）。
   * 路径缺失 / 已注册 ⇒ `undefined`（幂等，不抛）。
   */
  const registerOne = (
    project: AlwaysOnProject
  ): AlwaysOnRuntime | undefined => {
    if (!project.path || !pathExists(project.path)) {
      cg3Log('tasks:alwayson:bootstrap', 'warn', 'project:skipped', {
        projectId: project.id,
        reason: project.path ? 'path-missing' : 'path-empty',
      });
      return undefined;
    }

    // 多租户 P3：归属随项目带进运行时（缺失 ⇒ 本地项目，行为与改造前一致）
    const runtime = deps.manager.registerProject(
      project.id,
      project.path,
      project.ownerKey
    );
    const projectEnabled = project.enabled !== false;
    // 全局保持启用；项目级暂停单独记（门控原因 `project_disabled`，便于日志区分）
    runtime.gates.setEnabled(true);
    runtime.gates.setProjectPaused(!projectEnabled);
    if (!projectEnabled) paused.push(runtime);

    const bridge = deps.createBridge(project, limits);
    runtime.setDiscoveryFn(bridge.discovery);
    runtime.setWorkspaceFn(bridge.workspace);
    runtime.setExecutionFn((workspace, trigger) =>
      bridge.execution(workspace, trigger)
    );
    runtime.setReportFn(bridge.report);

    registered.push(project.id);
    return runtime;
  };

  for (const project of deps.projects) registerOne(project);

  if (registered.length === 0) {
    cg3Log('tasks:alwayson:bootstrap', 'info', 'no-project');
    return empty();
  }

  deps.manager.start();
  // 2026-12-25：manager.start() 已跳过项目级暂停的 runtime（不再先启动再逐个 stop，
  // 消除启动时 55 个暂停项目的 start/stop 定时器与日志风暴）。运行期在设置里恢复时
  // 仍由 `alwaysOnEntry` 的 config:changed 订阅调用 `runtime.start()`。
  cg3Log('tasks:alwayson:bootstrap', 'info', 'started', {
    projects: registered.length,
    paused: paused.length,
  });

  return {
    registered,
    started: true,
    teardown: () => deps.manager.stop(),
    // 2026-11-03（缺口 #2）：运行期新增项目 ⇒ 立即注册并按其开关启停（与批量路径同口径）
    registerProject: (project) => {
      // 幂等：已注册的项目不重复注册（启动期不走此处 —— 批量来源已按 id 去重）
      if (deps.manager.getRuntime(project.id)) return undefined;
      const runtime = registerOne(project);
      if (!runtime) return undefined;
      if (project.enabled !== false) runtime.start();
      else runtime.stop();
      return runtime;
    },
  };
}

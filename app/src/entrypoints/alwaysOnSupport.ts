/**
 * AlwaysOn 入口状态/偏好/订阅/项目收集辅助（P2 切片 18 / issue #1571 自 alwaysOnEntry.ts 抽出）
 */
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('entrypoints:alwayson');
import { configManager } from '@openliri/infra/config';
import {
  AUTONOMY_LIMITS_CONFIG_KEY,
  PROJECT_AUTONOMY_CONFIG_KEY,
  isProjectAutonomyEnabled,
  readAutonomyLimits,
  readProjectAutonomyMap,
} from '@openliri/infra/config';
import { feature, globalEventBus } from '@openliri/kernel';
import { dependencyRegistry } from '@openliri/kernel/DependencyRegistry.js';
import { createProjectStore } from '@modules/workspace';
import {
  AlwaysOnManager,
  cancelPendingAssignmentById,
  listPendingAssignments,
  registerPendingAssignmentResumer,
  type AlwaysOnProject,
  type TicketAssignmentRecord,
} from '@modules/tasks';
import { listAll } from '@modules/workspaces/WorkspaceRegistry';

/**
 * AlwaysOn 隔离区的 worktree / 分支命名前缀（P4，2026-10-20）。
 * 与 Bridge 的 `bridge` 命名空间分离 ⇒ `git worktree list` / `git branch` 可辨识，
 * 启动回收也只动本前缀。
 */
export const ALWAYSON_WORKTREE_PREFIX = 'alwayson';

export interface AlwaysOnStartResult {
  registered: string[];
  started: boolean;
  teardown: () => void;
}

/**
 * P34（2026-11-02）：项目级工作项 id（同一项目的多轮运行共享一个 Ticket）。
 *
 * 会话映射与派工都挂在它下面 —— 不再维护 `alwayson/sessions.json` 旁路台账，
 * 驾驶舱也能把该项目的历史聚合成一条工作项。
 */
export const ALWAYSON_WORK_ITEM_PREFIX = 'alwayson:';
export function workItemIdFor(projectId: string): string {
  return `${ALWAYSON_WORK_ITEM_PREFIX}${projectId}`;
}

/** 设置页「功能开关」在配置里的键（`PUT /v1/config/features` ⇒ `settings.features`） */
export const FEATURES_CONFIG_KEY = 'features';

/** 当前已启动的 AlwaysOn 句柄（用于运行期按用户设置停止/重启；`null` ⇒ 未启动） */
export let active: AlwaysOnStartResult | null = null;

/** 当前管理器（按项目暂停/恢复时需要 `getRuntime(projectId)`；`null` ⇒ 未启动） */
export let activeManager: AlwaysOnManager | null = null;

/** 配置变更订阅是否已挂（`startAlwaysOn` 可能被多次调用 ⇒ 只挂一次） */
export let settingsSubscribed = false;

/** 项目删除订阅是否已挂（同上，幂等） */
export let projectRemovalSubscribed = false;

/**
 * 2026-11-03（缺口 #2）：**运行期项目注册器** —— 由 `startAlwaysOn` 在启动成功时挂上，
 * 新建项目事件据此立即注册（此前只在启动期收集，新建须重启才进入自主执行）。
 * `null` ⇒ 未启动 / 已停止。
 */
export let projectRegistrar: ((project: AlwaysOnProject) => boolean) | null =
  null;

/** 项目创建订阅是否已挂（同上，幂等） */
export let projectCreationSubscribed = false;

/** 2026-11-03 P1：已注册项目的元数据（`getAlwaysOnStatus` 用它补全名字/路径） */
export const projectMeta = new Map<string, { name: string; path: string }>();

/** DI 端口键（`/v1/autonomy/status` 由 handler 侧注入；未提供 ⇒ 前端显示"未启动"） */
export const AUTONOMY_STATUS_PORT_KEY = 'autonomy:status';
export let statusPortProvided = false;
/** O1-2：人类触发单项目立即运行端口（`POST /v1/autonomy/projects/:id/run`） */
export const AUTONOMY_TRIGGER_PORT_KEY = 'autonomy:trigger';

/** 2026-11-03 P1：单个项目的自主执行运行态（前端「运行状况」直接渲染） */
export interface AlwaysOnProjectStatus {
  projectId: string;
  name: string;
  path: string;
  /** 用户开关（`autonomy.projects`，缺省开） */
  enabled: boolean;
  /** 是否已在运行时注册（项目路径存在且已注册） */
  registered: boolean;
  /** 调度是否在跑（tick 定时器） */
  running: boolean;
  todayCount: number;
  dailyBudget: number;
  lastRunAt: number | null;
  /** `lastRunAt + cooldown`（粗略的"下次可跑"时刻） */
  nextEligibleAt: number | null;
  /** 最近一次门控结论（"为什么没在跑"） */
  lastGate: {
    passed: boolean;
    reason?: string;
    detail?: string;
    at: number;
  } | null;
}

/**
 * 2026-11-03 P1：自主执行运行态快照（`/v1/autonomy/status` 的唯一实现）。
 *
 * 只读：不触发 tick、不改门控状态；未启动时返回 `running:false` + 空项目表。
 */
export function getAlwaysOnStatus(): {
  enabled: boolean;
  running: boolean;
  projects: AlwaysOnProjectStatus[];
} {
  const limits = readAutonomyLimits();
  const snapshots = activeManager?.runtimeSnapshots() ?? [];
  const byId = new Map(snapshots.map((s) => [s.projectId, s]));

  const projects = [...projectMeta.entries()].map(([projectId, meta]) => {
    const snap = byId.get(projectId);
    const gates = snap?.gates;
    const lastRunAt = gates && gates.lastRunAt > 0 ? gates.lastRunAt : null;
    return {
      projectId,
      name: meta.name,
      path: meta.path,
      enabled: isProjectAutonomyEnabled(projectId),
      registered: !!snap,
      running: !!snap?.running,
      todayCount: gates?.todayCount ?? 0,
      dailyBudget: gates?.dailyBudget ?? limits.dailyBudget,
      lastRunAt,
      nextEligibleAt:
        lastRunAt !== null && gates
          ? lastRunAt + gates.cooldownMinutes * 60_000
          : null,
      lastGate: gates?.lastGate ?? null,
    };
  });

  return {
    enabled: resolveAlwaysOnEnabled(),
    running: !!active?.started,
    projects,
  };
}

/** 注册 DI 端口（幂等；即使 AlwaysOn 关闭也注册，前端可据 `enabled:false` 显示） */
export function ensureStatusPort(): void {
  if (statusPortProvided) return;
  statusPortProvided = true;
  dependencyRegistry.provide(AUTONOMY_STATUS_PORT_KEY, () =>
    getAlwaysOnStatus()
  );
  dependencyRegistry.provide(
    AUTONOMY_TRIGGER_PORT_KEY,
    (projectId: string) => triggerAlwaysOnProject(projectId)
  );
}

/**
 * O1-2：把一轮 AlwaysOn 的触发来源映射为派工准入参数（origin / human 优先槽 / 幂等 key）。
 * 纯函数，便于对 entry 接线做单测断言。
 */
export function resolveAlwaysOnAssignmentAdmission(record: {
  trigger?: 'system' | 'human';
  workItemId: string;
  assignmentId: string;
}): {
  origin: 'user' | 'alwayson';
  priority: 'human' | 'worker';
  idempotencyKey: string;
} {
  const human = record.trigger === 'human';
  return {
    origin: human ? 'user' : 'alwayson',
    priority: human ? 'human' : 'worker',
    idempotencyKey: `${human ? 'user' : 'alwayson'}:${record.workItemId}:${record.assignmentId}`,
  };
}

/** O1-2：人类显式触发某项目立即运行（经 activeManager；未启动 ⇒ `unavailable`） */
export function triggerAlwaysOnProject(projectId: string): {
  status: 'accepted' | 'not_found' | 'gate_rejected' | 'unavailable';
  reason?: string;
} {
  if (!activeManager) return { status: 'unavailable' };
  return activeManager.triggerHumanRun(projectId);
}

/**
 * 读取用户设置里的 `alwaysOn`。
 *
 * 缺失 / 非布尔 ⇒ `undefined`（不干预，回落静态默认 `FEATURE_FLAGS.ALWAYSON`）。
 * 2026-11-03 前该值只被前端写、无人读 ⇒ 设置页开关是死开关。
 */
export function readAlwaysOnPreference(): boolean | undefined {
  const features = configManager.getConfigValue(FEATURES_CONFIG_KEY) as
    | { alwaysOn?: unknown }
    | undefined;
  return typeof features?.alwaysOn === 'boolean'
    ? features.alwaysOn
    : undefined;
}

/**
 * 当前**生效**的 AlwaysOn 开关值（设置页开关 → 后端运行时）。
 *
 * 优先级：`FEATURE_<name>` env（运维/灰度，最高）> 用户设置 > `feature()`（变体层 / 静态默认）。
 * 为什么不像其它开关那样只调 `feature()`：`feature()` 不看用户设置（只认 env / 变体 / 默认），
 * 而设置页的开关写的是配置（`features.alwaysOn`）⇒ 必须在此显式合并，否则又是死开关。
 */
export function resolveAlwaysOnEnabled(): boolean {
  if (process.env['FEATURE_ALWAYSON'] !== undefined) return feature('ALWAYSON');
  return readAlwaysOnPreference() ?? feature('ALWAYSON');
}

let startAlwaysOnImpl: (() => Promise<AlwaysOnStartResult>) | null = null;

/** 由入口注册 startAlwaysOn 实现（避免 support → entry 反向依赖） */
export function setStartAlwaysOnImpl(
  fn: () => Promise<AlwaysOnStartResult>
): void {
  startAlwaysOnImpl = fn;
}

export function setAlwaysOnActive(value: AlwaysOnStartResult | null): void {
  active = value;
}

export function setAlwaysOnManager(value: AlwaysOnManager | null): void {
  activeManager = value;
}

/**
 * O1-2：AlwaysOn pending 派工恢复器。
 *
 * 启动 sweep 若发现 `executor='alwayson'` 的遗留 pending：
 * - AlwaysOn 已可用 ⇒ 直接接管：结束旧 pending（避免唯一 active 冲突）并触发该项目恢复运行；
 * - AlwaysOn 尚未启动/管理尚未就绪 ⇒ 返回 true 暂留 pending，由 `startAlwaysOn()` 结束时
 *   `resumePendingAlwaysOnAssignments()` 统一接管或取消（不会留下永久 active 行）。
 */
export function ensureAlwaysOnPendingResumerRegistered(): void {
  // 覆盖同 executor 注册（测试 reset 注册表后也能重新接上；幂等）
  registerPendingAssignmentResumer('alwayson', async (row) => {
    if (!resolveAlwaysOnEnabled()) return false;
    if (!row.projectId) return false;
    if (activeManager) {
      return resumePendingAlwaysOnAssignment(row, activeManager);
    }
    return true;
  });
}

async function resumePendingAlwaysOnAssignment(
  row: TicketAssignmentRecord,
  manager: AlwaysOnManager
): Promise<boolean> {
  if (!row.projectId) return false;
  const runtime = manager.getRuntime(row.projectId);
  if (!runtime) return false;
  const gate = runtime.gates.evaluateHumanTrigger();
  if (!gate.passed) return false;
  const closed = await cancelPendingAssignmentById(
    row.assignmentId,
    Date.now(),
    '进程重启：pending 派工由 AlwaysOn 恢复器重新派发'
  );
  if (!closed) return false;
  const triggered = manager.triggerHumanRun(row.projectId);
  if (triggered.status !== 'accepted') return false;
  logger.info('AlwaysOn pending 派工已由恢复器重新派发', {
    assignmentId: row.assignmentId,
    projectId: row.projectId,
  });
  return true;
}

/**
 * O1-2：启动完成后处理遗留 AlwaysOn pending 派工（由 startAlwaysOn 调用）。
 * 有可用 manager 时恢复为项目运行；无 manager（AlwaysOn 未启动）时安全取消 blocked。
 */
export async function resumePendingAlwaysOnAssignments(
  manager: AlwaysOnManager | null
): Promise<void> {
  let pending: TicketAssignmentRecord[];
  try {
    pending = (await listPendingAssignments()).filter(
      (row) => row.executor === 'alwayson'
    );
  } catch (error) {
    logger.warn('读取 AlwaysOn pending 派工失败（跳过恢复）', {
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  let resumed = 0;
  let cancelled = 0;
  for (const row of pending) {
    let accepted = false;
    if (manager) {
      accepted = await resumePendingAlwaysOnAssignment(row, manager);
    }
    if (!accepted) {
      const closed = await cancelPendingAssignmentById(
        row.assignmentId,
        Date.now(),
        '进程重启：AlwaysOn 未启动或项目不可用，pending 派工已取消（工作项可重试）'
      );
      if (closed) cancelled += 1;
      continue;
    }
    resumed += 1;
  }
  if (resumed > 0 || cancelled > 0) {
    logger.info('AlwaysOn pending 派工恢复完成', { resumed, cancelled });
  }
}

ensureAlwaysOnPendingResumerRegistered();

export function setAlwaysOnProjectRegistrar(
  value: ((project: AlwaysOnProject) => boolean) | null
): void {
  projectRegistrar = value;
}
/**
 * 按用户设置**运行期**启停 AlwaysOn（幂等）。
 *
 * - 关：立即 `teardown()`（停掉各项目 5 分钟 tick 定时器）；
 * - 开：未启动才 `startAlwaysOn()`（env `FEATURE_ALWAYSON=false` 仍优先 ⇒ 只记警告不启动）。
 */
export async function applyAlwaysOnEnabled(enabled: boolean): Promise<void> {
  if (!enabled) {
    if (active?.started) {
      active.teardown();
      logger.info('AlwaysOn 已按用户设置停止（定时器已释放）');
    }
    active = null;
    activeManager = null;
    // 2026-11-03（缺口 #2）：停止后不再接受运行期新建（下次启动由 collectProjects 收）
    projectRegistrar = null;
    return;
  }
  if (active?.started) return;
  if (!resolveAlwaysOnEnabled()) {
    logger.warn(
      '用户设置要求启动 AlwaysOn，但 FEATURE_ALWAYSON=false（env 优先），未启动'
    );
    return;
  }
  if (!startAlwaysOnImpl) {
    throw new Error('AlwaysOn: startAlwaysOn 尚未装配');
  }
  active = await startAlwaysOnImpl();
}

/**
 * 订阅「项目已删除」⇒ 注销该项目的自主执行运行时（2026-11-03）。
 *
 * 取证：两个删除入口（`DELETE /v1/projects/:id` · `/v1/workspaces/:id/projects/:projectId`）
 * 此前只删实体、不通知 AlwaysOn ⇒ 运行时继续每 5 分钟 tick 一个已删项目
 * （照常上报工作项 / 生成报告；路径缺失时还会被 cwd 自愈重建）。
 * 事件由两处 handler 发布（service 层不反向依赖 entry）；幂等挂载。
 */
export function subscribeProjectRemoval(): void {
  if (projectRemovalSubscribed) return;
  projectRemovalSubscribed = true;
  globalEventBus.subscribe(
    'project:deleted',
    (payload: { projectId?: unknown } | undefined) => {
      const projectId = payload?.projectId;
      if (typeof projectId !== 'string' || !projectId) return;
      // 运行态快照以 `projectMeta` 为准 ⇒ 一并移除，前端「运行状况」不再显示已删项目
      projectMeta.delete(projectId);
      activeManager?.unregisterProject(projectId);
      logger.info('项目已删除，已注销自主执行运行时', { projectId });
    }
  );
}

/**
 * 订阅「项目已创建」⇒ 运行期注册该项目（2026-11-03 缺口 #2）。
 *
 * 取证：`collectProjects()` 只在启动时收集一次 ⇒ 新建项目**要重启**才进入自主执行
 * （与删除侧缺口对称）。事件由 `ProjectStore.create()` 统一发布（覆盖 HTTP / 自动建项目
 * 等全部创建入口）；`delaySandbox` 的项目此时目录可能不存在 ⇒ `registerOne` 按路径存在性跳过。
 * 幂等挂载；未启动（`projectRegistrar === null`）⇒ 无操作，下次启动自然收集。
 */
export function subscribeProjectCreation(): void {
  if (projectCreationSubscribed) return;
  projectCreationSubscribed = true;
  globalEventBus.subscribe(
    'project:created',
    (
      payload:
        | {
            projectId?: unknown;
            name?: unknown;
            path?: unknown;
            ownerKey?: unknown;
          }
        | undefined
    ) => {
      const projectId = payload?.projectId;
      const path = payload?.path;
      if (typeof projectId !== 'string' || !projectId) return;
      if (typeof path !== 'string' || !path) return;
      const name =
        typeof payload?.name === 'string' && payload.name
          ? payload.name
          : projectId;
      const ownerKey =
        typeof payload?.ownerKey === 'string' ? payload.ownerKey : undefined;
      const registered =
        projectRegistrar?.({
          id: projectId,
          name,
          path,
          ...(ownerKey ? { ownerKey } : {}),
          // 与启动期同口径：按项目开关决定是否真正调度
          enabled: isProjectAutonomyEnabled(projectId),
        }) ?? false;
      // 只有真正注册成功才进运行态快照（路径不存在/已注册 ⇒ 保持原样）
      if (registered) projectMeta.set(projectId, { name, path });
      logger.info('project:created 已处理', { projectId, registered });
    }
  );
}

/** 订阅配置变更（设置页开关写入后立刻生效）；幂等 */
export function subscribeSettingsChanges(): void {
  if (settingsSubscribed) return;
  settingsSubscribed = true;
  globalEventBus.subscribe(
    'config:changed',
    (payload: { key?: string; value?: unknown } | undefined) => {
      if (payload?.key === FEATURES_CONFIG_KEY) {
        const preference = (payload.value as { alwaysOn?: unknown } | undefined)
          ?.alwaysOn;
        if (typeof preference !== 'boolean') return;
        void applyAlwaysOnEnabled(preference).catch((error: unknown) => {
          logger.warn('应用 AlwaysOn 开关失败', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
        return;
      }
      if (payload?.key === PROJECT_AUTONOMY_CONFIG_KEY) {
        applyProjectAutonomy();
        return;
      }
      // 2026-11-03 P0：预算改动 ⇒ 重建调度（manager 的 config 构造期固定；未启动则下次启动即生效）
      if (payload?.key === AUTONOMY_LIMITS_CONFIG_KEY) {
        void restartAlwaysOnForNewLimits().catch((error: unknown) => {
          logger.warn('按新预算重启 AlwaysOn 失败', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
  );
}

/** 预算变更后重建调度（计数随新预算归零，属预期） */
export async function restartAlwaysOnForNewLimits(): Promise<void> {
  if (!active?.started) return;
  await applyAlwaysOnEnabled(false);
  await applyAlwaysOnEnabled(true);
  logger.info('AlwaysOn 已按新预算重启', readAutonomyLimits());
}

/**
 * 按 `autonomy.projects` 把**每个已注册项目**的调度对齐到配置（幂等）。
 *
 * - 暂停：`runtime.stop()`（停 5 分钟 tick 与文件信号监听；在飞这一轮不强行中止）；
 * - 恢复：`gates.setEnabled(true)` + `runtime.start()`；
 * - 未注册（全局已关 / 项目无 sandboxPath）⇒ 跳过，下次 `startAlwaysOn()` 按配置生效。
 */
export function applyProjectAutonomy(): void {
  if (!activeManager) return;
  const map = readProjectAutonomyMap();
  for (const projectId of Object.keys(map)) {
    const runtime = activeManager.getRuntime(projectId);
    if (!runtime) continue;
    const enabled = map[projectId]?.enabled === true;
    // 用 `project_disabled` 而不是全局 `disabled`（日志可区分"整体关"与"只关这个项目"）
    runtime.gates.setProjectPaused(!enabled);
    if (enabled) runtime.start();
    else runtime.stop();
    logger.info('按项目开关应用自主执行', { projectId, enabled });
  }
}

/** 汇总所有工作空间的项目（`default` + 注册表；按项目 id 去重，只取有 sandboxPath 者） */
export async function collectProjects(
  projectStore: ReturnType<typeof createProjectStore>
): Promise<AlwaysOnProject[]> {
  const workspaceIds = new Set<string>(['default']);
  try {
    for (const name of Object.keys(await listAll())) workspaceIds.add(name);
  } catch {
    /* @ignore-catch — 注册表不可读 ⇒ 仅 default（不阻断启动） */
  }

  const byId = new Map<string, AlwaysOnProject>();
  for (const workspaceId of workspaceIds) {
    for (const project of projectStore.list(workspaceId)) {
      if (!project.sandboxPath || byId.has(project.id)) continue;
      byId.set(project.id, {
        id: project.id,
        name: project.name,
        path: project.sandboxPath,
        // 多租户 P3：项目归属（创建时由请求身份写入；本地项目无此字段 ⇒ 不查配额）
        ownerKey:
          typeof project.ownerKey === 'string' ? project.ownerKey : undefined,
        // 2026-11-03：按项目的「自主执行」开关（缺省开；显式 false ⇒ 注册但不调度）
        enabled: isProjectAutonomyEnabled(project.id),
      });
    }
  }
  return [...byId.values()];
}

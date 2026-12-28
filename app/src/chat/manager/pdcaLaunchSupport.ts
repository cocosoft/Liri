/**
 * PDCA 启动辅助函数与类型（P2 切片 43 / issue #1796 自 pdcaLaunch.ts 抽出）
 */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { statSync } from 'node:fs';
import { getLogger } from '@openliri/infra/monitoring';
import type { ChatSession } from '@modules/session/types/session.js';
import type { LiriEvent } from '@modules/session/types/events';
import type {
  PdcaLiveCore,
  PdcaLiveData,
  PdcaLiveEventType,
} from '../../tasks/PdcaLiveEvents';
import { createProjectStore } from '../../workspace/ProjectStore.js';
import { WorkItemStore } from '../../workspace/WorkItemStore.js';
import { resolveDataDir } from '@openliri/infra/environment';
import { eventNotificationService } from '../services/EventNotificationService.js';
import { resolveToolCwd } from '../services/toolCwdScope.js';
import type { PdcaLauncher } from '../launchers/PdcaLauncher';

const logger = getLogger('chat:manager');

/**
 * P2-1（2026-11-06）：会话已有**显式工作区**时返回它（绝对路径 + 真实目录）。
 *
 * 真机缺陷（`session_mw458fpp3ea32a050e`）：会话工作区 `E:\…\PY_APP`（产物 `output/tetris`），
 * 自动建项目却用默认 `~/Documents/LiriProjects/<id>` ⇒ 项目沙箱是**空目录**；前端跳转后
 * `metadata.workspacePath` 被改成空目录，模型下一轮再也找不到本轮产物。
 * 口径：只用**客户端显式选择**且**真实存在**的目录；否则回退既有默认（零行为变更）。
 */
export function resolveExistingSessionWorkspace(
  session: ChatSession
): string | undefined {
  const value = session.metadata?.workspacePath;
  if (typeof value !== 'string' || !value || !isAbsolute(value))
    return undefined;
  try {
    return statSync(value).isDirectory() ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * N-4（2026-11-06）：自动建项目的**沙箱目录** —— 与会话工具的实际 cwd 同一事实源。
 *
 * 真机缺陷（`session_mw4vwtmp38957bec2f`）：裸会话（无显式工作区）的产物落在工具 cwd，
 * 但自动建项目用的是默认 `~/Documents/LiriProjects/<id>`（`delaySandbox` ⇒ 目录从未创建）
 * ⇒ 项目是**空指向**：`sandboxPath` 不存在，`output/mario` 一件产物都进不来。
 *
 * 优先级：
 *   ① 会话显式工作区（真实目录，P2-1）；
 *   ② `resolveToolCwd()` —— 与工具执行**同一个解析器**（裸会话：开发版 = 项目根、
 *      编译版 = `<data>/workspace/sessions/<id>`，目录按需创建）。
 *
 * @param resolveCwd 仅单测注入；生产走 `resolveToolCwd`（按当前请求身份分治）
 */
export function resolveProjectSandboxPath(
  session: ChatSession,
  resolveCwd: (sessionId: string) => string | undefined = (sessionId) =>
    resolveToolCwd(undefined, undefined, { sessionId }).cwd
): { sandboxPath?: string; source: 'session-workspace' | 'tool-cwd' } {
  const explicit = resolveExistingSessionWorkspace(session);
  if (explicit) return { sandboxPath: explicit, source: 'session-workspace' };
  return { sandboxPath: resolveCwd(session.id), source: 'tool-cwd' };
}

/**
 * 项目名/描述防护（2026-10-31 P1-4）：系统提示类文本（`你是 …` / `You are …` 模板句）
 * **不得**成为项目名 —— 真机事故里垃圾项目名就是 AlwaysOn 提示词原文。
 */
const SYSTEM_PROMPT_LIKE_RE = /^\s*(你是|You are)/i;

/** 项目名最大字符数（超出截断，避免把整段提示词落库） */
const MAX_PROJECT_NAME_CHARS = 60;

/** 纯路径（Win 盘符 / UNC / POSIX 绝对路径）⇒ 无意义项目名，回退 fallback */
const PURE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s]*$/;

/** 成对括号/引号（用于安全截断：不把名字切在未闭合符号中间） */
const BRACKET_PAIRS: Record<string, string> = {
  '（': '）',
  '(': ')',
  '【': '】',
  '[': ']',
  '《': '》',
  '「': '」',
  '“': '”',
  '"': '"',
  "'": "'",
};
const CLOSER_TO_OPENER: Record<string, string> = Object.fromEntries(
  Object.entries(BRACKET_PAIRS).map(([open, close]) => [close, open])
);

/** 截断后若仍有未闭合括号/引号，回退到最早未闭合开启符之前（避免产出残缺符号） */
function trimUnclosedBrackets(text: string): string {
  const stack: Array<{ open: string; index: number }> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const closerOpener = CLOSER_TO_OPENER[ch];
    if (closerOpener) {
      const top = stack[stack.length - 1];
      if (top?.open === closerOpener) stack.pop();
      else if (closerOpener === '"' || closerOpener === "'") {
        stack.push({ open: closerOpener, index: i });
      }
      continue;
    }
    if (ch in BRACKET_PAIRS) {
      // 对称引号：再次遇到同一字符视为闭合
      const top = stack[stack.length - 1];
      if (top?.open === ch && (ch === '"' || ch === "'")) stack.pop();
      else stack.push({ open: ch, index: i });
    }
  }
  if (stack.length === 0) return text;
  const earliest = Math.min(...stack.map((item) => item.index));
  return text.slice(0, earliest).trimEnd();
}

function looksLikeSystemPrompt(text: string | undefined): boolean {
  return Boolean(text && SYSTEM_PROMPT_LIKE_RE.test(text));
}

/**
 * 归一化项目名（P2-3 后端侧 + #42）：
 * - 去掉 `<system-info>` / `<snip-boundary>` 等标记片段；
 * - 去掉成对/孤立 Markdown 粗体、行内代码与代码围栏；
 * - 去掉 `【…】` 引用块（含被截断未闭合的 `【…` 尾部）；
 * - 纯路径/空/系统提示类 ⇒ 回退；连续重复短句压缩；
 * - 超长 ⇒ 按字符截断，不切在未闭合括号/引号中间（#42）。
 *
 * 导出仅供单测；业务调用仍走 `launch` 内部。
 */
export function sanitizeProjectName(
  raw: string | undefined,
  fallback: string
): string {
  const text = (raw ?? '')
    .replace(/<\/?[^>\n]{1,60}>/g, ' ')
    // 反引号用 \x60 表示，避免门禁的 JS 掩码器把字面量误判为模板串起点
    .replace(/\x60{3}[\s\S]*?\x60{3}/g, ' ')
    .replace(/\x60{3}[\s\S]*$/, ' ')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/\*\*|__/g, '')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/【[^【】]*】/g, ' ')
    .replace(/【[\s\S]*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\/]+$/, '')
    .trim();
  if (!text || looksLikeSystemPrompt(text) || PURE_PATH_RE.test(text)) {
    return fallback;
  }

  const deduped = text
    .split(' ')
    .filter((part, i, parts) => part !== parts[i - 1])
    .join(' ');
  if (deduped.length <= MAX_PROJECT_NAME_CHARS) return deduped;
  const cut = trimUnclosedBrackets(
    deduped.slice(0, MAX_PROJECT_NAME_CHARS)
  ).replace(/[\\/]+$/, '');
  return cut ? `${cut}…` : fallback;
}

/**
 * 最近一条用户消息的 id（`undefined` = 会话里没有可归属的用户请求）。
 *
 * 用于「同一请求只自动接管一次」的幂等键：id 是持久化标记，不依赖文案。
 * 导出仅供单测。
 */
export function lastUserMessageId(session: ChatSession): string | undefined {
  const messages = session.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    return typeof message.id === 'string' && message.id
      ? message.id
      : undefined;
  }
  return undefined;
}

/**
 * 启动请求类别（S1，`.trae/specs/pdca-orchestration-contract-convergence.md` §S1）。
 *
 * - `auto`：运行中长任务信号 / 回合起点的裸会话升级 —— **同一请求只放行一次**；
 * - `explicit`：用户显式触发 —— 同一指令消息只放行一次，新消息可再次启动；
 * - `resume`：系统级续跑（审批后 / 崩溃恢复）—— **不做请求幂等**，只受并发锁约束：
 *   同一计划在一次任务生命周期里本来就会被多次续跑（每次审批后一次），
 *   按 planId 记账会把第二次续跑拦死（真机审批后续跑即依赖这条路径）。
 */
export type LaunchRequestKind = 'auto' | 'explicit' | 'resume';

/** 协调器注入依赖（全 getter/闭包 ⇒ 无字段初始化顺序陷阱） */
export interface PdcaLaunchDeps {
  /** 会话级 launch 锁（宿主持有；防同会话重复卡片） */
  launchingSessions: Set<string>;
  /** PDCA launcher（惰性装配，可能为 null） */
  getPdcaLauncher: () => PdcaLauncher | null;
  /** 分流判定：PDL 快速路径门 */
  shouldUsePlanDrivenLoop: (message: string) => boolean;
  /** Code Mode 判定（长任务信号闸门） */
  shouldUseCodeMode: (message: string) => boolean;
  /** 事件写入（宿主唯一入口；`seq` 传 0 ⇒ 由 `EventLog.append` 原子分配） */
  appendStreamEvent: (sessionId: string, event: LiriEvent) => Promise<unknown>;
  /** 持久化会话 metadata（projectId 落盘） */
  persistSessionMetadata: (session: ChatSession) => Promise<void>;
  /** 最近 N 条用户文本 */
  recentUserText: (session: ChatSession, n?: number) => string;
  /**
   * BUG-A（2026-10-27）：最近一条 assistant 消息是否为「空输出兜底」投影。
   * 未注入 ⇒ 视为 false（测试替身/无 UI 场景保持旧行为）。
   */
  isLastAssistantOutputFallback?: (session: ChatSession) => boolean;
  /**
   * LRO-11（2026-10-26）：给用户一条**可见**消息（"仍在普通对话循环"等执行模式告知）。
   * 未注入 ⇒ 只记日志（测试替身/无 UI 场景保持旧行为）。
   */
  notifyUser?: (
    sessionId: string,
    text: string,
    metadata?: Record<string, unknown>
  ) => void;
  /**
   * 决策轨迹①：PDCA 实时事件广播（默认懒加载 `PdcaLiveEvents`；测试可注入）。
   * 失败不得影响另外两条链路（审计 / 聊天卡片）。
   */
  emitDecisionEvent?: (
    type: PdcaLiveEventType,
    core: PdcaLiveCore,
    data: PdcaLiveData
  ) => Promise<void>;
  /**
   * 决策轨迹②：审计库写入（默认懒加载 `sharedTaskStore`；测试可注入）。
   * 失败不得影响聊天卡片快照（2026-11-28：此前二者串在一条 `.then` 链上）。
   */
  writeDecisionAudit?: (entry: {
    taskId: string;
    eventType: string;
    oldStatus: string | null;
    newStatus: string;
    detail?: string | null;
    timestamp: number;
  }) => Promise<void>;
}

/** 决策轨迹①的默认实现：懒加载实时事件通道（失败由调用方留痕） */
export async function defaultEmitDecisionEvent(
  type: PdcaLiveEventType,
  core: PdcaLiveCore,
  data: PdcaLiveData
): Promise<void> {
  const { emitPdcaLiveEvent } = await import('../../tasks/PdcaLiveEvents');
  await emitPdcaLiveEvent(type, core, data);
}

/** 决策轨迹②的默认实现：懒加载审计库（`SqliteTaskStore` 单例） */
export async function defaultWriteDecisionAudit(entry: {
  taskId: string;
  eventType: string;
  oldStatus: string | null;
  newStatus: string;
  detail?: string | null;
  timestamp: number;
}): Promise<void> {
  const mod = await import('../../tasks/db/sharedTaskStore');
  const store = await mod.getSharedSqliteTaskStore();
  await store.writeAuditLogWithDetail(entry);
}

export async function autoCreateProjectImpl(
  deps: PdcaLaunchDeps,
  session: ChatSession,
  workspaceId: string | undefined,
  result: { hasGoal: boolean; deliverables: number; goalSummary?: string }
): Promise<string | null> {
  try {
    // 守卫 ①（P1-5）：无产出物 ⇒ 不建项目（避免把"只有目标"的一轮当成项目）
    if (!(result.deliverables > 0)) {
      logger.warn('P0 自动建项目跳过：本轮无产出物', {
        sessionId: session.id,
        deliverables: result.deliverables,
      });
      return null;
    }

    const dataDir = resolveDataDir();
    const workItemStore = new WorkItemStore(dataDir);
    const projectStore = createProjectStore(dataDir, workItemStore);

    // 已有归属与会话工作区（守卫用）：metadata 优先，其次调用方传入
    const existingProjectId =
      typeof session.metadata?.projectId === 'string' &&
      session.metadata.projectId.trim()
        ? session.metadata.projectId
        : undefined;
    const metadataWorkspaceId =
      typeof session.metadata?.workspaceId === 'string' &&
      session.metadata.workspaceId.trim()
        ? session.metadata.workspaceId
        : undefined;
    const bindingWorkspaceId = workspaceId ?? metadataWorkspaceId;

    // 项目名：优先使用引擎提取的 goal 摘要，否则用产出物数生成默认名
    // 守卫 ②（P1-4）：系统提示类文本（「你是 …」模板句）不得成为项目名；超长截断
    const fallbackName = `项目 ${result.deliverables} 个产出`;
    const projectName = sanitizeProjectName(result.goalSummary, fallbackName);
    const descriptionText =
      result.goalSummary && !looksLikeSystemPrompt(result.goalSummary)
        ? result.goalSummary
        : `自动创建：${result.deliverables} 个产出物`;
    const newKeywords = extractKeywords(projectName);
    if (newKeywords.size > 0) {
      const existingProjects = projectStore.list(
        bindingWorkspaceId ?? 'default'
      );
      const matched = existingProjects.find((p) => {
        // 2026-10-31：**名称也参与匹配** —— 原实现读 `p.description ?? p.name`，而
        // `ProjectStore.create` 的 `description` 默认是**空串**（不是 `undefined`）⇒
        // 只填了 name 的项目永远按空描述匹配（相似度恒 0），跨会话去重形同失效。
        const pKeywords = extractKeywords(`${p.name} ${p.description ?? ''}`);
        return jaccardSimilarity(newKeywords, pKeywords) >= 0.6;
      });
      if (matched) {
        // 守卫 ③（P1-2）：已有归属且与命中项不一致 ⇒ **不覆盖**，保留原归属
        if (existingProjectId && existingProjectId !== matched.id) {
          logger.warn('项目归属冲突，保留原归属', {
            sessionId: session.id,
            existing: existingProjectId,
            incoming: matched.id,
          });
          return existingProjectId;
        }
        // 守卫 ④（P1-1）：会话工作区与命中项目不一致 ⇒ 不跨工作区关联
        if (bindingWorkspaceId && matched.workspaceId !== bindingWorkspaceId) {
          logger.warn('项目归属冲突，保留原归属', {
            sessionId: session.id,
            existing: existingProjectId ?? null,
            incoming: matched.id,
            workspaceId: bindingWorkspaceId,
            projectWorkspaceId: matched.workspaceId,
          });
          return existingProjectId ?? null;
        }
        if (existingProjectId === matched.id) return existingProjectId;
        // 命中已有项目：关联 session，不新建
        if (!session.metadata) {
          (session as unknown as Record<string, unknown>).metadata = {};
        }
        session.metadata.projectId = matched.id;
        logger.info('P0 跨会话去重 — 关联到已有项目', {
          existingProjectId: matched.id,
          sessionId: session.id,
        });
        // P0-D: 持久化 projectId 到 gateway 存储，防止重启后丢失
        await deps.persistSessionMetadata(session);
        return matched.id;
      }
    }

    // 守卫 ⑤（P1-3）：未命中任何项目但会话已有归属 ⇒ 不新建（避免"每轮多一个项目"）
    if (existingProjectId) {
      logger.warn('已有项目归属，跳过自动新建', {
        sessionId: session.id,
        existing: existingProjectId,
      });
      return existingProjectId;
    }

    // P2-1（2026-11-06）：会话已有显式工作区 ⇒ 项目沙箱落在同一目录，
    // 避免"新项目 = 空目录 + 工作区被切走"导致本轮产物失联（真机会话实证）。
    // N-4（2026-11-06）：**裸会话**（无显式工作区）不再落到从未创建的默认目录，
    // 改用工具实际执行的 cwd（同一解析器）——否则项目是空指向、产物一件都进不来。
    const sandbox = resolveProjectSandboxPath(session);
    const project = projectStore.create({
      workspaceId: bindingWorkspaceId ?? 'default',
      name: projectName,
      description: descriptionText,
      ...(sandbox.sandboxPath ? { sandboxPath: sandbox.sandboxPath } : {}),
      delaySandbox: true,
    });

    // 关联 session 到新项目
    if (!session.metadata) {
      (session as unknown as Record<string, unknown>).metadata = {};
    }
    session.metadata.projectId = project.id;

    // P0-D: 持久化 projectId 到 gateway 存储，防止重启后丢失
    await deps.persistSessionMetadata(session);

    // S5b: 项目上下文文件由 ProjectStore.create() 统一写入
    // P0: 迁移已有 context/artifacts 到新项目目录
    try {
      const {
        mkdirSync,
        copyFileSync,
        existsSync: _exists,
      } = await import('fs');
      const projDir = join(dataDir, 'projects', project.id);
      mkdirSync(projDir, { recursive: true });

      // P0 context 迁移：复制 ImplicitEngineHook 已写入的 rules/artifacts
      // S2 上线前：物理复制（S2 后改为 items.db 引用）
      if (workspaceId) {
        const srcDir = join(homedir(), '.pyapp', 'projects', workspaceId);
        for (const file of ['rules.md', 'artifacts.json']) {
          const srcPath = join(srcDir, file);
          const dstPath = join(projDir, file);
          if (_exists(srcPath) && !_exists(dstPath)) {
            copyFileSync(srcPath, dstPath);
          }
        }
      }
    } catch {
      /* 写上下文文件失败不影响主流程 */
    }

    logger.info('P0 自动建项目', {
      projectId: project.id,
      sessionId: session.id,
      deliverables: result.deliverables,
      sandboxPath: project.sandboxPath,
      sandboxSource: sandbox.source,
      reusedSessionWorkspace: sandbox.source === 'session-workspace',
    });

    // P0 增强：通知前端导航到新项目
    const autoCreatedPayload = {
      projectId: project.id,
      name: project.name,
      sandboxPath: project.sandboxPath,
    };
    logger.info('P0 自动建项目事件：emitCustomEvent 发出', {
      event: 'project:auto_created',
      ...autoCreatedPayload,
    });
    eventNotificationService.emitCustomEvent(
      'project:auto_created',
      autoCreatedPayload
    );
    // P0b-3: 同步广播到全局 SSE 事件总线，前端 worktree 同步创建
    try {
      const { broadcastEvent } = await import('@modules/infrastructure');
      await broadcastEvent('project:auto_created', autoCreatedPayload);
      logger.info('P0 自动建项目事件：SSE 广播完成', autoCreatedPayload);
    } catch (e) {
      logger.warn('P0 自动建项目 SSE 广播失败', {
        error: (e as Error)?.message ?? String(e),
      });
      /* SSE 广播失败不影响主流程 */
    }
    return project.id;
  } catch (e) {
    logger.warn('P0 自动建项目失败', {
      error: (e as Error)?.message ?? String(e),
    });
    return null;
  }
}

/** P0 跨会话去重：提取关键词集合（归一化后分词） */
function extractKeywords(text: string): Set<string> {
  if (!text) return new Set();
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .slice(0, 10);
  return new Set(normalized);
}

/** P3-2: Jaccard 相似度 — 替代精确 hash 匹配，语义相近项目可被识别 */
function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const k of a) {
    if (b.has(k)) intersection++;
  }
  return intersection / (a.size + b.size - intersection);
}

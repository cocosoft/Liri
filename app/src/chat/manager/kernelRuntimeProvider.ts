/**
 * 阶段 P3（2026-12-22）：新内核运行时生产懒构造提供器。
 *
 * 默认关闭：仅当 scoped data dir 下存在 `session-kernel-canary.json` 策略文件时
 * 才构造 `KernelSessionRuntime` 并返回写入适配器；否则返回 null，旧链行为零变化。
 *
 * 目录约定：
 * - 内核事件根：`<dataDir>/session-kernel`
 * - 策略文件：`<dataDir>/session-kernel-canary.json`
 * - 旧投影：`<dataDir>/sessions/<worktreeHash>/<sessionId>/messages.jsonl`
 */
import { existsSync, readdirSync } from 'fs';
import { stat as fsStat } from 'fs/promises';
import { join } from 'path';
import {
  resolveScopedDataDir,
  resolveWorktreeHash,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import {
  KernelSessionRuntime,
  ServerLiveTurnProjection,
  SessionMessageSnapshotStore,
  SessionNotFoundError,
  SessionStatus,
  type LiveTurnSnapshot,
  type SessionGatewayKernelRead,
  type SessionObservation,
  type SessionStats,
  type UnifiedSession,
} from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  extractSessionProjectionOverlayFromEvents,
  mergeSessionProjectionOverlays,
  readSessionProjectionOverlayFromMetadataFile,
  type SessionProjectionOverlay,
} from '@modules/session/kernel/SessionMessageProjectionOverlay';
import {
  projectKernelSessionById,
  searchKernelSessionList,
} from '@modules/session/kernel/SessionCatalogProjection';
import { searchKernelMessages } from '@modules/session/kernel/SessionMessageSearchProjection';
import { seedKernelFork } from '@modules/session/kernel/SessionFork';
import type {
  SessionGatewayKernelFork,
  SessionGatewayKernelProjection,
} from '@modules/session';
import {
  SessionCanaryPolicyStore,
  SESSION_FACT_SOURCE,
  type SessionCanaryPolicy,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  createKernelStreamAppend,
  flushKernelDurability as flushKernelRuntimeDurability,
} from './kernelStreamAppend';
import { registerCloseHandler } from '../lifecycle/shutdownHooks';
import type { ScopedStreamAppend } from './sessionExecutionScope';
import {
  deriveKernelMessages,
  type KernelSessionReadHook,
} from './kernelStreamRead';

export const KERNEL_POLICY_FILE_NAME = 'session-kernel-canary.json';
export const KERNEL_SESSIONS_DIR_NAME = 'session-kernel';

const logger = getLogger('chat:kernelRuntimeProvider');

export interface KernelSessionRecoveryReport {
  enabled: boolean;
  scanned: number;
  recovered: number;
  failures: number;
}

export interface KernelRuntimeProviderOptions {
  /** 默认 resolveScopedDataDir()（测试可注入） */
  dataDir?: string;
  /** 默认 resolveWorktreeHash()（测试可注入） */
  worktreeHash?: string;
  /** 是否在 runtime 首次构造时注册进程关闭钩子（生产装配 true） */
  registerShutdown?: boolean;
}

export class KernelRuntimeProvider {
  private cachedKey = '';
  private disabledKey = '';
  private cachedAppend: ScopedStreamAppend | null = null;
  private cachedRead: KernelSessionReadHook | null = null;
  private kernelPort: JsonlSessionPersistence | null = null;
  private runtime: KernelSessionRuntime | null = null;
  private policyStore: SessionCanaryPolicyStore | null = null;
  private shutdownRegistered = false;
  private sessionByIdCache = new Map<
    string,
    { key: string; session: UnifiedSession }
  >();
  private policyReadCache: {
    filePath: string;
    key: string;
    policy: SessionCanaryPolicy;
  } | null = null;
  private projectionOverlayCache = new Map<
    string,
    { key: string; overlay: SessionProjectionOverlay | null }
  >();

  constructor(private readonly options: KernelRuntimeProviderOptions = {}) {}

  private resolveContext(): { dataDir: string; hash: string; key: string } {
    const dataDir = this.options.dataDir ?? resolveScopedDataDir();
    const hash = this.options.worktreeHash ?? resolveWorktreeHash();
    return { dataDir, hash, key: `${dataDir}|${hash}` };
  }

  async flushKernelDurability(sessionId: string): Promise<void> {
    if (!this.runtime) return;
    await flushKernelRuntimeDurability(this.runtime, sessionId);
  }

  /** 读取切面（Task 2）：observation + 当前未结束 turn 的有界 live 快照（只读） */
  async observeSession(sessionId: string): Promise<{
    observation: SessionObservation;
    liveTurnSnapshot: LiveTurnSnapshot | null;
  } | null> {
    if (!this.getKernelStreamAppend() || !this.runtime) return null;
    try {
      const observation = await this.runtime.observe(sessionId);
      const events = await this.runtime.readAllEvents(sessionId);
      let lastTurnStart = -1;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i].type === 'turn/start') {
          lastTurnStart = i;
          break;
        }
      }
      const live = new ServerLiveTurnProjection();
      if (lastTurnStart >= 0) {
        for (let i = lastTurnStart; i < events.length; i += 1) {
          live.observeEvent(events[i]);
        }
      }
      return { observation, liveTurnSnapshot: live.snapshot() };
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  getKernelStreamAppend(): ScopedStreamAppend | null {
    const { dataDir, hash, key } = this.resolveContext();
    const policyPath = join(dataDir, KERNEL_POLICY_FILE_NAME);
    // 每次检查策略文件存在性：支持维护命令在线启用（无文件→有文件）与停用（删除文件），
    // 不再需要重启进程；沿用已有运行时（若曾启用）避免重复打开写句柄。
    if (!existsSync(policyPath)) {
      this.disabledKey = key;
      return null;
    }
    if (this.cachedKey === key && this.cachedAppend) {
      return this.cachedAppend;
    }
    this.disabledKey = '';

    const port = new JsonlSessionPersistence(
      join(dataDir, KERNEL_SESSIONS_DIR_NAME)
    );
    const store = new SessionCanaryPolicyStore(policyPath);
    const runtime = new KernelSessionRuntime({
      port,
      store,
      // 影子门禁必须使用与迁移 inventory 相同的旧源优先级：events.jsonl 优先于 messages.jsonl，
      // 否则有 v1 事件日志的会话会用陈旧旧投影对比而误判 mismatch 留在 legacy。
      legacyFilePathForSession: (sessionId) => {
        const legacyDir = join(dataDir, 'sessions', hash, sessionId);
        const eventsPath = join(legacyDir, 'events.jsonl');
        return existsSync(eventsPath)
          ? eventsPath
          : join(legacyDir, 'messages.jsonl');
      },
      projectionSnapshotRoot: join(dataDir, KERNEL_SESSIONS_DIR_NAME),
    });
    const append = createKernelStreamAppend(runtime, {
      // 无旧事件/消息产物的会话按新会话参与路由（new-sessions 模式首次写入即可切内核）；
      // 已存在旧资产（messages.jsonl/events*）的会话仍走影子门禁。
      routeOptions: (sessionId) => ({
        isNewSession: !this.hasLegacyArtifacts(sessionId, dataDir, hash),
      }),
    });
    const readEventsForSession = async (sessionId: string) => {
      let events;
      try {
        events = await runtime.readAllEvents(sessionId);
      } catch (err) {
        if (err instanceof SessionNotFoundError) return null;
        throw err;
      }
      if (events.length === 0) return null;
      // 显式回退会话：即使没有旧日志产物也必须回退旧事实源，不再暴露内核读取
      const policy = await this.loadPolicyCached();
      if (policy.disableList.includes(sessionId)) return null;
      // 已 switched 会话固定走内核（与 canary gate 口径一致），跳过 legacy 产物检查与路由决策
      if (policy.switched.includes(sessionId)) return events;
      // 无旧日志产物 ⇒ 该会话数据只存在于内核（如新建会话），直接读内核
      if (!this.hasLegacyArtifacts(sessionId, dataDir, hash)) return events;
      const decision = await runtime.decide(sessionId);
      return decision.source === SESSION_FACT_SOURCE.kernel ? events : null;
    };
    const messageCache = new Map<
      string,
      { key: string; messages: ReturnType<typeof deriveKernelMessages> }
    >();
    const read: KernelSessionReadHook = {
      isKernelSession: (sessionId) => this.isKernelSession(sessionId),
      readSessionEvents: readEventsForSession,
      readSessionGeneration: (sessionId) =>
        this.readSessionGeneration(sessionId),
      readSessionSizeBytes: (sessionId) => this.readSessionSizeBytes(sessionId),
      readSessionMessages: async (sessionId) => {
        const events = await readEventsForSession(sessionId);
        if (events === null) return null;
        const overlay = await this.readLegacyProjectionOverlay(sessionId);
        const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0;
        const key = `${events.length}:${lastSeq}:${overlay ? JSON.stringify(overlay) : ''}`;
        const cached = messageCache.get(sessionId);
        if (cached && cached.key === key) {
          return cached.messages.map((message) => ({
            ...message,
            ...(Array.isArray(message.blocks)
              ? { blocks: message.blocks.map((block) => ({ ...block })) }
              : {}),
          }));
        }
        const derived = deriveKernelMessages(events, overlay);
        if (messageCache.size >= 32 && !messageCache.has(sessionId)) {
          const oldest = messageCache.keys().next().value;
          if (oldest !== undefined) messageCache.delete(oldest);
        }
        messageCache.set(sessionId, { key, messages: derived });
        return derived;
      },
    };
    this.runtime = runtime;
    this.kernelPort = port;
    this.policyStore = store;
    this.cachedAppend = append;
    this.cachedRead = read;
    this.cachedKey = key;
    if (this.options.registerShutdown && !this.shutdownRegistered) {
      this.shutdownRegistered = true;
      registerCloseHandler(() => this.close());
    }
    return append;
  }

  private hasLegacyArtifacts(
    sessionId: string,
    dataDir: string,
    hash: string
  ): boolean {
    try {
      const files = readdirSync(join(dataDir, 'sessions', hash, sessionId));
      return (
        files.includes('messages.jsonl') ||
        files.some((name) => name.startsWith('events'))
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  getKernelStreamRead(): KernelSessionReadHook | null {
    if (!this.getKernelStreamAppend()) return null;
    return this.cachedRead;
  }

  /** 读取内核会话存储代际（不存在/未启用返回 null，不抛错） */
  async readSessionGeneration(sessionId: string): Promise<number | null> {
    if (!this.kernelPort) return null;
    try {
      const stat = await this.kernelPort.stat(sessionId);
      return stat.generation;
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  async readSessionSizeBytes(sessionId: string): Promise<number | null> {
    if (!this.kernelPort) return null;
    try {
      const stat = await this.kernelPort.stat(sessionId);
      return stat.sizeBytes ?? null;
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  /**
   * 启动期恢复内核事实源中未闭合的 turn / 工具调用 / request（对齐 DSH
   * interruptedTurnClosers）：仅处理内核实际承载的会话，挂起轮由恢复规划跳过；
   * 单会话失败不阻断启动恢复循环。
   */
  async recoverKernelSessions(): Promise<KernelSessionRecoveryReport> {
    if (!this.getKernelStreamAppend() || !this.runtime || !this.kernelPort) {
      return { enabled: false, scanned: 0, recovered: 0, failures: 0 };
    }
    const runtime = this.runtime;
    const port = this.kernelPort;
    const { dataDir, hash } = this.resolveContext();
    let sessions;
    try {
      sessions = await port.list();
    } catch (err) {
      logger.warn('kernel 启动恢复：列出内核会话失败（不阻断启动）', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { enabled: true, scanned: 0, recovered: 0, failures: 1 };
    }
    let recovered = 0;
    let failures = 0;
    for (const summary of sessions) {
      const sessionId = summary.sessionId;
      try {
        let kernelOwned = !this.hasLegacyArtifacts(sessionId, dataDir, hash);
        if (!kernelOwned) {
          const decision = await runtime.decide(sessionId, {
            isNewSession: false,
          });
          kernelOwned = decision.source === SESSION_FACT_SOURCE.kernel;
        }
        if (!kernelOwned) continue;
        const result = await runtime.recover(sessionId, {
          terminationReason: 'interrupted',
        });
        if (result.appended > 0) recovered += 1;
      } catch (err) {
        failures += 1;
        logger.warn('kernel 启动恢复：单会话恢复失败（不阻断启动）', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (recovered > 0 || failures > 0) {
      logger.info('kernel 启动恢复完成', {
        scanned: sessions.length,
        recovered,
        failures,
      });
    }
    return { enabled: true, scanned: sessions.length, recovered, failures };
  }

  /** 该会话当前是否由新内核事实源承载（policy 关闭/旧事实源会话返回 false） */
  async isKernelSession(sessionId: string): Promise<boolean> {
    if (!this.getKernelStreamAppend() || !this.runtime) return false;
    const { dataDir, hash } = this.resolveContext();
    const policyStore =
      this.policyStore ??
      new SessionCanaryPolicyStore(join(dataDir, KERNEL_POLICY_FILE_NAME));
    const policy = await policyStore.load();
    if (policy.disableList.includes(sessionId)) return false;
    let events;
    try {
      events = await this.runtime.readAllEvents(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return false;
      throw err;
    }
    if (events.length === 0) return false;
    if (!this.hasLegacyArtifacts(sessionId, dataDir, hash)) return true;
    const decision = await this.runtime.decide(sessionId, {
      isNewSession: false,
    });
    return decision.source === SESSION_FACT_SOURCE.kernel;
  }

  async readEventsForFork(sessionId: string): Promise<LiriEvent[] | null> {
    if (!this.getKernelStreamAppend() || !this.runtime) return null;
    try {
      return await this.runtime.readAllEvents(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  /** 统一内核读取：仅内核事实源会话返回事件；非内核/未启用返回 null 供旧链回退。 */
  async readSessionEventsForKernel(
    sessionId: string
  ): Promise<LiriEvent[] | null> {
    if (!(await this.isKernelSession(sessionId))) return null;
    try {
      return await this.runtime!.readAllEvents(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  async seedForkSession(
    childId: string,
    events: readonly LiriEvent[],
    syntheticClosers: readonly import('@modules/session/kernel/SessionFork').KernelForkSyntheticCloser[] = [],
    postSeedEvents: readonly import('@modules/session/kernel/SessionFork').KernelForkPostSeedEvent[] = []
  ): Promise<{ ok: boolean; copied: number; error?: string }> {
    if (!this.getKernelStreamAppend() || !this.kernelPort) {
      return { ok: false, copied: 0, error: 'kernel runtime not enabled' };
    }
    const result = await seedKernelFork(
      this.kernelPort,
      childId,
      events,
      syntheticClosers,
      postSeedEvents
    );
    if (!result.ok) return result;
    if (this.policyStore) {
      try {
        await this.policyStore.markSwitched(childId);
      } catch (err) {
        return {
          ok: false,
          copied: result.copied,
          error: `markSwitched failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    return result;
  }

  /**
   * 删除内核承载会话的数据与策略标记（幂等；运行时删除失败会上抛，供会话删除 fail-closed）。
   */
  async deleteKernelSession(sessionId: string): Promise<void> {
    const { dataDir } = this.resolveContext();
    // 若策略文件存在，确保 runtime/policyStore 已初始化（用于关闭写句柄与清理策略标记）
    this.getKernelStreamAppend();
    if (this.runtime) {
      await this.runtime.delete(sessionId);
    } else {
      // 策略文件缺失/从未启用时仍须清理已存在的内核数据，避免日后重建策略时会话复活。
      const port = new JsonlSessionPersistence(
        join(dataDir, KERNEL_SESSIONS_DIR_NAME)
      );
      await port.delete(sessionId);
    }
    await new SessionMessageSnapshotStore(
      join(dataDir, KERNEL_SESSIONS_DIR_NAME)
    ).remove(sessionId);
    if (this.policyStore) {
      try {
        const policy = await this.policyStore.load();
        if (
          policy.switched.includes(sessionId) ||
          policy.allowlist.includes(sessionId) ||
          policy.disableList.includes(sessionId)
        ) {
          await this.policyStore.save({
            ...policy,
            switched: policy.switched.filter((id) => id !== sessionId),
            allowlist: policy.allowlist.filter((id) => id !== sessionId),
            disableList: policy.disableList.filter((id) => id !== sessionId),
          });
        }
      } catch (err) {
        logger.warn('kernel 会话删除：清理策略标记失败（不阻断删除）', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async deleteForkSession(childId: string): Promise<void> {
    try {
      await this.deleteKernelSession(childId);
    } catch (err) {
      logger.warn('kernel fork 回滚删除内核子会话失败', {
        childId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 把删除墓碑/消息编辑覆盖追加为内核事件快照（事件化投影事实源）；
   * 非内核承载会话返回 skipped，旧链 metadata 仍为权威。
   */
  async appendProjectionEvent(
    sessionId: string,
    overlay: SessionProjectionOverlay
  ): Promise<{ ok: boolean; skipped?: boolean; reason?: string }> {
    if (!this.getKernelStreamAppend() || !this.runtime) {
      return { ok: true, skipped: true };
    }
    try {
      if (!(await this.isKernelSession(sessionId))) {
        return {
          ok: true,
          skipped: true,
          reason: 'FACT_SOURCE_LEGACY',
        };
      }
      // 合并事件日志内已有投影快照：避免冷会话/旧 metadata 缺失时用不完整快照
      // 覆盖掉之前的删除墓碑/编辑覆盖（事件日志是事实源，墓碑并集、编辑后写优先）。
      let existingOverlay: SessionProjectionOverlay | null = null;
      try {
        const existingEvents = await this.runtime.readAllEvents(sessionId);
        existingOverlay =
          extractSessionProjectionOverlayFromEvents(existingEvents);
      } catch (err) {
        if (!(err instanceof SessionNotFoundError)) throw err;
      }
      const mergedOverlay = mergeSessionProjectionOverlays(
        existingOverlay,
        overlay
      );
      const result = await this.runtime.append(
        sessionId,
        {
          type: 'session/message_projection',
          time: Date.now(),
          data: {
            deletedMessageRanges: mergedOverlay.deletedMessageRanges ?? [],
            messageOverrides: mergedOverlay.messageOverrides ?? {},
          },
        },
        { isNewSession: false, forceKernel: true }
      );
      if (result.ok) {
        await this.runtime.flush(sessionId);
        return { ok: true };
      }
      if (result.code === 'FACT_SOURCE_LEGACY') {
        return { ok: true, skipped: true, reason: result.code };
      }
      return { ok: false, reason: result.code };
    } catch (err) {
      logger.warn('kernel 投影事件追加失败', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async readProjectionOverlay(
    sessionId: string
  ): Promise<SessionProjectionOverlay | null> {
    const { dataDir, hash } = this.resolveContext();
    const metadataPath = join(
      dataDir,
      'sessions',
      hash,
      sessionId,
      'session.json'
    );
    let key: string | null = null;
    try {
      const st = await fsStat(metadataPath);
      key = `${st.mtimeMs}:${st.size}`;
    } catch (err) {
      // @ignore-catch — 元数据不可读（缺失/非目录）时降级为不缓存投影，由后续读取兜底
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') key = 'missing';
    }
    if (key) {
      const cached = this.projectionOverlayCache.get(sessionId);
      if (cached && cached.key === key) return cached.overlay;
    }
    const overlay =
      await readSessionProjectionOverlayFromMetadataFile(metadataPath);
    if (key) {
      this.projectionOverlayCache.delete(sessionId);
      this.projectionOverlayCache.set(sessionId, { key, overlay });
      while (this.projectionOverlayCache.size > 128) {
        const oldest = this.projectionOverlayCache.keys().next().value;
        if (oldest === undefined) break;
        this.projectionOverlayCache.delete(oldest);
      }
    }
    return overlay;
  }

  private async readLegacyProjectionOverlay(
    sessionId: string
  ): Promise<SessionProjectionOverlay | null> {
    return this.readProjectionOverlay(sessionId);
  }

  private async loadPolicyCached(): Promise<SessionCanaryPolicy> {
    const { dataDir } = this.resolveContext();
    const filePath = join(dataDir, KERNEL_POLICY_FILE_NAME);
    const store =
      this.policyStore ??
      (this.policyStore = new SessionCanaryPolicyStore(filePath));
    let key = 'missing';
    try {
      const st = await fsStat(filePath);
      key = `${st.mtimeMs}:${st.size}`;
    } catch (err) {
      // @ignore-catch — stat 失败（非 ENOENT）时退回直接加载策略文件，由 store.load 兜底
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return store.load();
      }
    }
    if (
      this.policyReadCache &&
      this.policyReadCache.filePath === filePath &&
      this.policyReadCache.key === key
    ) {
      return this.policyReadCache.policy;
    }
    const policy = await store.load();
    this.policyReadCache = { filePath, key, policy };
    return policy;
  }

  private async getKernelDisabledSessionIds(): Promise<Set<string>> {
    const policy = await this.loadPolicyCached();
    return new Set(policy.disableList);
  }

  async getKernelSessionList(): Promise<UnifiedSession[] | null> {
    if (!this.getKernelStreamAppend() || !this.kernelPort) return null;
    const listed = await this.kernelPort.list();
    const disabled = await this.getKernelDisabledSessionIds();
    const sessions: UnifiedSession[] = [];
    // 复用按会话 ID 的增量缓存：只对变更会话重放事件，避免列表每次全量回放所有会话。
    for (const item of listed) {
      if (disabled.has(item.sessionId)) continue;
      const session = await this.getKernelSessionById(item.sessionId);
      if (session) sessions.push(session);
    }
    sessions.sort(
      (a, b) =>
        (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) ||
        a.id.localeCompare(b.id)
    );
    return sessions;
  }

  async searchKernelSessions(query: string): Promise<UnifiedSession[] | null> {
    if (!this.getKernelStreamAppend() || !this.kernelPort) return null;
    const disabled = await this.getKernelDisabledSessionIds();
    return searchKernelSessionList(this.kernelPort, query, {
      overlayForSession: (sessionId) =>
        this.readLegacyProjectionOverlay(sessionId),
      sessionFilter: async (sessionId) => !disabled.has(sessionId),
    });
  }

  async getKernelSessionById(
    sessionId: string
  ): Promise<UnifiedSession | null> {
    if (!this.getKernelStreamAppend() || !this.kernelPort) return null;
    const disabled = await this.getKernelDisabledSessionIds();
    if (disabled.has(sessionId)) return null;
    const port = this.kernelPort;
    const overlay = await this.readLegacyProjectionOverlay(sessionId);
    let stat: Awaited<ReturnType<JsonlSessionPersistence['stat']>>;
    try {
      stat = await port.stat(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        this.sessionByIdCache.delete(sessionId);
        return null;
      }
      throw err;
    }
    const cacheKey = `${stat.generation}:${stat.lastSeq}:${stat.sizeBytes ?? 0}:${overlay ? JSON.stringify(overlay) : ''}`;
    const cached = this.sessionByIdCache.get(sessionId);
    if (cached && cached.key === cacheKey) {
      return {
        ...cached.session,
        metadata: { ...cached.session.metadata },
      };
    }
    const session = await projectKernelSessionById(port, sessionId, {
      overlayForSession: async () => overlay,
    });
    if (!session) {
      this.sessionByIdCache.delete(sessionId);
      return null;
    }
    this.sessionByIdCache.delete(sessionId);
    this.sessionByIdCache.set(sessionId, { key: cacheKey, session });
    while (this.sessionByIdCache.size > 64) {
      const oldest = this.sessionByIdCache.keys().next().value;
      if (oldest === undefined) break;
      this.sessionByIdCache.delete(oldest);
    }
    return {
      ...session,
      metadata: { ...session.metadata },
    };
  }

  async getKernelSessionStats(
    sessionId?: string
  ): Promise<SessionStats | null> {
    if (sessionId) {
      const session = await this.getKernelSessionById(sessionId);
      if (!session) return null;
      return {
        totalSessions: 1,
        activeSessions: session.status === SessionStatus.ACTIVE ? 1 : 0,
        archivedSessions: session.status === SessionStatus.ARCHIVED ? 1 : 0,
        averageSessionDuration: 0,
        totalMessages: Number(session.metadata?.messageCount ?? 0),
        sessions: [session.id],
      };
    }
    const sessions = await this.getKernelSessionList();
    if (sessions === null) return null;
    let totalMessages = 0;
    let activeSessions = 0;
    let archivedSessions = 0;
    const ids: string[] = [];
    for (const session of sessions) {
      ids.push(session.id);
      totalMessages += Number(session.metadata?.messageCount ?? 0);
      if (session.status === SessionStatus.ACTIVE) activeSessions += 1;
      if (session.status === SessionStatus.ARCHIVED) archivedSessions += 1;
    }
    return {
      totalSessions: sessions.length,
      activeSessions,
      archivedSessions,
      averageSessionDuration: 0,
      totalMessages,
      sessions: ids,
    };
  }

  async searchKernelMessages(
    query: string,
    options?: {
      sessionId?: string;
      limit?: number;
      allowedSessionIds?: Set<string>;
    }
  ) {
    if (!this.getKernelStreamAppend() || !this.kernelPort) return null;
    const disabled = await this.getKernelDisabledSessionIds();
    return searchKernelMessages(this.kernelPort, query, {
      ...options,
      overlayForSession: (sessionId) =>
        this.readLegacyProjectionOverlay(sessionId),
      sessionFilter: async (sessionId) => !disabled.has(sessionId),
    });
  }

  async close(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = null;
    this.kernelPort = null;
    this.cachedKey = '';
    this.cachedAppend = null;
    this.cachedRead = null;
    if (runtime) await runtime.close();
  }
}

export function createKernelRuntimeProvider(
  options?: KernelRuntimeProviderOptions
): KernelRuntimeProvider {
  return new KernelRuntimeProvider(options);
}

let sharedProvider: KernelRuntimeProvider | null = null;

/**
 * 生产进程共享的内核运行时提供器（单例）。
 *
 * 网关读取/删除/fork/投影钩子与 ChatManager 流式写入必须共用同一 runtime：
 * 否则会话写句柄持有在 ChatManager 的 pool 中，而网关删除走另一实例的 pool，
 * `port.delete` 会因进程级 activeWriters 占用而失败，导致删除失败/会话复活。
 */
export function getSharedKernelRuntimeProvider(): KernelRuntimeProvider {
  if (!sharedProvider) {
    sharedProvider = createKernelRuntimeProvider({ registerShutdown: true });
  }
  return sharedProvider;
}

/**
 * 将运行时提供器适配为 SessionGateway 内核读取钩子；
 * 策略未启用/无内核会话时返回 null（网关继续走旧存储）。
 */
export function createGatewayKernelFork(
  provider: KernelRuntimeProvider
): SessionGatewayKernelFork | null {
  if (!provider.getKernelStreamRead()) return null;
  return {
    isKernelSession: (sessionId) => provider.isKernelSession(sessionId),
    readEvents: (sessionId) => provider.readEventsForFork(sessionId),
    seedFork: async ({ childId, events, syntheticClosers, postSeedEvents }) => {
      const result = await provider.seedForkSession(
        childId,
        events,
        syntheticClosers,
        postSeedEvents
      );
      return {
        ok: result.ok,
        copied: result.copied,
        ...(result.error ? { error: result.error } : {}),
      };
    },
    deleteFork: (childId) => provider.deleteForkSession(childId),
  };
}

export function createGatewayKernelProjection(
  provider: KernelRuntimeProvider
): SessionGatewayKernelProjection | null {
  if (!provider.getKernelStreamRead()) return null;
  return {
    appendProjection: (sessionId, overlay) =>
      provider.appendProjectionEvent(sessionId, overlay),
  };
}

export function createGatewayKernelRead(
  provider: KernelRuntimeProvider
): SessionGatewayKernelRead | null {
  return {
    getMessages: async (sessionId, options) => {
      const hook = provider.getKernelStreamRead();
      if (!hook) return null;
      const messages = await hook.readSessionMessages(sessionId);
      if (messages === null) return null;
      const offset = options?.offset && options.offset > 0 ? options.offset : 0;
      const limit =
        options?.limit && options.limit > 0 ? options.limit : undefined;
      return limit !== undefined
        ? messages.slice(offset, offset + limit)
        : messages.slice(offset);
    },
    listSessions: async (filter) => {
      const sessions = await provider.getKernelSessionList();
      if (!filter || sessions === null) return sessions;
      // 与旧存储 SessionFilter 口径一致：内核会话合并后也必须遵守筛选条件
      return sessions.filter((session) => {
        if (filter.type && session.type !== filter.type) return false;
        if (filter.status && session.status !== filter.status) return false;
        if (filter.agentId && session.agentId !== filter.agentId) return false;
        if (filter.startDate && session.createdAt < filter.startDate)
          return false;
        if (filter.endDate && session.createdAt > filter.endDate) return false;
        return true;
      });
    },
    listLiteSessions: async () => {
      const sessions = await provider.getKernelSessionList();
      if (sessions === null) return null;
      return sessions.map((session) => ({
        id: session.id,
        ...(session.title !== undefined ? { title: session.title } : {}),
        status: String(session.status),
        updatedAt: new Date(session.updatedAt).toISOString(),
      }));
    },
    searchSessions: async (query) => provider.searchKernelSessions(query),
    searchMessagesFTS: async (query, options) =>
      provider.searchKernelMessages(query, options),
    deleteSession: async (sessionId) => provider.deleteKernelSession(sessionId),
    readSessionEvents: (sessionId) =>
      provider.readSessionEventsForKernel(sessionId),
    readSessionGeneration: (sessionId) =>
      provider.readSessionGeneration(sessionId),
    readSessionSizeBytes: (sessionId) =>
      provider.readSessionSizeBytes(sessionId),
    isKernelSession: (sessionId) => provider.isKernelSession(sessionId),
    getSession: (sessionId) => provider.getKernelSessionById(sessionId),
    getSessionStats: (sessionId) => provider.getKernelSessionStats(sessionId),
    readProjectionOverlay: (sessionId) =>
      provider.readProjectionOverlay(sessionId),
  };
}

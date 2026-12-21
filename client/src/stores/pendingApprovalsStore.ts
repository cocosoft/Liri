/**
 * PendingApprovals — 全局待审批入口的共享状态（2026-12-12）
 *
 * 缺陷背景（台账 2026-12-02）：`POST /v1/tools/:name/execute` 等**非聊天回合**的调用
 * 触发审批时，后端照常提交 Inbox 卡，但前端只在聊天消息流里按 sessionId 渲染
 * （`InboxBlock`）⇒ 这类卡在 UI 上**没有入口**，只能靠 `POST /v1/inbox/:id/reply`
 * 手工处理，形成"隐形待办"。
 *
 * 本 store 提供「全局待审批」列表与角标计数，数据源是**既有** `GET /v1/inbox`
 * （不带 sessionId 即全量），不新增后端接口、不改审批链路。
 */

import { create } from "zustand";
import { http } from "../services/httpClient";
import { createLogger } from "../utils/logger";
import type { ApiResponse } from "../types/system";

const logger = createLogger("stores:pendingApprovals");

/** 一条待审批项（只保留列表渲染/操作需要的字段） */
export interface PendingApprovalItem {
  id: string;
  title: string;
  message?: string;
  sessionId?: string;
  toolName?: string;
  createdAt?: number;
  /** 2026-12-21：后端按审批 TTL 计算的过期时刻（Unix ms；仅 pending 项有） */
  expiresAt?: number;
  /** 2026-12-19（P0 默认安全）：风险级与工作区内外标记（来自 `inbox_items.metadata`） */
  risk?: string;
  workspaceMarker?: "inside" | "outside" | "no-workspace";
}

/** `/v1/inbox` 列表返回的最小项结构 */
interface RawInboxItem {
  id?: string;
  title?: string;
  message?: string;
  sessionId?: string;
  createdAt?: number;
  expiresAt?: number;
  metadata?: Record<string, unknown>;
}

interface InboxListPayload {
  total?: number;
  items?: RawInboxItem[];
}

export interface PendingApprovalsState {
  /** 面板开关（Header 入口与面板共用） */
  panelOpen: boolean;
  items: PendingApprovalItem[];
  /** 服务端 total（角标用；不受当前页条数影响） */
  total: number;
  loading: boolean;
  loadFailed: boolean;
  openPanel: () => void;
  closePanel: () => void;
  /**
   * 拉取全局待审批列表。
   * @param opts.silent 后台刷新（SSE 事件驱动）——不显示 loading，也不把失败态翻出来
   */
  load: (opts?: { silent?: boolean }) => Promise<void>;
  /**
   * 回复一条待审批（原样返回后端响应）。
   *
   * 「是否真正生效」的判据留在展示层（`isInboxReplyApplied`）——store 不依赖
   * `components/**`（分层方向只能是 components → stores）。
   */
  reply: (id: string, reply: string) => Promise<ApiResponse<unknown>>;
  /** 本地移除一张已落定/已过期的卡（SSE 终态事件即时对齐，不等下一次全量拉取） */
  removeItem: (id: string) => void;
}

/** 按会话分组（保留服务端返回顺序；无 sessionId 的归入 `undefined` 组） */
export function groupPendingApprovalsBySession(
  items: readonly PendingApprovalItem[]
): Array<{ sessionId?: string; items: PendingApprovalItem[] }> {
  const groups = new Map<string, PendingApprovalItem[]>();
  for (const item of items) {
    const key = item.sessionId ?? "";
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.entries()].map(([key, groupItems]) => ({
    ...(key ? { sessionId: key } : {}),
    items: groupItems,
  }));
}

export const usePendingApprovalsStore = create<PendingApprovalsState>()(
  (set, get) => ({
    panelOpen: false,
    items: [],
    total: 0,
    loading: false,
    loadFailed: false,

    openPanel: () => {
      set({ panelOpen: true });
      void get().load();
    },
    closePanel: () => set({ panelOpen: false }),

    load: async (opts) => {
      const silent = opts?.silent === true;
      if (!silent) set({ loading: true, loadFailed: false });
      try {
        const res = await http.get<InboxListPayload>(
          `/v1/inbox?status=pending&type=approval&limit=50`,
        );
        if (!res.ok) {
          if (!silent) set({ loading: false, loadFailed: true });
          return;
        }
        const payload = res.data as InboxListPayload | undefined;
        const items: PendingApprovalItem[] = (payload?.items ?? [])
          .filter(
            (it): it is RawInboxItem & { id: string } =>
              typeof it.id === "string" && it.id !== "",
          )
          .map((it) => {
            const marker = it.metadata?.workspaceMarker;
            return {
              id: it.id,
              title: it.title ?? it.id,
              ...(typeof it.message === "string"
                ? { message: it.message }
                : {}),
              ...(typeof it.sessionId === "string"
                ? { sessionId: it.sessionId }
                : {}),
              ...(typeof it.metadata?.toolName === "string"
                ? { toolName: it.metadata.toolName }
                : {}),
              ...(typeof it.createdAt === "number"
                ? { createdAt: it.createdAt }
                : {}),
              ...(typeof it.expiresAt === "number"
                ? { expiresAt: it.expiresAt }
                : {}),
              ...(typeof it.metadata?.risk === "string"
                ? { risk: it.metadata.risk }
                : {}),
              ...(marker === "inside" ||
              marker === "outside" ||
              marker === "no-workspace"
                ? { workspaceMarker: marker }
                : {}),
            };
          });
        set({
          items,
          total:
            typeof payload?.total === "number" ? payload.total : items.length,
          loading: false,
          loadFailed: false,
        });
      } catch (e) {
        // 网络确实可能断（后端 watch 重启等）⇒ 保留上次列表，仅标记失败态
        logger.warn("加载全局待审批列表失败", { error: String(e) });
        if (!silent) set({ loading: false, loadFailed: true });
      }
    },

    reply: async (id, reply) => {
      try {
        return await http.post<unknown>(
          `/v1/inbox/${encodeURIComponent(id)}/reply`,
          { reply },
        );
      } catch (e) {
        logger.warn("审批回复失败", { inboxId: id, error: String(e) });
        return {
          ok: false,
          error: {
            code: -1,
            message: e instanceof Error ? e.message : String(e),
          },
        };
      }
    },

    removeItem: (id) => {
      const state = get();
      if (!state.items.some((item) => item.id === id)) return;
      const items = state.items.filter((item) => item.id !== id);
      set({
        items,
        total: Math.max(0, state.total - 1),
      });
    },
  }),
);

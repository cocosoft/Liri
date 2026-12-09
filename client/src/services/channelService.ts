import type {
  Channel,
  UpdateChannelRequest,
  ChannelHealth,
  ChannelHealthAggregate,
  ChannelMetricsResponse,
  ChannelSchema,
  ChannelPluginInfo,
  ChannelMonitorStatusResponse,
  ChannelForceReconnectResponse,
  MessageTracesResponse,
  MessageTraceHistoryResponse,
  DeliveryTraceHistoryResponse,
  DeliveryDeadLettersResponse,
  DeliveryStatsResponse,
  DeliveryReplayResponse,
} from "../types";
import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

interface ChannelToggleResponse {
  success: boolean;
  id: string;
  enabled: boolean;
}

interface ChannelDeleteResponse {
  success: boolean;
}

export const channelService = {
  list: async (): Promise<Channel[]> => {
    return http.get<Channel[]>(ENDPOINTS.channels.base);
  },

  get: async (id: string): Promise<Channel> => {
    return http.get<Channel>(ENDPOINTS.channels.byId(id));
  },

  /** 更新渠道配置 */
  update: async (id: string, data: UpdateChannelRequest): Promise<Channel> => {
    return http.put<Channel>(ENDPOINTS.channels.byId(id), data);
  },

  toggle: async (
    id: string,
    enabled: boolean,
  ): Promise<ChannelToggleResponse> => {
    return http.post<ChannelToggleResponse>(ENDPOINTS.channels.toggle(id), {
      enabled,
    });
  },

  delete: async (id: string): Promise<ChannelDeleteResponse> => {
    return http.delete<ChannelDeleteResponse>(ENDPOINTS.channels.byId(id));
  },

  /** 健康检查 */
  health: async (id: string): Promise<ChannelHealth> => {
    return http.get<ChannelHealth>(ENDPOINTS.channels.health(id));
  },

  /** 获取所有通道健康聚合（P2-6 / 4.12） */
  getHealth: async (): Promise<ChannelHealthAggregate> => {
    return http.get<ChannelHealthAggregate>(ENDPOINTS.channels.healthAll);
  },

  /** 获取渠道可观测性指标（消息收发计数/拒绝原因/处理耗时/发送耗时） */
  getMetrics: async (): Promise<ChannelMetricsResponse> => {
    return http.get<ChannelMetricsResponse>(ENDPOINTS.channels.metrics);
  },

  /** 获取全部渠道实时监控快照（五态机/探测/重连计数/错误快照） */
  getMonitorStatus: async (): Promise<ChannelMonitorStatusResponse> => {
    return http.get<ChannelMonitorStatusResponse>(
      ENDPOINTS.channels.monitorStatus,
    );
  },

  /** 强制重连兜底（断开 → 释放 → 重连 → 探测验证） */
  forceReconnect: async (
    channelId: string,
  ): Promise<ChannelForceReconnectResponse> => {
    return http.post<ChannelForceReconnectResponse>(
      ENDPOINTS.channels.monitorForceReconnect,
      { channelId },
    );
  },

  /** 获取最近消息全链路（方案 A：入站→验证→去重→LLM→出站阶段耗时与状态） */
  getMessageTraces: async (
    limit = 50,
    channel?: string,
  ): Promise<MessageTracesResponse> => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (channel) params.set("channel", channel);
    return http.get<MessageTracesResponse>(
      `${ENDPOINTS.channels.messagesTrace}?${params.toString()}`,
    );
  },

  /**
   * 获取**历史**消息链路（入站监视 G2：终态落盘，重启后仍可复盘）
   *
   * @param params.fromMs 起始时间（epoch ms，含）
   * @param params.cursor 下一页游标 `${startedAtMs}:${traceId}`
   */
  getMessageTraceHistory: async (params: {
    fromMs?: number;
    toMs?: number;
    channel?: string;
    status?: "ok" | "fail" | "rejected";
    limit?: number;
    cursor?: string;
  }): Promise<MessageTraceHistoryResponse> => {
    const search = new URLSearchParams();
    search.set("limit", String(params.limit ?? 100));
    if (params.fromMs !== undefined) search.set("from", String(params.fromMs));
    if (params.toMs !== undefined) search.set("to", String(params.toMs));
    if (params.channel) search.set("channel", params.channel);
    if (params.status) search.set("status", params.status);
    if (params.cursor) search.set("cursor", params.cursor);
    return http.get<MessageTraceHistoryResponse>(
      `${ENDPOINTS.channels.messagesTraceHistory}?${search.toString()}`,
    );
  },

  /**
   * 获取**出站**投递轨迹（出站监视 P2：终态 success/failed 落盘）
   *
   * @param params.fromMs 起始时间（epoch ms，含）
   * @param params.cursor 下一页游标 `${startedAtMs}:${deliveryId}`
   */
  getDeliveryTraceHistory: async (params: {
    fromMs?: number;
    toMs?: number;
    channel?: string;
    status?: "success" | "failed";
    limit?: number;
    cursor?: string;
  }): Promise<DeliveryTraceHistoryResponse> => {
    const search = new URLSearchParams();
    search.set("limit", String(params.limit ?? 100));
    if (params.fromMs !== undefined) search.set("from", String(params.fromMs));
    if (params.toMs !== undefined) search.set("to", String(params.toMs));
    if (params.channel) search.set("channel", params.channel);
    if (params.status) search.set("status", params.status);
    if (params.cursor) search.set("cursor", params.cursor);
    return http.get<DeliveryTraceHistoryResponse>(
      `${ENDPOINTS.channels.deliveriesTraceHistory}?${search.toString()}`,
    );
  },

  /** 获取**出站失败死信**列表（出站监视 P2：与轨迹同 deliveryId） */
  getDeliveryDeadLetters: async (params: {
    fromMs?: number;
    toMs?: number;
    channel?: string;
    limit?: number;
  }): Promise<DeliveryDeadLettersResponse> => {
    const search = new URLSearchParams();
    search.set("limit", String(params.limit ?? 100));
    if (params.fromMs !== undefined) search.set("from", String(params.fromMs));
    if (params.toMs !== undefined) search.set("to", String(params.toMs));
    if (params.channel) search.set("channel", params.channel);
    return http.get<DeliveryDeadLettersResponse>(
      `${ENDPOINTS.channels.deliveriesDeadletters}?${search.toString()}`,
    );
  },

  /** 重投一条死信（服务端拒绝不可重投场景：无快照/可能已送达/租户/已重投） */
  replayDeliveryDeadLetter: async (
    deliveryId: string,
  ): Promise<DeliveryReplayResponse> => {
    return http.post<DeliveryReplayResponse>(
      ENDPOINTS.channels.deliveriesDeadletterReplay(deliveryId),
    );
  },

  /** 获取**出站统计**（按渠道聚合失败率/耗时/死信量） */
  getDeliveryStats: async (params: {
    fromMs?: number;
    toMs?: number;
    channel?: string;
  }): Promise<DeliveryStatsResponse> => {
    const search = new URLSearchParams();
    if (params.fromMs !== undefined) search.set("from", String(params.fromMs));
    if (params.toMs !== undefined) search.set("to", String(params.toMs));
    if (params.channel) search.set("channel", params.channel);
    const suffix = search.toString();
    return http.get<DeliveryStatsResponse>(
      `${ENDPOINTS.channels.deliveriesStats}${suffix ? `?${suffix}` : ""}`,
    );
  },

  /** 获取渠道字段渲染 schema（4.1：后端单一来源，前端表单渲染依据） */
  getSchema: async (): Promise<ChannelSchema> => {
    return http.get<ChannelSchema>(ENDPOINTS.channels.schema);
  },

  /** 应用配置（触发 Gateway 重载） */
  applyConfig: async (): Promise<{ success: boolean }> => {
    return http.post<{ success: boolean }>(ENDPOINTS.channels.configApply);
  },

  /** 获取已安装的渠道插件列表 */
  listPlugins: async (): Promise<ChannelPluginInfo[]> => {
    return http.get<ChannelPluginInfo[]>(ENDPOINTS.channels.plugins);
  },

  /** 安装渠道插件 */
  installPlugin: async (
    packageName: string,
  ): Promise<{ success: boolean; name: string; version: string }> => {
    return http.post<{ success: boolean; name: string; version: string }>(
      ENDPOINTS.channels.pluginsInstall,
      { package: packageName },
    );
  },

  /** 获取 weixin-cli 状态（含二维码扫码信息） */
  getWechatCliStatus: async (): Promise<{
    success: boolean;
    data: {
      state: string;
      installed: boolean;
      running: boolean;
      qrBase64: string | null;
      qrRaw: string | null;
      lastError: string | null;
      pid: number | null;
      uptimeSec: number | null;
    };
  }> => {
    return http.get(ENDPOINTS.wechat.cliStatus);
  },
};

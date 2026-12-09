export type ChannelType =
  | "wecom"
  | "feishu"
  | "dingtalk"
  | "wechat"
  | "qq"
  | "telegram"
  | "discord"
  | "slack"
  | "line"
  | "whatsapp"
  | "signal"
  | "matrix"
  | "irc"
  | "nostr"
  | "email"
  | "sms"
  | "webhook"
  | "googlechat"
  | "msteams"
  | "zalo"
  | "yuanbao"
  | "facebook"
  | "twitter"
  | "mattermost"
  | "bluebubbles";

export interface Channel {
  id: string;
  name: string;
  type: ChannelType;
  enabled: boolean;
  connected: boolean;
  registered: boolean;
  status?: "online" | "offline" | "error";
  messageCount?: number;
  errorCount?: number;
  config?: Record<string, unknown>;
  /**
   * 需用户重填的凭据字段名（GET /v1/channels 回显）
   *
   * 密文损坏（如渠道加密密钥曾重建）时后端跳过坏字段并在此回报；
   * 非空 ⇒ 该渠道凭据不可读，必须重填后才能连接。
   */
  unreadableCredentialFields?: string[];
  lastActive?: number;
}

export interface ChannelFormData {
  name?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface UpdateChannelRequest {
  name?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface ChannelHealth {
  channelId: string;
  connected: boolean;
  healthy: boolean;
  latencyMs?: number;
  messageCount: number;
  errorCount: number;
  lastHeartbeatAt?: number;
}

/** 所有通道健康聚合（GET /v1/channels/health，P2-6 / 4.12） */
export interface ChannelHealthAggregate {
  channels: Array<{
    channelId: string;
    healthy: boolean;
    connected: boolean;
    latencyMs: number;
    status: string;
    error?: string;
  }>;
  stats: {
    total: number;
    healthy: number;
    unhealthy: number;
    overallStatus: string;
  };
}

/** 渠道可观测性指标条目（GET /v1/channels/metrics，key 形如 `name{label=k,v}`） */
export interface ChannelMetricEntry {
  key: string;
  value?: number;
  count?: number;
  sum?: number;
  buckets?: Record<string, number>;
  quantiles?: Record<string, number>;
}

/** 渠道可观测性指标响应体（GET /v1/channels/metrics） */
export interface ChannelMetricsResponse {
  metrics: ChannelMetricEntry[];
  updatedAt: number;
}

/** 渠道运行时五态（GET /v1/channels/monitor/*，ChannelRealtimeMonitor） */
export type ChannelRuntimeStatus =
  "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

/** 单渠道实时状态快照（GET /v1/channels/monitor/status） */
export interface ChannelRuntimeStatusInfo {
  channelId: string;
  type: string;
  enabled: boolean;
  status: ChannelRuntimeStatus;
  /** null = 尚未探测过 */
  healthy: boolean | null;
  latencyMs: number | null;
  lastMessageAt: number | null;
  uptimeMs: number;
  reconnectCount: number;
  lastProbeAt: number | null;
  lastError: string | null;
  /** 最近错误尾部快照（最多 2000 字符），诊断断连原因 */
  lastErrorSnapshot: string | null;
}

/** 渠道实时监控响应体（GET /v1/channels/monitor/status） */
export interface ChannelMonitorStatusResponse {
  channels: ChannelRuntimeStatusInfo[];
  updatedAt: number;
}

/** 渠道实时监控 SSE 事件（GET /v1/channels/monitor/stream） */
export interface ChannelMonitorEvent {
  type: "status_change" | "reconnecting" | "recovered" | "probe_failed";
  channelId: string;
  timestamp: number;
  data?: Record<string, unknown>;
}

/** 强制重连响应体（POST /v1/channels/monitor/force-reconnect） */
export interface ChannelForceReconnectResponse {
  channelId: string;
  recovered: boolean;
  error?: string;
}

/** 消息链路阶段状态（方案 A：消息级全链路追踪） */
export type MessageTraceStageStatus = "ok" | "fail" | "skip";

/** 单个链路阶段记录 */
export interface MessageTraceStage {
  /** 阶段名（frame_check / dedup / rate_limit / session / llm / outbound） */
  name: string;
  status: MessageTraceStageStatus;
  atMs: number;
  durationMs?: number;
  detail?: string;
}

/** 消息整体状态 */
export type MessageTraceStatus = "inflight" | "ok" | "fail" | "rejected";

/** 单条消息的全链路追踪记录 */
export interface MessageTrace {
  traceId: string;
  channelName: string;
  messageId: string;
  sessionId?: string;
  senderId?: string;
  contentPreview: string;
  startedAtMs: number;
  finishedAtMs?: number;
  totalMs?: number;
  status: MessageTraceStatus;
  error?: string;
  stages: MessageTraceStage[];
}

/** 最近消息链路响应体（GET /v1/channels/messages/trace） */
export interface MessageTracesResponse {
  traces: MessageTrace[];
  total: number;
  updatedAt: number;
}

/** 历史消息链路响应体（GET /v1/channels/messages/trace/history，入站监视 G2） */
export interface MessageTraceHistoryResponse {
  traces: MessageTrace[];
  total: number;
  /** 下一页游标 `${startedAtMs}:${traceId}`；`null` = 已到末页 */
  nextCursor: string | null;
  updatedAt: number;
}

/** 出站投递终态（2026-12-09，出站监视 P2） */
export type DeliveryTraceStatus = "success" | "failed";

/** 单次出站投递轨迹（`channel_delivery_traces`） */
export interface DeliveryTrace {
  deliveryId: string;
  channel: string;
  chatId?: string;
  threadId?: string;
  ownerKey?: string;
  /** 请求格式（text / markdown / interactive） */
  format: string;
  /** 实际落地格式（降级后） */
  actualFormat: string;
  status: DeliveryTraceStatus;
  error?: string;
  durationMs: number;
  fallbackSteps: string[];
  contentPreview: string;
  startedAtMs: number;
  finishedAtMs: number;
}

/** 出站轨迹历史响应体（GET /v1/channels/deliveries/trace/history） */
export interface DeliveryTraceHistoryResponse {
  traces: DeliveryTrace[];
  total: number;
  /** 下一页游标 `${startedAtMs}:${deliveryId}`；`null` = 已到末页 */
  nextCursor: string | null;
  updatedAt: number;
}

/** 死信不可重投原因（服务端判定） */
export type DeliveryReplayBlockedReason =
  "no_payload" | "ambiguous" | "tenant_unsupported" | "already_replayed";

/** 出站失败死信（`channel_delivery_deadletter`） */
export interface DeliveryDeadLetter {
  deliveryId: string;
  channel: string;
  target: string;
  ownerKey?: string;
  error?: string;
  contentPreview: string;
  attempts: number;
  createdAtMs: number;
  /** 已重投时间（无 ⇒ 未重投） */
  replayedAtMs?: number;
  /** 是否可重投（服务端统一判定） */
  replayable: boolean;
  replayBlockedReason?: DeliveryReplayBlockedReason;
}

/** 死信重投响应体（POST /v1/channels/deliveries/deadletters/:id/replay） */
export interface DeliveryReplayResponse {
  success: boolean;
  replayedAt?: number;
}

/** 死信列表响应体（GET /v1/channels/deliveries/deadletters） */
export interface DeliveryDeadLettersResponse {
  deadLetters: DeliveryDeadLetter[];
  total: number;
  updatedAt: number;
}

/** 单渠道出站统计（GET /v1/channels/deliveries/stats） */
export interface DeliveryChannelStats {
  channel: string;
  total: number;
  success: number;
  failed: number;
  /** 失败率 0–1 */
  failureRate: number;
  avgDurationMs: number;
  lastFailureAtMs?: number;
  deadLetters: number;
}

/** 出站统计响应体（GET /v1/channels/deliveries/stats） */
export interface DeliveryStatsResponse {
  channels: DeliveryChannelStats[];
  total: number;
  success: number;
  failed: number;
  deadLetters: number;
  updatedAt: number;
}

/** 渠道配置字段定义（GET /v1/channels/schema，4.1：后端单一来源） */
export interface PlatformFieldDef {
  key: string;
  label: string;
  placeholder: string;
  type: "text" | "password" | "number";
  required?: boolean;
}

/** 渠道字段渲染 schema 响应体 */
export interface ChannelSchema {
  platforms: Record<string, PlatformFieldDef[]>;
  generic: PlatformFieldDef[];
}

export interface ChannelPluginInfo {
  name: string;
  version: string;
  installed: boolean;
  installedAt?: number;
}

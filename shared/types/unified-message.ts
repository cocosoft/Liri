/**
 * 会话消息模型（`UnifiedMessage` 家族），2026-12-01（packages 独立化 P2）
 *
 * 迁移自 `packages/service/src/session/types/UnifiedMessage.ts`：`packages/channels` 的消息路由
 * 需要 `MessageType` / `MessageRole`，而 service 已依赖 channels ⇒ 包级双向依赖。
 * 整表下沉 `shared/` 后 channels 不再依赖 service；service 侧按原路径**再导出**，消费者零改动。
 * 本文件纯枚举/接口，零 I/O、零上游依赖。
 */
import type { TodoBlockData } from './todo-block';
// 工具调用状态引用**唯一事实源**（`shared/types/tool-call-status.ts`；历史定义在 `execution/types.ts`），
// 不再复写"运行/完成/失败"三值联合（与 `ToolCallSpec.status` 同类型，防 G14 分叉回流）。
import type { ToolCallStatus } from './tool-call-status';

/**
 * 消息类型枚举
 *
 * @see {@link DataMessageType}（协议/存储向模型；与领域模型形状不等价，勿直接互换）
 */
export enum MessageType {
  USER = 'user',
  ASSISTANT = 'assistant',
  SYSTEM = 'system',
  TOOL_USE = 'tool_use',
  TOOL_RESULT = 'tool_result',
  PROGRESS = 'progress',
  EMBEDDING = 'embedding',
  ERROR = 'error',
}

/**
 * 消息角色枚举
 *
 * @see {@link DataMessageRole}（协议/存储向模型；与领域模型形状不等价，勿直接互换）
 */
export enum MessageRole {
  USER = 'user',
  ASSISTANT = 'assistant',
  SYSTEM = 'system',
  TOOL = 'tool',
}

/**
 * 内容块类型
 *
 * @see {@link DataContentBlock}（协议/存储向模型；与领域模型形状不等价，勿直接互换）
 */
export enum ContentBlockType {
  TEXT = 'text',
  IMAGE = 'image',
  TOOL_USE = 'tool_use',
  TOOL_RESULT = 'tool_result',
}

/**
 * 文本内容块
 */
export interface TextContentBlock {
  type: ContentBlockType.TEXT;
  text: string;
}

/**
 * 图片内容块
 */
export interface ImageContentBlock {
  type: ContentBlockType.IMAGE;
  source: {
    type: 'base64' | 'url';
    media_type: string;
    data?: string;
    url?: string;
  };
}

/**
 * 工具使用内容块
 */
export interface ToolUseContentBlock {
  type: ContentBlockType.TOOL_USE;
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/**
 * 工具结果内容块
 */
export interface ToolResultContentBlock {
  type: ContentBlockType.TOOL_RESULT;
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

/**
 * 内容块联合类型
 */
export type ContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | ToolUseContentBlock
  | ToolResultContentBlock;

/**
 * 消息元数据
 */
export interface MessageMetadata {
  toolCallId?: string;
  toolName?: string;
  parentMessageId?: string;
  tokenCount?: number;
  model?: string;
  completionTokens?: number;
  promptTokens?: number;
  finishReason?: string;
  tool_calls?: Array<Record<string, unknown>>;
  /** A-7（2026-08-23）：事件写入失败标记——投影消息需对账修复（T-D 消费） */
  pendingRepair?: boolean;
}

/**
 * 前端消息块类型
 */
export interface FrontendMessageBlock {
  id: string;
  type: 'text' | 'thinking' | 'tool_call' | 'status' | 'todo' | 'inbox';
  content: string;
  toolCall?: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    result?: unknown;
    status?: ToolCallStatus;
  };
  status?: string;
  isStreaming?: boolean;
  /** 仅在 type='todo' 时存在 */
  todoData?: TodoBlockData;
  /** 仅在 type='inbox' 时存在 */
  inboxData?: InboxBlockData;
}

/** Inbox 审批卡片数据（前后端共享） */
export interface InboxBlockData {
  inboxId: string;
  type: 'approval' | 'question' | 'authorization';
  title: string;
  content: string;
  status: 'pending' | 'replied' | 'expired';
  actions: Array<{
    label: string;
    reply: string;
    style: 'primary' | 'danger' | 'secondary';
  }>;
  channelSource?: string;
  expiresAt?: number;
}

/**
 * 统一消息接口
 *
 * @see {@link DataMessage}（协议/存储向模型；与领域模型形状不等价，勿直接互换）
 */
export interface UnifiedMessage {
  id: string;
  sessionId: string;
  type: MessageType;
  role: MessageRole;
  content: string | ContentBlock[];
  parentUuid?: string;
  timestamp: number;
  /** 流式开始时间（毫秒，1.6：与 timestamp 完成时间区分，导出显示开始时间与耗时） */
  startedAt?: number;
  metadata?: MessageMetadata;
  blocks?: FrontendMessageBlock[];
  /** 流式响应结束原因 */
  finishReason?: string;
  /** 投影版本戳（P1-6/G8/N11）：写盘时刻的会话全局事件 seq，随消息对象常驻以过 compact */
  lastEventSeq?: number;
}

/**
 * 用户消息
 */
export interface UserMessage extends UnifiedMessage {
  type: MessageType.USER;
  role: MessageRole.USER;
}

/**
 * 助手消息
 */
export interface AssistantMessage extends UnifiedMessage {
  type: MessageType.ASSISTANT;
  role: MessageRole.ASSISTANT;
}

/**
 * 工具使用消息
 */
export interface ToolUseMessage extends UnifiedMessage {
  type: MessageType.TOOL_USE;
  role: MessageRole.TOOL;
  metadata: MessageMetadata & {
    toolCallId: string;
    toolName: string;
  };
}

/**
 * 工具结果消息
 */
export interface ToolResultMessage extends UnifiedMessage {
  type: MessageType.TOOL_RESULT;
  role: MessageRole.TOOL;
  metadata: MessageMetadata & {
    toolCallId: string;
    is_error?: boolean;
  };
}

/**
 * 进度消息
 */
export interface ProgressMessage extends UnifiedMessage {
  type: MessageType.PROGRESS;
  role: MessageRole.ASSISTANT;
  metadata: MessageMetadata & {
    progress: number;
    total?: number;
    unit?: string;
  };
}

/**
 * 消息查询选项
 */
export interface MessageQueryOptions {
  limit?: number;
  offset?: number;
  startDate?: number;
  endDate?: number;
  types?: MessageType[];
  roles?: MessageRole[];
  parentUuid?: string;
}

/**
 * 消息创建参数
 */
export interface CreateMessageParams {
  sessionId: string;
  type: MessageType;
  role: MessageRole;
  content: string | ContentBlock[];
  parentUuid?: string;
  metadata?: MessageMetadata;
}

/**
 * SDK消息类型（用于远程通信）
 */
export interface SDKMessage {
  type: string;
  sessionId?: string;
  message?: UnifiedMessage;
  data?: unknown;
  timestamp?: number;
}

/**
 * 控制消息类型
 */
export type ControlMessage =
  | SDKControlRequest
  | SDKControlResponse
  | SDKControlCancelRequest;

/**
 * SDK控制请求
 */
export interface SDKControlRequest {
  type: 'control_request';
  requestId: string;
  action: string;
  params?: Record<string, unknown>;
}

/**
 * SDK控制响应
 */
export interface SDKControlResponse {
  type: 'control_response';
  requestId: string;
  success: boolean;
  result?: unknown;
  error?: string;
}

/**
 * SDK控制取消请求
 */
export interface SDKControlCancelRequest {
  type: 'control_cancel';
  requestId: string;
  reason?: string;
}

/**
 * 权限请求
 */
export interface PermissionRequest {
  requestId: string;
  toolName: string;
  params: Record<string, unknown>;
  timestamp: number;
}

/**
 * 权限响应
 */
export interface PermissionResponse {
  requestId: string;
  approved: boolean;
  reason?: string;
}

/**
 * MessageService 路由消息类型与服务接口（P2 切片 47 / issue #1802 自 MessageService.ts 抽出）
 */
import type {
  Message,
  ContentBlock,
  NormalizedMessage,
  MessageCategory,
  MessageAttachment,
} from '@modules/session/types/message';
import {
  MessageRole,
  MessageStatus,
  MessagePriority,
} from '@modules/session/types/message';
import type { ToolUse, ToolResult } from '@modules/session/types/tool';

/**
 * 消息路由目标
 */
export type MessageRouteTarget =
  | 'user'
  | 'assistant'
  | 'system'
  | 'tool'
  | 'external'
  | 'broadcast';

/**
 * 消息路由信息
 */
export interface MessageRouteInfo {
  target: MessageRouteTarget;
  targetId?: string;
  priority: MessagePriority;
  timestamp: number;
  deliveryAttempts: number;
  delivered: boolean;
  deliveredAt?: number;
}

/**
 * 增强消息接口
 */
export interface EnhancedMessage extends Message {
  status?: MessageStatus;
  priority?: MessagePriority;
  category?: MessageCategory;
  attachments?: MessageAttachment[];
  routeInfo?: MessageRouteInfo;
  processingTime?: number;
  errorDetails?: Record<string, unknown>;
  relatedMessageId?: string;
}

/**
 * 消息服务接口
 */
export interface MessageService {
  /**
   * 创建用户消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  createUserMessage(
    content: string,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message;

  /**
   * 创建助手消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  createAssistantMessage(
    content: string | ContentBlock[],
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
      /** P0 根治（2026-08-14）：自定义消息 ID（前端 assistantId 透传复用） */
      id?: string;
    }
  ): Message;

  /**
   * 创建工具使用消息
   * @param toolUse 工具使用
   * @param options 选项
   * @returns 消息对象
   */
  createToolUseMessage(
    toolUse: ToolUse,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message;

  /**
   * 创建工具结果消息
   * @param toolResult 工具结果
   * @param options 选项
   * @returns 消息对象
   */
  createToolResultMessage(
    toolResult: ToolResult,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message;

  /**
   * 创建系统消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  createSystemMessage(
    content: string,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message;

  /**
   * 规范化消息列表
   * @param messages 消息列表
   * @returns 规范化的消息列表
   */
  normalizeMessages(messages: Message[]): NormalizedMessage[];

  /**
   * 合并消息
   * @param messages 消息列表
   * @returns 合并后的消息列表
   */
  mergeMessages(messages: Message[]): Message[];

  /**
   * 过滤消息
   * @param messages 消息列表
   * @param filter 过滤条件
   * @returns 过滤后的消息列表
   */
  filterMessages(
    messages: Message[],
    filter: (message: Message) => boolean
  ): Message[];

  /**
   * 搜索消息
   * @param messages 消息列表
   * @param query 搜索查询
   * @returns 搜索结果
   */
  searchMessages(messages: Message[], query: string): Message[];

  /**
   * 计算消息长度
   * @param message 消息对象
   * @returns 消息长度
   */
  calculateMessageLength(message: Message): number;

  /**
   * 计算消息列表长度
   * @param messages 消息列表
   * @returns 消息列表长度
   */
  calculateMessagesLength(messages: Message[]): number;

  /**
   * 提取消息内容
   * @param message 消息对象
   * @returns 提取的内容
   */
  extractMessageContent(message: Message): string;

  /**
   * 验证消息
   * @param message 消息对象
   * @returns 验证结果
   */
  validateMessage(message: Message): boolean;

  /**
   * 验证消息列表
   * @param messages 消息列表
   * @returns 验证结果
   */
  validateMessages(messages: Message[]): boolean;

  /**
   * 创建增强消息
   * @param role 消息角色
   * @param content 消息内容
   * @param options 选项
   * @returns 增强消息对象
   */
  createEnhancedMessage(
    role: MessageRole,
    content: string | ContentBlock[],
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
      status?: MessageStatus;
      priority?: MessagePriority;
      category?: MessageCategory;
      attachments?: MessageAttachment[];
      routeInfo?: MessageRouteInfo;
      processingTime?: number;
      errorDetails?: Record<string, unknown>;
      relatedMessageId?: string;
      toolUse?: ToolUse;
      toolResult?: ToolResult;
    }
  ): EnhancedMessage;

  /**
   * 验证增强消息
   * @param message 增强消息对象
   * @returns 验证结果
   */
  validateEnhancedMessage(message: EnhancedMessage): boolean;

  /**
   * 分类消息
   * @param content 消息内容
   * @param role 消息角色
   * @returns 消息分类
   */
  categorizeMessage(
    content: string | ContentBlock[],
    role: MessageRole
  ): MessageCategory;

  /**
   * 格式化消息
   * @param message 消息对象
   * @returns 格式化的消息字符串
   */
  formatMessage(message: Message): string;

  /**
   * 序列化消息
   * @param message 消息对象
   * @returns 序列化的消息字符串
   */
  serializeMessage(message: Message): string;

  /**
   * 反序列化消息
   * @param data 序列化的消息字符串
   * @returns 消息对象
   */
  deserializeMessage(data: string): Message;

  /**
   * 计算消息优先级
   * @param content 消息内容
   * @param role 消息角色
   * @returns 消息优先级
   */
  calculatePriority(
    content: string | ContentBlock[],
    role: MessageRole
  ): MessagePriority;

  /**
   * 添加消息附件
   * @param message 增强消息对象
   * @param attachment 附件
   * @returns 更新后的增强消息对象
   */
  addAttachment(
    message: EnhancedMessage,
    attachment: MessageAttachment
  ): EnhancedMessage;

  /**
   * 移除消息附件
   * @param message 增强消息对象
   * @param attachmentId 附件ID
   * @returns 更新后的增强消息对象
   */
  removeAttachment(
    message: EnhancedMessage,
    attachmentId: string
  ): EnhancedMessage;

  /**
   * 更新消息状态
   * @param message 增强消息对象
   * @param status 消息状态
   * @param errorDetails 错误详情
   * @returns 更新后的增强消息对象
   */
  updateMessageStatus(
    message: EnhancedMessage,
    status: MessageStatus,
    errorDetails?: Record<string, unknown>
  ): EnhancedMessage;

  /**
   * 路由消息
   * @param message 增强消息对象
   * @param target 路由目标
   * @param targetId 目标ID
   * @returns 更新后的增强消息对象
   */
  routeMessage(
    message: EnhancedMessage,
    target: MessageRouteTarget,
    targetId?: string
  ): EnhancedMessage;

  /**
   * 统计消息
   * @param messages 消息列表
   * @param criteria 统计条件
   * @returns 统计结果
   */
  countMessages(
    messages: Message[],
    criteria?: (message: Message) => boolean
  ): number;

  /**
   * 批量创建消息
   * @param messages 消息创建参数列表
   * @returns 消息对象列表
   */
  batchCreateMessages(
    messages: Array<Omit<Message, 'id' | 'createdAt' | 'updatedAt'>>
  ): Message[];

  /**
   * 批量更新消息
   * @param messages 消息对象列表
   * @returns 更新后的消息对象列表
   */
  batchUpdateMessages(messages: Message[]): Message[];

  /**
   * 批量删除消息
   * @param messageIds 消息ID列表
   * @returns 删除结果
   */
  batchDeleteMessages(messageIds: string[]): boolean;
}

/**
 * 消息服务实现
 */

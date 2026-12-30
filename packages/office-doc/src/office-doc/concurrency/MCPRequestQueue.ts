/**
 * MCP 请求并发队列
 * 读请求优先 + 并发上限 + 超时控制 + 满队拒绝（>10 待处理）
 *
 * 2026-12-19（OFF-11）：修复为真实队列 ——
 * - 之前 enqueue 只把请求 push 进 readQueue/writeQueue 却直接并发执行所有请求，
 *   队列数组从未被消费，也没有并发上限与读优先；
 * - 现按 `maxConcurrent` 调度，读队列优先于写队列；
 * - 超时覆盖「排队 + 执行」；等待中的请求超时时移出队列并立即释放计数；
 *   执行中的请求超时只拒绝调用方（executor 不支持取消），槽位待其结束后释放；
 * - `flush()` 拒绝所有等待中的请求（不再静默丢弃导致调用方永久 pending）。
 */

import { AppError } from '@openliri/infra/error/types';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import type { MCPRequest, MCPRequestType, MCPResponse } from '../types';

const logger = getLogger('doc:concurrency');

/** 请求超时配置（毫秒） */
const TIMEOUTS: Record<MCPRequestType, number> = {
  read: 15000, // 15s
  write: 30000, // 30s
  render: 60000, // 60s
};

/** 最大待处理请求数（排队 + 执行中） */
const MAX_PENDING = 10;

/** 默认并发执行上限 */
const MCP_QUEUE_MAX_CONCURRENT = 4;

export interface MCPRequestQueueOptions {
  maxPending?: number;
  maxConcurrent?: number;
  /** 测试注入：覆盖单类型超时（毫秒） */
  timeouts?: Partial<Record<MCPRequestType, number>>;
}

interface QueuedTask {
  request: MCPRequest;
  resolve: (response: MCPResponse) => void;
  reject: (reason: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
  /** 已对调用方 settle（超时/执行完成/flush） */
  settled: boolean;
  /** 是否已开始执行（决定超时时是否留在 active 槽位） */
  running: boolean;
}

function queueFullError(): AppError {
  return new AppError(
    'MCP 请求队列已满，请稍后重试',
    'EXECUTION' as any,
    'LOW' as any,
    'DOC_QUEUE_FULL'
  );
}

function timeoutError(request: MCPRequest, timeoutMs: number): AppError {
  return new AppError(
    `MCP 请求超时 (${request.type}, ${timeoutMs / 1000}s)`,
    'EXECUTION' as any,
    'MEDIUM' as any,
    'DOC_COMMAND_FAILED'
  );
}

/**
 * MCP 请求队列
 * 不修改 StdioTransport 或 MCPConnectionManager 的公共接口
 */
export class MCPRequestQueue {
  private readonly maxPending: number;
  private readonly maxConcurrent: number;
  private readonly timeouts: Record<MCPRequestType, number>;
  private readQueue: QueuedTask[] = [];
  private writeQueue: QueuedTask[] = [];
  /** 已入队未 settle 的请求数（排队 + 执行中） */
  private pendingCount = 0;
  /** 正在执行的请求数 */
  private activeCount = 0;
  /** D-1：由 DocModule 注入的真实 MCP 调用执行器（未注入时请求显式失败，不做假成功） */
  private executor: ((request: MCPRequest) => Promise<MCPResponse>) | null =
    null;

  constructor(options: MCPRequestQueueOptions = {}) {
    this.maxPending = options.maxPending ?? MAX_PENDING;
    this.maxConcurrent = options.maxConcurrent ?? MCP_QUEUE_MAX_CONCURRENT;
    this.timeouts = { ...TIMEOUTS, ...options.timeouts };
  }

  /**
   * 注入 MCP 请求执行器（DocModule 初始化时调用）
   */
  setExecutor(executor: (request: MCPRequest) => Promise<MCPResponse>): void {
    this.executor = executor;
  }

  /**
   * 入队一个 MCP 请求
   * 读请求优先调度，满队时立即拒绝
   */
  enqueue(request: MCPRequest): Promise<MCPResponse> {
    if (this.pendingCount >= this.maxPending) {
      return Promise.reject(queueFullError());
    }

    const timeoutMs = this.timeouts[request.type] ?? TIMEOUTS.write;
    return new Promise<MCPResponse>((resolve, reject) => {
      const task: QueuedTask = {
        request,
        resolve,
        reject,
        settled: false,
        running: false,
      };
      task.timer = setTimeout(
        () => this.handleTimeout(task, timeoutMs),
        timeoutMs
      );

      const queue = request.type === 'read' ? this.readQueue : this.writeQueue;
      queue.push(task);
      this.pendingCount++;

      logger.debug('MCP 请求入队', {
        id: request.id,
        type: request.type,
        pendingCount: this.pendingCount,
      });

      this.pump();
    });
  }

  /**
   * 获取当前待处理请求数（排队 + 执行中）
   */
  getPendingCount(): number {
    return this.pendingCount;
  }

  /**
   * 获取各队列等待数量
   */
  getQueueSizes(): { read: number; write: number } {
    return {
      read: this.readQueue.length,
      write: this.writeQueue.length,
    };
  }

  /**
   * 清空所有等待中的请求（执行中的请求不受影响）。
   * 等待中的调用方会被显式拒绝，不会永久挂起。
   */
  flush(): void {
    const waiting = [...this.readQueue, ...this.writeQueue];
    this.readQueue = [];
    this.writeQueue = [];
    for (const task of waiting) {
      if (task.timer) clearTimeout(task.timer);
      if (task.settled) continue;
      task.settled = true;
      this.pendingCount--;
      task.reject(
        new AppError(
          `MCP 请求队列已清空，未执行：${task.request.id}`,
          'EXECUTION' as any,
          'LOW' as any,
          'DOC_COMMAND_FAILED'
        )
      );
    }
  }

  /** 取下一个待执行任务：读队列优先 */
  private dequeue(): QueuedTask | undefined {
    return this.readQueue.shift() ?? this.writeQueue.shift();
  }

  /** 在并发上限内持续调度 */
  private pump(): void {
    while (this.activeCount < this.maxConcurrent) {
      const task = this.dequeue();
      if (!task) return;
      this.runTask(task);
    }
  }

  private runTask(task: QueuedTask): void {
    task.running = true;
    this.activeCount++;
    void this.executeTask(task);
  }

  private handleTimeout(task: QueuedTask, timeoutMs: number): void {
    if (task.settled) return;
    task.settled = true;
    task.reject(timeoutError(task.request, timeoutMs));
    if (!task.running) {
      // 还在排队：移出队列并立即释放计数
      this.removeWaiting(task);
      this.pendingCount--;
    }
    // 执行中：槽位由 executeTask 的 finally 在 executor 结束后释放
  }

  private removeWaiting(task: QueuedTask): void {
    const queue =
      task.request.type === 'read' ? this.readQueue : this.writeQueue;
    const index = queue.indexOf(task);
    if (index >= 0) queue.splice(index, 1);
  }

  /**
   * 执行请求（实际调用由 DocModule 注入）
   * D-1 修复：执行真实 MCP 调用（由 DocModule 注入 executor）；未注入时不再假装成功，
   * 而是显式失败，避免"假成功"误导上层流程
   */
  private async executeTask(task: QueuedTask): Promise<void> {
    const { request } = task;
    const executor = this.executor;
    const start = Date.now();
    try {
      if (!executor) {
        throw new AppError(
          `MCP 请求未执行（executor 未注入）: ${request.id}`,
          'EXECUTION' as any,
          'HIGH' as any,
          'DOC_COMMAND_FAILED'
        );
      }
      const result = await executor(request);
      if (!task.settled) {
        task.settled = true;
        task.resolve({
          requestId: request.id,
          success: result.success !== false,
          duration: Date.now() - start,
          ...(result as object),
        } as MCPResponse);
      }
    } catch (err) {
      if (!task.settled) {
        task.settled = true;
        if (executor) {
          logger.warn('MCP 请求执行失败', {
            id: request.id,
            error: String(err),
          });
        }
        task.reject(err);
      }
    } finally {
      if (task.timer) clearTimeout(task.timer);
      this.activeCount--;
      this.pendingCount--;
      this.pump();
    }
  }
}

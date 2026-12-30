// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * A2A 任务存取（D3）
 *
 * **定位与边界（重要）**：本存储只缓存**同步委派**的结果，供 `tasks/get` 在
 * 同一进程内回查；它**不是**后台任务账本 —— 本实现不启动任何后台任务循环、
 * 不做跨轮计数，故不适用 R08-001（跨重启状态持久化）。
 * 进程重启后旧任务不可查，客户端应按 §3.4「终态不可重启、细化请求新建任务」重新发起。
 */

import { randomUUID } from 'node:crypto';
import { handleError } from '@openliri/infra/error';
import {
  isTerminalState,
  type A2AArtifact,
  type A2AMessage,
  type A2AStreamResponse,
  type A2ATask,
  type A2ATaskState,
} from './types';

/** 完成后保留的任务条目上限（防内存无界增长） */
const MAX_RETAINED_TASKS = 200;

export class A2ATaskStore {
  /** taskId → Task（插入序即创建序；超限时只淘汰终态任务，活跃任务保留） */
  private tasks = new Map<string, A2ATask>();
  /** #2700：已淘汰终态任务计数（观测用） */
  private evictedCount = 0;

  /**
   * 任务事件订阅者（T4 批次 C）。
   *
   * `Map<taskId, Set<listener>>`；**广播按快照遍历** ⇒ 单个监听器抛错不影响其余
   * （spec §3.5.2：多流并发 + 关闭单流不得影响其它流）。
   */
  private listeners = new Map<
    string,
    Set<(event: A2AStreamResponse) => void>
  >();

  /** 订阅某任务的状态事件；返回**幂等**退订函数（批次 C） */
  subscribe(
    taskId: string,
    listener: (event: A2AStreamResponse) => void
  ): () => void {
    let set = this.listeners.get(taskId);
    if (!set) {
      set = new Set();
      this.listeners.set(taskId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(taskId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(taskId);
    };
  }

  /** 广播（内部）：**快照**遍历 + 逐监听器隔离（单个抛错不影响其余） */
  private publish(taskId: string, event: A2AStreamResponse): void {
    const set = this.listeners.get(taskId);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch (error) {
        // @ignore-catch — 订阅者（SSE 写帧）失败**不得**打断任务状态推进或其它订阅者
        handleError(error, {
          module: 'agent:a2a',
          action: 'task-stream-publish',
          context: { taskId },
        });
      }
    }
  }

  /** 以**当前状态**构造 `TaskStatusUpdateEvent`（§4.2.1）并广播 */
  private publishStatus(task: A2ATask): void {
    this.publish(task.id, {
      statusUpdate: {
        taskId: task.id,
        contextId: task.contextId,
        status: task.status,
      },
    });
  }

  /** 新建任务（§3.4：新任务才能承载新工作，终态任务永不复用） */
  create(contextId?: string): A2ATask {
    const task: A2ATask = {
      id: randomUUID(),
      contextId: contextId ?? randomUUID(),
      status: {
        state: 'TASK_STATE_SUBMITTED',
        timestamp: new Date().toISOString(),
      },
      artifacts: [],
      history: [],
    };
    this.tasks.set(task.id, task);
    this.evictIfNeeded();
    return task;
  }

  get(taskId: string): A2ATask | undefined {
    return this.tasks.get(taskId);
  }

  list(): A2ATask[] {
    return [...this.tasks.values()];
  }

  /**
   * 更新状态与产物。
   *
   * @param metadata D5（2026-11-21）：可选的任务级 metadata 合并（同时写最后一条消息）。
   *   由委派路由在**同一写入**里带上 `liri.*`（消息级写入 + 任务级汇总同源），
   *   使事后 `GET /v1/a2a/tasks/{id}` 能读到（`a2a-acp-uncertainty-field.md` §7）。
   * @throws Error 若任务已处于终态（§3.4 不可重启）或不存在
   */
  complete(
    taskId: string,
    state: A2ATaskState,
    artifacts: A2AArtifact[],
    message?: A2AMessage,
    metadata?: Record<string, unknown>
  ): A2ATask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (isTerminalState(task.status.state)) {
      throw new Error(
        `任务已处于终态（${task.status.state}），不可重启：${taskId}`
      );
    }

    task.status = { state, timestamp: new Date().toISOString(), message };
    if (artifacts.length > 0) task.artifacts = artifacts;
    if (message) task.history = [...(task.history ?? []), message];
    if (metadata && Object.keys(metadata).length > 0) {
      task.metadata = { ...(task.metadata ?? {}), ...metadata };
      const last = task.history?.[(task.history?.length ?? 0) - 1];
      if (last) last.metadata = { ...(last.metadata ?? {}), ...metadata };
      if (task.status.message && task.status.message !== last) {
        task.status.message.metadata = {
          ...(task.status.message.metadata ?? {}),
          ...metadata,
        };
      }
    }
    // T4 批次 C：状态变更广播（SSE 流的唯一事件源；无订阅者时零开销）
    this.publishStatus(task);
    return task;
  }

  /**
   * 取消任务（§4.4 CancelTask）。
   *
   * 同步委派模型下任务在响应时已是终态 → 此时返回"不可取消"，由调用方映射为
   * JSON-RPC `TaskNotCancelable`（`-32002`）。
   */
  cancel(taskId: string): A2ATask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (isTerminalState(task.status.state)) {
      throw new Error(
        `任务已处于终态（${task.status.state}），不可取消：${taskId}`
      );
    }

    task.status = {
      state: 'TASK_STATE_CANCELED',
      timestamp: new Date().toISOString(),
    };
    // T4 批次 C：取消同样是一次状态变更 ⇒ 广播（订阅者据此关流）
    this.publishStatus(task);
    return task;
  }

  /** 测试与重启语义用：清空（含订阅者 —— 防跨用例串台） */
  clear(): void {
    this.tasks.clear();
    this.listeners.clear();
  }

  /** #2700：当前保留统计（供测试/观测） */
  getRetentionStats(): {
    total: number;
    active: number;
    terminal: number;
    evicted: number;
  } {
    let active = 0;
    let terminal = 0;
    for (const task of this.tasks.values()) {
      if (isTerminalState(task.status.state)) terminal++;
      else active++;
    }
    return {
      total: this.tasks.size,
      active,
      terminal,
      evicted: this.evictedCount,
    };
  }

  private evictIfNeeded(): void {
    if (this.tasks.size <= MAX_RETAINED_TASKS) return;
    // #2700：只淘汰终态任务（优先无订阅者、再按完成时间/插入序最旧），
    // 绝不淘汰仍在飞任务；淘汰时同步清理 listeners，避免残留订阅记录。
    const terminalCandidates = [...this.tasks.entries()]
      .filter(([, task]) => isTerminalState(task.status.state))
      .sort((a, b) => {
        const aHasListeners = this.listeners.has(a[0]) ? 1 : 0;
        const bHasListeners = this.listeners.has(b[0]) ? 1 : 0;
        if (aHasListeners !== bHasListeners)
          return aHasListeners - bHasListeners;
        const at = Date.parse(a[1].status.timestamp ?? '') || 0;
        const bt = Date.parse(b[1].status.timestamp ?? '') || 0;
        return at - bt;
      });
    for (const [taskId] of terminalCandidates) {
      if (this.tasks.size <= MAX_RETAINED_TASKS) break;
      this.tasks.delete(taskId);
      this.listeners.delete(taskId);
      this.evictedCount++;
    }
  }
}

/** 进程内单例（与仓库既有 store 风格一致：模块级实例 + 显式 clear 供测试） */
export const a2aTaskStore = new A2ATaskStore();

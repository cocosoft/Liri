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
 * SwarmChannelAdapter —— 协作编排端口 · `local-swarm` 通道（**仅形状搬运**）。
 *
 * 规格：`.trae/specs/collaboration-orchestration-port.md` §3（适配器表）。
 *
 * - 引擎 `AgentSwarm` 与 `SwarmExecutor` 均由**构造注入**（adapter **不 `new` 任何引擎**）；
 * - **不实现**重试 / 降级 / 裁剪 / 拓扑推演；
 * - 引擎既有语义护栏 —— **O4 门禁 fail-closed + 正向合取**、**M-13 结果按 task 顺序落位**、
 *   **M-8 worker 用量汇总**、取消短路 —— **原样透传**，不在本适配器内重写或放松。
 * - `goal` / `maxConcurrency` / `signal` 直传 `AgentSwarm.run`。
 */

import type {
  CollaborationDispatchRequestDto,
  CollaborationDispatchResultDto,
  ICollaborationPort,
} from '@openliri/kernel/spi';

/** 通道标识（可观测值） */
const SWARM_CHANNEL = 'local-swarm';

/**
 * swarm 引擎 / 执行器的**最小投影**（2026-12-10，S5 期 1）。
 *
 * app 的 `AgentSwarm` / `SwarmExecutor` 结构上直接满足；此处只声明本适配器
 * 实际透传的字段，避免 `packages/agent` 反向 import app 的 tasks 域（R00-001）。
 * 执行器按泛型 `E` 原样透传（不调用、不改写其签名）。
 * 语义护栏（O4 / M-13 / M-8 / 取消短路）仍在引擎内，适配器不改写。
 */
interface SwarmWorkerTaskLike {
  id: string;
  description: string;
}

interface SwarmRunParamsLike<E> {
  tasks: SwarmWorkerTaskLike[];
  goal: string;
  executor: E;
  maxConcurrency?: number;
  signal?: AbortSignal;
}

interface SwarmWorkerOutcomeLike {
  id: string;
  ok: boolean;
  output?: string;
  feedback?: string;
}

interface SwarmRunResultLike {
  workers: SwarmWorkerOutcomeLike[];
  allPassed: boolean;
}

interface SwarmEngineLike<E> {
  run(params: SwarmRunParamsLike<E>): Promise<SwarmRunResultLike>;
}

export interface SwarmChannelDeps<E = unknown> {
  /** swarm 引擎实例（由装配 / 消费方注入） */
  readonly swarm: SwarmEngineLike<E>;
  /** worker / verifier / synthesizer 的底层执行器（由装配 / 消费方注入；adapter 不构造） */
  readonly executor: E;
}

export class SwarmChannelAdapter<E = unknown> implements ICollaborationPort {
  constructor(private readonly deps: SwarmChannelDeps<E>) {}

  async listChannels(): Promise<ReadonlyArray<string>> {
    return [SWARM_CHANNEL];
  }

  async dispatch(
    req: CollaborationDispatchRequestDto
  ): Promise<CollaborationDispatchResultDto | null> {
    const result = await this.deps.swarm.run({
      // unit → SwarmWorkerTask{ id, description: instruction }
      tasks: req.units.map((u) => ({ id: u.id, description: u.instruction })),
      goal: req.goal,
      executor: this.deps.executor,
      // 透传（不裁剪、不改写引擎语义）
      maxConcurrency: req.maxConcurrency,
      signal: req.signal,
    });

    return {
      channel: SWARM_CHANNEL,
      // workers → outcomes（保序：引擎 M-13 保证顺序 = task 顺序）
      outcomes: result.workers.map((w) => ({
        unitId: w.id,
        ok: w.ok,
        summary: w.output || w.feedback || '',
      })),
      // 通道级整体结论直取引擎的 O4 正向合取结果
      allPassed: result.allPassed,
    };
  }
}

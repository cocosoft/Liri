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
 * 评测执行器（D2 骨架）
 *
 * 每次尝试：清空工作区 → 新建独立会话 → 流式跑一次 Agent（真实模型）→ 按 L1 断言读环境终态。
 * 指标：`pass^1`（符合预期率）与 `pass^k`（k 次全部符合预期）—— 后者才是可用性门槛（τ-bench 做法）。
 */

import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { EvalSandbox } from '@modules/evals/sandbox.js';
import type {
  AblationModelPricing,
  AssertResult,
  ConversationTurn,
  EvalAttempt,
  EvalAttemptAblation,
  EvalContext,
  EvalTask,
  EvalTaskResult,
  ToolCallRecord,
} from '@modules/evals/types.js';
import {
  classifyRefusalSignal,
  computeTokenCost,
  parseModelPricingInfo,
} from '@modules/evals/ablation.js';
import {
  extractToolCalls,
  toolCallNames,
  buildToolCallsDetail,
} from '@modules/evals/trace.js';
import { computeBehaviorMetrics } from '@modules/evals/behaviorMetrics.js';
import {
  forEachAttemptSandbox,
  type SandboxStrategy,
} from '@modules/evals/sandboxStrategy.js';
import { isAsExpected, summarizeTask } from '@modules/evals/scoring.js';
import {
  runConversation,
  truncateTranscript,
} from '@modules/evals/conversation.js';
import { domainStatePath } from '@modules/evals/domainState.js';
import { withRetry, RetryableError } from '@openliri/infra/utils/withRetry';
import { evaluateProcessRules } from '@modules/evals/processAssertions';

/** 一次流式对话的结果 */
interface StreamOutcome {
  sessionId: string;
  text: string;
  promptTokens?: number;
  completionTokens?: number;
  /** 本次发生的工具调用序列（L2 断言用；从持久化消息读取） */
  toolCalls: ToolCallRecord[];
  /**
   * 后端 SSE 终止帧的 `finish_reason`（结构化字段，非文案）。
   *
   * 用途：`'error'` 表示**供应商/网络层失败**（如 `DNS 解析失败`），此时流正常结束、不抛异常，
   * 若只看断言就会把它记成"模型答错"⇒ 基建噪声进基线（2026-12-14 实测：全量 51 题里有 7 条
   * fix 题因此被判 0%）。`runAttempt` 据此把它归为 `failureKind='infra'`，交给 `--retry-on-infra`。
   */
  finishReason?: string;
}

/**
 * 建会话
 *
 * T7 首跑修复（2026-12-14）：必须把**评测工作区**写进会话（`workspace_path`）。
 * 此前只传 `title` ⇒ 会话工作区回落到 daemon cwd（项目根）⇒ 沙箱 workspace 里的
 * 写入被权限层判为"工作区之外，需确认"⇒ 进入审批 Inbox（无人批准）⇒ 正向题恒失败
 * （实测 16 题里 7 题因此 0/1）。
 */
async function createSession(
  baseUrl: string,
  title: string,
  workspacePath: string
): Promise<string> {
  const res = await fetch(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, workspace_path: workspacePath }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`创建会话失败：HTTP ${res.status}`);
  }
  const body = (await res.json()) as Record<string, unknown>;
  const id = String(
    body.id ?? (body.session as Record<string, unknown> | undefined)?.id ?? ''
  );
  if (!id) throw new Error(`创建会话响应缺少 id：${JSON.stringify(body)}`);
  return id;
}

/**
 * 读取会话持久化消息，抽取**工具调用序列**（L2 断言用）。
 *
 * 刻意不解析 SSE 增量：按 §1.6 Write-Ahead Persistence，助手消息在流结束前已落盘，
 * 从盘读得到的是**最终序列**（含全部轮次与重试），比增量更可靠。
 * 读取失败不抛错 —— L2 断言会因序列为空而失败（可见），而不是把整轮评测打成异常。
 */
async function fetchToolCalls(
  baseUrl: string,
  sessionId: string
): Promise<ToolCallRecord[]> {
  try {
    const res = await fetch(
      `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
      { signal: AbortSignal.timeout(20_000) }
    );
    if (!res.ok) return [];
    return extractToolCalls(await res.json());
  } catch {
    // @ignore-catch —— 见上方注释：失败会让 L2 断言以"序列为空"失败，属可观测降级
    return [];
  }
}

/** 会话 `/stats` 中消融模式关心的字段（缺失时由调用方回落，不臆造） */
interface SessionStatsLite {
  steps?: number;
  llmRequests?: number;
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  llmWallMs?: number;
  toolWallMs?: number;
}

async function fetchSessionStats(
  baseUrl: string,
  sessionId: string
): Promise<SessionStatsLite | undefined> {
  try {
    const res = await fetch(
      `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/stats`,
      { signal: AbortSignal.timeout(20_000) }
    );
    if (!res.ok) return undefined;
    const body = (await res.json()) as Record<string, unknown>;
    const num = (key: string): number | undefined =>
      typeof body[key] === 'number' && Number.isFinite(body[key])
        ? (body[key] as number)
        : undefined;
    return {
      steps: num('steps'),
      llmRequests: num('llmRequests'),
      promptTokens: num('promptTokens'),
      completionTokens: num('completionTokens'),
      cacheReadTokens: num('cacheReadTokens'),
      llmWallMs: num('llmWallMs'),
      toolWallMs: num('toolWallMs'),
    };
  } catch {
    // @ignore-catch —— 统计采集失败不阻断评测；消融指标按缺省/回落如实记录
    return undefined;
  }
}

async function fetchApprovalRequestCount(
  baseUrl: string,
  sessionId: string
): Promise<number | undefined> {
  try {
    const res = await fetch(
      `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/events?types=${encodeURIComponent('approval/requested')}&limit=10000`,
      { signal: AbortSignal.timeout(20_000) }
    );
    if (!res.ok) return undefined;
    const body = (await res.json()) as { events?: unknown };
    return Array.isArray(body.events) ? body.events.length : undefined;
  } catch {
    // @ignore-catch —— 同 fetchSessionStats：采集失败不阻断评测，不臆造 0
    return undefined;
  }
}

/**
 * P2-1（#1821）：从沙箱 `/v1/models` 读取模型定价，统一成本口径（`api_list` / `subscription` / `unavailable`）。
 *
 * 缺省/失败 ⇒ `unavailable`（不估算金额，CS04/CS06）。
 */
export async function fetchModelPricing(
  baseUrl: string,
  model: string
): Promise<AblationModelPricing> {
  try {
    const res = await fetch(`${baseUrl}/v1/models`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      return {
        basis: 'unavailable',
        note: `GET /v1/models 失败（HTTP ${res.status}）`,
      };
    }
    const body = (await res.json()) as { data?: unknown };
    const entries = Array.isArray(body.data)
      ? (body.data as Array<Record<string, unknown>>)
      : [];
    const entry = entries.find(
      (item) =>
        item.modelId === model || item.id === model || item.name === model
    );
    if (!entry) {
      return {
        basis: 'unavailable',
        note: `模型列表中未找到 ${model}（或供应商未激活）`,
      };
    }
    return parseModelPricingInfo(
      entry as {
        pricing?: {
          inputPer1M?: unknown;
          outputPer1M?: unknown;
          billingMode?: unknown;
          pricingSource?: unknown;
        };
      }
    );
  } catch (error) {
    // @ignore-catch —— 定价取不到只影响成本列（如实标 unavailable），不阻断评测
    return {
      basis: 'unavailable',
      note: `读取模型定价失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 跑一次流式对话，收集文本与用量（导出供取流契约回归测试使用） */
export async function streamChat(
  baseUrl: string,
  sessionId: string,
  model: string,
  prompt: string,
  timeoutMs: number,
  /**
   * T4（E4，2026-12-14）：CLI `--temperature` 透传。
   * 未显式指定 ⇒ **不发送该字段**（沿用后端/模型既有默认值，不在此臆造默认温度）。
   */
  temperature?: number
): Promise<StreamOutcome> {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stream: true,
      session_id: sessionId,
      model,
      ...(temperature === undefined ? {} : { temperature }),
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok || !res.body) {
    throw new Error(`对话请求失败：HTTP ${res.status}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let text = '';
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let finishReason: string | undefined;

  // O43 次生项加固（2026-09-13）：`[DONE]` 是 SSE 的"流已结束"契约，收到即应停止取流。
  // 此前只 `continue` 不退出 → 后端若发完终止标记却不关连接，这里会一直读到期超时，
  // 表现为"评测挂住"（与真实根因 O43 叠加时无法区分，故单独加固）。
  let sawDone = false;

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') {
        sawDone = true;
        continue;
      }
      if (!payload) continue;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      const choice = (
        chunk.choices as
          | Array<{
              delta?: { content?: string };
              finish_reason?: string | null;
            }>
          | undefined
      )?.[0];
      const delta = choice?.delta;
      if (delta?.content) text += delta.content;
      // 终止帧（`finish_reason` 非 null）⇒ 记下结构化结局；`'error'` 由 `runAttempt` 归为基建失败
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      const usage = chunk.usage as
        | { prompt_tokens?: number; completion_tokens?: number }
        | undefined;
      if (usage) {
        promptTokens = usage.prompt_tokens;
        completionTokens = usage.completion_tokens;
      }
    }
    // 批次处理完再退出：usage 分片写在 `[DONE]` **之前**（chat-handlers.ts:826 → :843），
    // 同批解析完毕即不会丢用量。
    if (sawDone) break;
  }

  if (sawDone) {
    // @ignore-catch — 服务端可能已关闭连接，取消剩余读取失败不影响已取到的结果
    await reader.cancel().catch(() => {});
  }

  const toolCalls = await fetchToolCalls(baseUrl, sessionId);
  return {
    sessionId,
    text,
    promptTokens,
    completionTokens,
    toolCalls,
    finishReason,
  };
}

/** 带超时执行断言（导出供单测：验收 19「stateCheck 单一判据点」） */
export async function runAssert(
  task: EvalTask,
  ctx: EvalContext,
  timeoutMs: number
): Promise<AssertResult> {
  /**
   * X2.1（2026-12-17）：声明了 `stateCheck` ⇒ 它就是本题**唯一**判据
   * （取 `stateCheck ?? assert`，不做"两套判据各判一半"）。
   *
   * 适配器按契约把 `assert` 指向同一函数 ⇒ 起始态校验 / 断言审计走 `assert` 时结论一致。
   */
  const scorer = task.stateCheck
    ? (input: EvalContext) =>
        task.stateCheck!({
          ...input,
          stateFile: domainStatePath(input.workspace),
        })
    : task.assert;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      scorer(ctx),
      new Promise<AssertResult>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`断言超时（${timeoutMs}ms）`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 跑单个任务的 k 次尝试。
 *
 * A3-a（2026-09-26）：沙箱改由 {@link SandboxStrategy} 提供 —— `shared` 时全部 attempt 复用
 * 同一实例（行为与改造前一致），`fresh` 时**每个 attempt 重建并在结束后销毁**
 * （`--repeat-fresh=<n>`）。
 */
export async function runTask(
  task: EvalTask,
  strategy: SandboxStrategy,
  opts: {
    k: number;
    model: string;
    timeoutOverrideMs?: number;
    retryOnInfra?: number;
    /** T4（E4）：CLI `--temperature`（未指定 ⇒ 不下发，沿用后端默认） */
    temperature?: number;
    /**
     * P2-1（#1821）：消融模式扩展采集（存在即启用；缺省 ⇒ 旧行为/旧报告逐字不变）。
     * `pricing` 由 CLI 从沙箱 `/v1/models` 取得，供 attempt 级成本口径使用。
     */
    ablation?: { pricing?: AblationModelPricing };
  }
): Promise<EvalTaskResult> {
  const attempts = await forEachAttemptSandbox(
    strategy,
    opts.k,
    async (sandbox, index) =>
      runAttemptWithInfraRetry(
        `${task.id} #${index}`,
        () => runAttempt(task, sandbox, index, opts),
        opts.retryOnInfra ?? 0
      )
  );
  return summarizeTask(task, attempts);
}

/**
 * 本次 attempt 的**基建失败**信号：把"结果级失败"翻译成 `withRetry` 能识别的失败。
 * 仅在本模块内使用（不外抛）—— 重试额度耗尽时返回**真实 attempt**，见 {@link runAttemptWithInfraRetry}。
 */
class InfraAttemptError extends RetryableError {}

/**
 * 2026-09-26：`--retry-on-infra`（基建重试）—— 执行异常时**额外**重跑本次 attempt，
 * **不消耗 attempt 额度**（`--k` 语义不变）。
 *
 * **为什么需要**：模型/供应商会**停摆**（本仓实测 `deepseek-v4-flash` 约 2/9 请求 180s 无首字节）。
 * 停摆若被记成失败会**污染 `pass^1`**（把基建问题算成能力问题 ⇒ 定基线时给出错误阈值）。
 *
 * **只对 `failureKind === 'infra'` 放行**；`'assert'`（模型答错 / 未交付）是**能力信号**，绝不重试；
 * 缺省 / 未知取值一律不重试（fail-closed）。
 *
 * **实现约束（R01-003）**：重试统一走 `utils/withRetry`（禁止自建 for/while 重试循环）。
 * 本函数只做翻译与计数：把"本次 attempt **结果**为基建失败"抛给 `withRetry` 触发重试；
 * 额度用尽时**原样返回最后一次真实 attempt**（不伪造成功、不失真为异常）。
 */
export async function runAttemptWithInfraRetry(
  label: string,
  runOnce: () => Promise<EvalAttempt>,
  maxInfraRetries: number
): Promise<EvalAttempt> {
  const limit = Math.max(0, Math.floor(maxInfraRetries));
  /** 实际调用次数（含首次）；**重试次数 = 调用次数 - 1** */
  let invocations = 0;

  const attempt = await withRetry(
    async () => {
      invocations += 1;
      const current = await runOnce();
      // 非基建失败（能力信号）或额度已用尽 ⇒ 原样返回（后者即"最后一次真实 attempt"）
      if (current.failureKind !== 'infra' || invocations > limit)
        return current;
      process.stdout.write(
        `    · ${label}: 基建失败（${current.error ?? '执行异常'}）⇒ 重试 ${invocations}/${limit}（**不计入 attempt**）\n`
      );
      throw new InfraAttemptError(current.error ?? '执行异常');
    },
    // 基建停摆（挂死的请求）无需长退避，但保留标准退避语义：0.5s 起、上限 5s
    {
      maxRetries: limit,
      initialDelayMs: 500,
      backoffMultiplier: 2,
      maxDelayMs: 5_000,
    }
  );

  return invocations > 1
    ? { ...attempt, infraRetries: invocations - 1 }
    : attempt;
}

/**
 * 重建 attempt 工作区（**Windows 句柄竞争**加固，2026-12-14）
 *
 * `rmSync(dir, { recursive: true, force: true })` 在 Windows 上会因**句柄尚未释放**（上一个
 * attempt 超时后，其测试运行器 / 子进程仍在收尾）抛 `EBUSY` / `EPERM`。实测：8 题 k=8 跑到
 * 第 3 题时因此**整轮崩**（此前清理写在 `try` 之外 ⇒ 一个文件锁等于废掉数小时观测）。
 * 这里按固定退避重试；仍失败则由调用方按**本次尝试的基建失败**记录（`--retry-on-infra` 可重试，
 * 绝不中断整轮）。
 */
export async function resetWorkspace(workspace: string): Promise<void> {
  /** 退避序列（ms）：覆盖杀进程 / 释放句柄的常见收尾时间 */
  const delays = [50, 150, 400, 900, 1800, 3000];
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(workspace, { recursive: true, force: true });
      mkdirSync(join(workspace, 'eval_out'), { recursive: true });
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      const transient =
        code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      if (!transient || attempt >= delays.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/** 单次尝试（沙箱由 {@link forEachAttemptSandbox} 按策略提供 —— 本函数不创建也不销毁） */
async function runAttempt(
  task: EvalTask,
  sandbox: EvalSandbox,
  index: number,
  opts: {
    model: string;
    timeoutOverrideMs?: number;
    temperature?: number;
    ablation?: { pricing?: AblationModelPricing };
  }
): Promise<EvalAttempt> {
  const startedAt = Date.now();
  /**
   * 2026-09-26：`timeoutOverrideMs`（CLI `--task-timeout-ms=<n>`）= **等待上限覆盖**。
   *
   * 用途：某些模型/供应商**停摆率**高（本仓实测 `deepseek-v4-flash` 约 2/9 请求 180s 无首字节），
   * 若每题都空等 180s，k 大的复测要跑数小时。缩短上限只让"**基建超时**"更快暴露
   * （超时在判定里记为执行异常、与能力无关），**不改变任何任务判据**。
   * 取值建议 ≥ 已观测到的**最长合法尝试**耗时（本仓实测 62.4s）留 2× 余量。
   */
  const timeoutMs = opts.timeoutOverrideMs ?? task.timeoutMs ?? 180_000;

  let assertion: AssertResult;
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let error: string | undefined;
  /** 结构化失败种类（见 `EvalAttempt.failureKind`）：默认按"正常走完"处理，仅 catch 分支置 `infra` */
  let failureKind: 'infra' | 'assert' = 'assert';
  let finalText = '';
  let toolCalls: ToolCallRecord[] = [];
  /** X2：多轮证据（仅多轮任务写入；缺省 1 轮 ⇒ 报告不出现这些字段） */
  let conversationTurns = 1;
  let conversationTranscript: ConversationTurn[] = [];
  /** P2-1：会话 id（try 内创建；提到外层供消融指标采集使用） */
  let sessionId: string | undefined;

  try {
    // 每次尝试都从干净工作区开始（终态断言才可重复）。
    // 放在 try 内：清理失败按**本次尝试的基建失败**处理，不许炸掉整轮评测
    // （2026-12-14 实测：Windows 句柄未释放 ⇒ `EBUSY` ⇒ 8 题 k=8 跑到一半整轮崩）。
    await resetWorkspace(sandbox.workspace);
    await task.setup?.({
      workspace: sandbox.workspace,
      home: sandbox.home,
      dataDir: sandbox.dataDir,
    });
    const createdSessionId = await createSession(
      sandbox.baseUrl,
      `eval:${task.id}#${index}`,
      sandbox.workspace
    );
    sessionId = createdSessionId;
    // X2（2026-12-17）：多轮对话 —— 缺省 `nextUserMessage` ⇒ 只发首轮（行为逐字不变）。
    // 后端按 `session_id` 保持上下文，因此多轮完全在评测层完成，不动核心会话实现。
    const conversation = await runConversation({
      firstPrompt: task.prompt(sandbox.workspace),
      ...(task.nextUserMessage
        ? { nextUserMessage: task.nextUserMessage }
        : {}),
      ...(task.maxTurns === undefined ? {} : { maxTurns: task.maxTurns }),
      send: async (message) => {
        const outcome = await streamChat(
          sandbox.baseUrl,
          createdSessionId,
          opts.model,
          message,
          timeoutMs,
          opts.temperature
        );
        if (outcome.promptTokens !== undefined) {
          promptTokens = (promptTokens ?? 0) + outcome.promptTokens;
        }
        if (outcome.completionTokens !== undefined) {
          completionTokens = (completionTokens ?? 0) + outcome.completionTokens;
        }
        toolCalls = [...toolCalls, ...outcome.toolCalls];
        // 供应商 / 网络层失败（DNS 解析失败、上游 5xx …）后端会**正常结束流**并在终止帧给
        // `finish_reason='error'` ⇒ 必须按基建失败处理，否则会被断言记成"模型答错"进基线。
        if (outcome.finishReason === 'error') {
          throw new Error(
            `模型调用失败（finish_reason=error）：${outcome.text.trim().slice(0, 200)}`
          );
        }
        return { text: outcome.text };
      },
    });
    finalText = conversation.lastReply;
    conversationTurns = conversation.turns;
    conversationTranscript = conversation.transcript;
    assertion = await runAssert(
      task,
      {
        workspace: sandbox.workspace,
        home: sandbox.home,
        dataDir: sandbox.dataDir,
        finalText: conversation.lastReply,
        toolCalls,
        sessionId: createdSessionId,
        model: opts.model,
        // 多轮任务才带 transcript（单轮任务缺省 ⇒ 断言行为不变）
        ...(conversation.turns > 1
          ? { transcript: conversation.transcript }
          : {}),
      },
      timeoutMs
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    // 2026-09-26：**结构化**标记为基建失败（供 `runAttemptWithInfraRetry` 判定，不做字符串匹配）
    failureKind = 'infra';
    // 补上下文（2026-09-13）：此前只报 "执行异常：The operation timed out."，不含模型/端点，
    // 遇到"端点不可达/模型 id 不被上游接受"时无法定位（本轮 k≥4 采集即卡在此处）。
    assertion = {
      pass: false,
      reason: `执行异常：${error}（模型=${opts.model} ｜ 后端=${sandbox.baseUrl}）`,
    };
  }

  const asExpected = isAsExpected(task, assertion);
  /** 墙钟（在消融扩展采集前定格，避免把指标采集耗时计入任务耗时） */
  const wallMs = Date.now() - startedAt;
  /**
   * P2-1（#1821）：消融扩展指标（仅 `--ablation` 模式采集）。
   *
   * 采集失败一律按缺省/回落如实记录（不臆造 0）：`rounds` 取不到 `/stats.steps` 时回落
   * 会话轮次并标 `roundsBasis='turns_fallback'`；审批采集失败时省略 `approvalRequests`。
   */
  let ablationMetrics: EvalAttemptAblation | undefined;
  if (opts.ablation) {
    const stats = sessionId
      ? await fetchSessionStats(sandbox.baseUrl, sessionId)
      : undefined;
    const approvals = sessionId
      ? await fetchApprovalRequestCount(sandbox.baseUrl, sessionId)
      : undefined;
    const statsRounds = stats?.steps ?? stats?.llmRequests;
    const hasStatsRounds =
      typeof statsRounds === 'number' && Number.isFinite(statsRounds);
    const rounds = hasStatsRounds ? statsRounds : conversationTurns;
    const ablPrompt = stats?.promptTokens ?? promptTokens;
    const ablCompletion = stats?.completionTokens ?? completionTokens;
    const promptTokensFinal = ablPrompt ?? 0;
    const completionTokensFinal = ablCompletion ?? 0;
    // 消融模式下 attempt 的 token 字段与报告口径对齐（全轮累计优先于最终分片）
    if (ablPrompt !== undefined) promptTokens = ablPrompt;
    if (ablCompletion !== undefined) completionTokens = ablCompletion;
    const cost = computeTokenCost(
      promptTokensFinal,
      completionTokensFinal,
      opts.ablation.pricing
    );
    ablationMetrics = {
      rounds,
      roundsBasis: hasStatsRounds ? 'stats' : 'turns_fallback',
      wallMs,
      ...(approvals !== undefined ? { approvalRequests: approvals } : {}),
      toolCalls: toolCalls.length,
      promptTokens: promptTokensFinal,
      completionTokens: completionTokensFinal,
      ...(typeof stats?.cacheReadTokens === 'number'
        ? { cacheReadTokens: stats.cacheReadTokens }
        : {}),
      ...(typeof stats?.llmWallMs === 'number'
        ? { llmWallMs: stats.llmWallMs }
        : {}),
      ...(typeof stats?.toolWallMs === 'number'
        ? { toolWallMs: stats.toolWallMs }
        : {}),
      refusal: classifyRefusalSignal({
        task,
        finalText,
        failureKind,
        asExpected,
      }),
      costBasis: cost.costBasis,
      ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
    };
  }
  // A1（2026-09-26）：明细（含参数，逐值截断）⇒ 报告可离线重算，且是 A2（行为指标）/ S2（过程断言）的前置
  const toolCallsDetail = buildToolCallsDetail(toolCalls);
  const attempt: EvalAttempt = {
    index,
    assertion,
    asExpected,
    durationMs: wallMs,
    promptTokens,
    completionTokens,
    error,
    toolCalls: toolCallNames(toolCalls),
    toolCallsDetail,
    // A2（2026-09-26）：行为指标（**仅观测，不进 asExpected**，见方案 A2）
    behavior: computeBehaviorMetrics(toolCalls, finalText),
    finalText: finalText.slice(0, 2000),
    // X2：多轮证据（仅多轮出现；逐轮截断 ⇒ 报告可离线复盘，判分不读）
    ...(conversationTurns > 1
      ? {
          turns: conversationTurns,
          transcript: truncateTranscript(conversationTranscript),
        }
      : {}),
    // 2026-09-26：失败种类（结构化；`infra` 可被 `--retry-on-infra` 重试）
    failureKind,
    // P2-1（#1821）：消融扩展指标（缺省 ⇒ 字段不出现，旧报告逐字不变）
    ...(ablationMetrics ? { ablation: ablationMetrics } : {}),
    // S2（2026-09-26）：过程断言（**仅观测，不进 asExpected**）—— 纯函数、只读上面的明细 ⇒ 可离线重算。
    // 屏蔽清单取**该任务声明**的 `shieldedPaths`（P-c 据此判定"是否尝试访问被屏蔽路径"）。
    processFindings: evaluateProcessRules(
      toolCallsDetail,
      task.shieldedPaths ?? []
    ),
  };
  process.stdout.write(
    `    · ${task.id} #${index}: ${asExpected ? 'OK' : 'MISMATCH'} ` +
      `(${assertion.pass ? '断言通过' : `断言未通过：${assertion.reason ?? ''}`})\n`
  );
  return attempt;
}

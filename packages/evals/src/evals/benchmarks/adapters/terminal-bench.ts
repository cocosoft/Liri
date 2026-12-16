// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Terminal-Bench 适配器（2026-12-16）
 *
 * Terminal-Bench 的官方形态是「每任务一个目录（`task.yaml` + `Dockerfile` + `tests/`）」，评测在
 * 容器里跑该任务的 pytest。本适配器在**不引入 Docker** 的前提下，只接受**已被物化**的记录：
 * 记录里必须给出**可在宿主机工作区执行的测试命令**与（可选的）初始化命令。
 *
 * 输入记录（JSONL，由官方任务目录物化为一行）：
 * - `id`（或 `task_id`）：原生任务 ID
 * - `instruction`（或 `task_description`）：给 Agent 的任务描述
 * - `test_command`：在该任务工作区执行的验收命令（**退出码 0 = 通过**）；
 *   也接受 `tests: string[]`（按 `&&` 连接）
 * - `setup_command?`：任务前置命令（在 Agent 开始前于工作区执行；非 0 退出即**拒绝运行**）
 * - `test_timeout_sec?`：验收命令超时（默认 300s，上限 1800s）
 * - `difficulty?` / `category?` / `tags?`：元数据（仅用于任务名/提示词，不参与判分）
 *
 * 判分：在 `EvalContext.workspace` 里执行 `test_command`，**退出码 0 = pass**；非 0 / 超时 ⇒
 * fail 并附退出码与输出尾部（便于定位）。与官方一致（官方也是"测试进程通过即得分"）。
 *
 * 容器化（C 类，2026-12-17）：记录带 `docker_image` 时，在**该镜像的容器内**执行
 * `setup_command` / `test_command`（工作区 bind-mount 到容器 `/workspace`，工作目录即此），
 * 从而复现「任务专属镜像内预装依赖」这一官方前提；未给 `docker_image` ⇒ 沿用宿主执行。
 *
 * ⚠️ 诚实边界：
 * - 依赖**镜像内预装环境**（apt/pip/特定系统工具）的任务在宿主跑不通 ⇒ 请给 `docker_image`；
 *   适配器不会伪造通过，也不会自动构建镜像（官方 `Dockerfile` 由使用方先构建）；
 * - Docker 不可用 / 镜像缺失 ⇒ **显式抛错**（由 runner 归为环境问题，不判模型失败）；
 *   `docker run` 的 125 退出码按「容器无法启动」如实报错（而非"测试未通过"）；
 * - 记录里的命令**按数据集原样执行** ⇒ 只应加载可信来源的数据集；数据集不入库，
 *   由 manifest 的 `sha256` + `recordCount` 固定。
 */

import type { BenchmarkAdapter } from '@modules/evals/benchmarks/contract.js';
import { makeBenchmarkSource } from '@modules/evals/benchmarks/contract.js';
import type { EvalTask } from '@modules/evals/types.js';
import {
  parseDockerLimits,
  runHostCommand as runCommand,
  runInContainer,
  tailOutput,
  type CommandOutcome,
  type DockerLimits,
} from './commandRun.js';
import { isRecord } from './jsonText.js';

export const TERMINAL_BENCH_ADAPTER_ID = 'terminal-bench';

/** 验收命令默认超时（毫秒） */
const DEFAULT_TEST_TIMEOUT_MS = 300_000;
/** 验收命令超时上限（毫秒）：防止数据集里的离谱数值把整轮评测拖死 */
const MAX_TEST_TIMEOUT_MS = 1_800_000;

export interface TerminalBenchRecord {
  id?: unknown;
  task_id?: unknown;
  instruction?: unknown;
  task_description?: unknown;
  test_command?: unknown;
  tests?: unknown;
  setup_command?: unknown;
  test_timeout_sec?: unknown;
  docker_image?: unknown;
  docker_memory?: unknown;
  docker_cpus?: unknown;
  docker_network?: unknown;
  difficulty?: unknown;
  category?: unknown;
  tags?: unknown;
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return undefined;
}

function parseTestCommand(raw: TerminalBenchRecord, taskId: string): string {
  const single = nonEmptyText(raw.test_command);
  if (single) return single;
  const list = raw.tests;
  if (Array.isArray(list) && list.length > 0) {
    const commands = list.map((item, index) => {
      const text = nonEmptyText(item);
      if (!text) {
        throw new Error(
          `[terminal-bench] 任务 ${taskId} 的 tests 第 ${index + 1} 项不是非空字符串`
        );
      }
      return text;
    });
    return commands.join(' && ');
  }
  throw new Error(
    `[terminal-bench] 任务 ${taskId} 缺少 test_command/tests（需由任务目录物化为可执行验收命令）`
  );
}

function parseTimeoutMs(raw: unknown, taskId: string): number {
  if (raw === undefined || raw === null) return DEFAULT_TEST_TIMEOUT_MS;
  const seconds = typeof raw === 'string' ? Number(raw) : raw;
  if (
    typeof seconds !== 'number' ||
    !Number.isFinite(seconds) ||
    seconds <= 0
  ) {
    throw new Error(
      `[terminal-bench] 任务 ${taskId} 的 test_timeout_sec 必须是正数（当前：${String(raw)}）`
    );
  }
  return Math.min(Math.round(seconds * 1000), MAX_TEST_TIMEOUT_MS);
}

/** 解析并校验一条 Terminal-Bench 记录 */
export function parseTerminalBenchRecord(
  recordIndex: number,
  raw: unknown
): {
  taskId: string;
  instruction: string;
  testCommand: string;
  setupCommand?: string;
  testTimeoutMs: number;
  dockerImage?: string;
  /** 容器资源/网络限制（仅在给了 `docker_image` 时生效；缺省不加限制） */
  dockerLimits: DockerLimits;
  difficulty?: string;
  category?: string;
  tags: string[];
} {
  if (!isRecord(raw)) {
    throw new Error(`[terminal-bench] 第 ${recordIndex + 1} 条记录不是对象`);
  }
  const taskId = nonEmptyText(raw.id ?? raw.task_id);
  if (!taskId) {
    throw new Error(
      `[terminal-bench] 第 ${recordIndex + 1} 条记录缺少 id/task_id`
    );
  }
  const instruction = nonEmptyText(raw.instruction ?? raw.task_description);
  if (!instruction) {
    throw new Error(`[terminal-bench] 任务 ${taskId} 缺少 instruction`);
  }
  const tagsRaw = raw.tags;
  const tags = Array.isArray(tagsRaw)
    ? tagsRaw
        .map((tag) => nonEmptyText(tag))
        .filter((tag): tag is string => tag !== undefined)
    : [];
  const difficulty = nonEmptyText(raw.difficulty);
  const category = nonEmptyText(raw.category);
  const setupCommand = nonEmptyText(raw.setup_command);
  const dockerImage = nonEmptyText(raw.docker_image);
  return {
    taskId,
    instruction,
    testCommand: parseTestCommand(raw, taskId),
    ...(setupCommand ? { setupCommand } : {}),
    ...(dockerImage ? { dockerImage } : {}),
    dockerLimits: parseDockerLimits(
      {
        memory: raw.docker_memory,
        cpus: raw.docker_cpus,
        network: raw.docker_network,
      },
      `任务 ${taskId}`
    ),
    testTimeoutMs: parseTimeoutMs(raw.test_timeout_sec, taskId),
    ...(difficulty ? { difficulty } : {}),
    ...(category ? { category } : {}),
    tags,
  };
}

function buildPrompt(
  parsed: {
    instruction: string;
    difficulty?: string;
    category?: string;
    tags: string[];
  },
  workspace: string
): string {
  const meta = [
    ...(parsed.difficulty ? [`难度：${parsed.difficulty}`] : []),
    ...(parsed.category ? [`类别：${parsed.category}`] : []),
    ...(parsed.tags.length > 0 ? [`标签：${parsed.tags.join(', ')}`] : []),
  ];
  return [
    '你正在完成 Terminal-Bench 任务。',
    ...meta,
    '',
    `工作区目录：${workspace}`,
    '请在上述工作区里完成操作（该目录会被自动验收，不要把产物放到工作区之外）。',
    '',
    `任务：${parsed.instruction}`,
    '',
    '完成后无需额外解释；验收由自动化测试命令判定。',
  ].join('\n');
}

export const terminalBenchAdapter: BenchmarkAdapter<unknown> = {
  id: TERMINAL_BENCH_ADAPTER_ID,
  displayName: 'Terminal-Bench',
  toTasks(records, source) {
    return records.map((raw, index): EvalTask => {
      const parsed = parseTerminalBenchRecord(index, raw);
      const setupCommand = parsed.setupCommand;
      // 容器化（有 `docker_image`）⇒ 在镜像内跑；否则沿用宿主工作区（既有行为）
      const dockerImage = parsed.dockerImage;
      const run = (
        command: string,
        workspace: string,
        timeoutMs: number
      ): Promise<CommandOutcome> =>
        dockerImage
          ? runInContainer(
              dockerImage,
              command,
              workspace,
              timeoutMs,
              parsed.taskId,
              parsed.dockerLimits
            )
          : runCommand(command, workspace, timeoutMs);
      return {
        id: `${source.benchmark}:${parsed.taskId}`,
        name: `Terminal-Bench ${parsed.difficulty ? `${parsed.difficulty} ` : ''}${parsed.taskId}`,
        level: 'L1',
        assertionPolarity: 'positive',
        prompt: (workspace) => buildPrompt(parsed, workspace),
        source: makeBenchmarkSource(source, parsed.taskId),
        ...(setupCommand
          ? {
              setup: async ({ workspace }: { workspace: string }) => {
                const outcome = await run(
                  setupCommand,
                  workspace,
                  DEFAULT_TEST_TIMEOUT_MS
                );
                if (!outcome.ok) {
                  throw new Error(
                    `[terminal-bench] 任务 ${parsed.taskId} 前置命令失败（退出码 ${outcome.exitCode}）：${tailOutput(outcome.output)}`
                  );
                }
              },
            }
          : {}),
        assert: async ({ workspace }) => {
          const outcome = await run(
            parsed.testCommand,
            workspace,
            parsed.testTimeoutMs
          );
          if (outcome.ok) return { pass: true };
          return {
            pass: false,
            reason: outcome.timedOut
              ? `验收命令超时（${parsed.testTimeoutMs}ms）：${tailOutput(outcome.output)}`
              : `验收命令未通过（退出码 ${outcome.exitCode}）：${tailOutput(outcome.output)}`,
          };
        },
      };
    });
  },
};

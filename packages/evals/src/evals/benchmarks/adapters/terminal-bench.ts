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

import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BenchmarkAdapter } from '@modules/evals/benchmarks/contract.js';
import { makeBenchmarkSource } from '@modules/evals/benchmarks/contract.js';
import { resolveDockerExecutable } from '@modules/evals/externalExecutables.js';
import type { EvalTask } from '@modules/evals/types.js';
import { isRecord } from './jsonText.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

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
    testTimeoutMs: parseTimeoutMs(raw.test_timeout_sec, taskId),
    ...(difficulty ? { difficulty } : {}),
    ...(category ? { category } : {}),
    tags,
  };
}

interface CommandOutcome {
  ok: boolean;
  exitCode: number;
  /** 是否因超时被终止 */
  timedOut: boolean;
  output: string;
}

/** 在指定目录执行一条命令（平台默认 shell）；非 0/超时都转成结构化结局，不抛异常 */
async function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number
): Promise<CommandOutcome> {
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf-8',
    });
    return {
      ok: true,
      exitCode: 0,
      timedOut: false,
      output: `${stdout ?? ''}${stderr ?? ''}`,
    };
  } catch (error) {
    // @ignore-catch —— 非零退出/超时是**判分结论**（测试未通过），不是异常吞掉
    const e = error as {
      code?: unknown;
      killed?: unknown;
      signal?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: string;
    };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    const output = `${typeof e.stdout === 'string' ? e.stdout : ''}${
      typeof e.stderr === 'string' ? e.stderr : ''
    }`;
    return {
      ok: false,
      exitCode,
      timedOut: e.killed === true || typeof e.signal === 'string',
      output: output || e.message || '',
    };
  }
}

/** 取输出尾部（报告/原因里保留可定位信息，避免整段刷屏） */
function tailOutput(text: string, maxChars = 600): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return '（无输出）';
  return trimmed.length <= maxChars
    ? trimmed
    : `…${trimmed.slice(trimmed.length - maxChars)}`;
}

/** `docker run` 参数规格（纯数据，便于单测/离线核对命令构造） */
export interface DockerRunSpec {
  image: string;
  /** 宿主工作区绝对路径（bind-mount 到容器 `/workspace`） */
  workspace: string;
  command: string;
  /** 容器名（超时时用于 `docker rm -f` 清理） */
  name: string;
}

/**
 * 构造 `docker run` 参数（**导出供单测**，避免把命令拼接散落在执行路径里）。
 *
 * - `--rm`：容器退出即回收；
 * - `--mount type=bind`：工作区挂进容器，宿主能看到 Agent 的产物（验收命令也在其中执行）；
 * - `sh -lc`：与官方「在容器内跑 shell 命令」同形。
 */
export function buildDockerRunArgs(spec: DockerRunSpec): string[] {
  return [
    'run',
    '--rm',
    '--name',
    spec.name,
    '--mount',
    `type=bind,source=${spec.workspace},target=/workspace`,
    '--workdir',
    '/workspace',
    spec.image,
    'sh',
    '-lc',
    spec.command,
  ];
}

/** docker CLI 的「命令本身失败」退出码（镜像不存在 / daemon 未运行 / 参数非法） */
const DOCKER_CLI_ERROR_EXIT = 125;

/**
 * 在容器内执行一条命令（`docker_image` 路径）。
 *
 * 结局口径与 `runCommand` 一致；两类**环境问题**显式抛错（由 runner 归为 infra，不判模型失败）：
 * ① `docker run` 退出码 125（镜像不存在 / Docker 未运行）；② 超时后清理失败不影响结论，
 * 但超时本身仍记为该次验收失败（与宿主路径一致）。
 */
async function runInContainer(
  image: string,
  command: string,
  workspace: string,
  timeoutMs: number,
  taskId: string
): Promise<CommandOutcome> {
  const dockerBin = resolveDockerExecutable();
  const name = `liri-eval-${taskId.replace(/[^A-Za-z0-9_.-]+/g, '_')}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  try {
    const { stdout, stderr } = await execFileAsync(
      dockerBin,
      buildDockerRunArgs({ image, workspace, command, name }),
      {
        cwd: workspace,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf-8',
      }
    );
    return {
      ok: true,
      exitCode: 0,
      timedOut: false,
      output: `${stdout ?? ''}${stderr ?? ''}`,
    };
  } catch (error) {
    // @ignore-catch —— 非零退出/超时是**判分结论**（测试未通过），不是异常吞掉
    const e = error as {
      code?: unknown;
      killed?: unknown;
      signal?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: string;
    };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    const timedOut = e.killed === true || typeof e.signal === 'string';
    const output = `${typeof e.stdout === 'string' ? e.stdout : ''}${
      typeof e.stderr === 'string' ? e.stderr : ''
    }`;
    if (timedOut) {
      // execFile 超时只杀掉 docker CLI，容器可能仍在跑 ⇒ 尽力清理（清理失败不改变判分结论）
      await execFileAsync(dockerBin, ['rm', '-f', name], {
        timeout: 30_000,
        windowsHide: true,
      }).catch(() => undefined);
    }
    if (!timedOut && exitCode === DOCKER_CLI_ERROR_EXIT) {
      throw new Error(
        `[terminal-bench] 任务 ${taskId} 的容器无法启动（docker 退出码 125：镜像不存在或 Docker 未运行，属环境问题）：${tailOutput(output || e.message || '')}`
      );
    }
    return {
      ok: false,
      exitCode,
      timedOut,
      output: output || e.message || '',
    };
  }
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
              parsed.taskId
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

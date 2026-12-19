// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 执行验收命令（宿主 / 任务镜像，Terminal-Bench 与 SWE-bench 共用，2026-12-17）
 *
 * 官方两个基准的前提都是「任务专属镜像里已装好依赖」：把命令放进该镜像的容器里跑，
 * 才谈得上与官方的执行环境对齐。本模块只做三件事：
 * - `runHostCommand`：在宿主工作区执行（缺省路径，平台默认 shell）；
 * - `buildDockerRunArgs` / `runInContainer`：命令构造（**纯函数**，可离线核对/单测）与容器执行；
 * - 结局归类：超时 / 非 0 退出 / **环境问题（docker 125）** 分开，不让后者冒充"模型答错"。
 *
 * 为什么单独成文件（CS01）：同一套执行与归类逻辑若各适配器各写一份，必然在「超时怎么处理、
 * 哪类退出码算环境问题」上漂移 —— 这里只留一处实现，两个适配器共用。
 */

import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveDockerExecutable } from '../../externalExecutables.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/** 一条命令的执行结局（宿主执行与容器执行共用同一口径） */
export interface CommandOutcome {
  ok: boolean;
  exitCode: number;
  /** 是否因超时被终止 */
  timedOut: boolean;
  output: string;
}

/** 取输出尾部（报告/原因里保留可定位信息，避免整段刷屏） */
export function tailOutput(text: string, maxChars = 600): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return '（无输出）';
  return trimmed.length <= maxChars
    ? trimmed
    : `…${trimmed.slice(trimmed.length - maxChars)}`;
}

/** 在指定目录执行一条命令（平台默认 shell）；非 0/超时都转成结构化结局，不抛异常 */
export async function runHostCommand(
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

/** 容器资源/网络限制（记录可选声明；缺省不加任何限制 = 与官方"数据集自带限制"等价） */
export interface DockerLimits {
  /** `docker --memory`（如 `4g`；格式限形，避免把非法值传给 docker） */
  memory?: string;
  /** `docker --cpus`（如 `2`、`0.5`） */
  cpus?: string;
  /** `docker --network`（白名单：`none` / `bridge` / `host`） */
  network?: string;
}

/** `docker run` 参数规格（纯数据，便于单测/离线核对命令构造） */
export interface DockerRunSpec extends DockerLimits {
  image: string;
  /** 宿主工作区绝对路径（bind-mount 到容器 `/workspace`） */
  workspace: string;
  command: string;
  /** 容器名（超时时用于 `docker rm -f` 清理） */
  name: string;
}

const MEMORY_RE = /^\d+(\.\d+)?[bkmg]$/i;
/** 允许的网络模式（不放开任意值：`--network` 传错会让容器直接起不来，且可能是拼写事故） */
const NETWORK_MODES = ['none', 'bridge', 'host'] as const;

/**
 * 解析容器限制字段（两个适配器共用，fail-closed）。
 *
 * 为什么要限形而不是原样透传：`--memory`/`--cpus`/`--network` 的非法值会让 `docker run`
 * 以 125 退出 ⇒ 被归成"环境问题"，真实原因（数据集字段写错）会被藏起来。
 */
export function parseDockerLimits(
  raw: { memory?: unknown; cpus?: unknown; network?: unknown },
  label: string
): DockerLimits {
  const memory = nonEmptyText(raw.memory);
  if (memory !== undefined && !MEMORY_RE.test(memory)) {
    throw new Error(
      `[commandRun] ${label} 的 docker_memory 形态非法（应如 4g / 512m）：${memory}`
    );
  }
  const cpus = nonEmptyText(raw.cpus);
  if (cpus !== undefined) {
    const value = Number(cpus);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(
        `[commandRun] ${label} 的 docker_cpus 必须是正数：${cpus}`
      );
    }
  }
  const network = nonEmptyText(raw.network);
  if (
    network !== undefined &&
    !(NETWORK_MODES as readonly string[]).includes(network)
  ) {
    throw new Error(
      `[commandRun] ${label} 的 docker_network 只允许 ${NETWORK_MODES.join(' / ')}：${network}`
    );
  }
  return {
    ...(memory ? { memory } : {}),
    ...(cpus ? { cpus } : {}),
    ...(network ? { network } : {}),
  };
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return undefined;
}

/**
 * 构造 `docker run` 参数（**导出供单测**，避免把命令拼接散落在执行路径里）。
 *
 * - `--rm`：容器退出即回收；
 * - `--pull=never`（2026-12-19，附五根因修复）：适配器契约是**不自动拉取镜像**（swe-bench
 *   文档同口径）；缺镜像应快速以 125 失败，而不是隐式访问 registry 导致满载下超时波动；
 * - `--mount type=bind`：工作区挂进容器，宿主能看到 Agent 的产物（验收命令也在其中执行）；
 * - `sh -lc`：与官方「在容器内跑 shell 命令」同形；
 * - 限制项**只在记录显式声明时**追加（缺省不加，保持既有行为）。
 */
export function buildDockerRunArgs(spec: DockerRunSpec): string[] {
  return [
    'run',
    '--rm',
    '--pull=never',
    '--name',
    spec.name,
    '--mount',
    `type=bind,source=${spec.workspace},target=/workspace`,
    '--workdir',
    '/workspace',
    ...(spec.memory ? ['--memory', spec.memory] : []),
    ...(spec.cpus ? ['--cpus', spec.cpus] : []),
    ...(spec.network ? ['--network', spec.network] : []),
    spec.image,
    'sh',
    '-lc',
    spec.command,
  ];
}

/** docker CLI 的「命令本身失败」退出码（镜像不存在 / daemon 未运行 / 参数非法） */
const DOCKER_CLI_ERROR_EXIT = 125;

/**
 * 在容器内执行一条命令。
 *
 * **环境问题显式抛错**（由 runner 归为 infra，不判模型失败）：`docker run` 退出码 125
 * （镜像不存在 / Docker 未运行）。**超时**记为该次验收失败（与宿主路径一致），并尽力
 * `docker rm -f` 清理残留容器（清理失败不改变判分结论）。
 *
 * @param taskId 任务 ID（进错误文案与容器名，便于定位残留容器）
 * @param limits 记录显式声明的资源/网络限制（缺省不加任何限制）
 */
export async function runInContainer(
  image: string,
  command: string,
  workspace: string,
  timeoutMs: number,
  taskId: string,
  limits: DockerLimits = {}
): Promise<CommandOutcome> {
  const dockerBin = resolveDockerExecutable();
  const name = `liri-eval-${taskId.replace(/[^A-Za-z0-9_.-]+/g, '_')}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  try {
    const { stdout, stderr } = await execFileAsync(
      dockerBin,
      buildDockerRunArgs({
        image,
        workspace,
        command,
        name,
        ...limits,
      }),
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
        `[evals] 任务 ${taskId} 的容器无法启动（docker 退出码 125：镜像不存在或 Docker 未运行，属环境问题）：${tailOutput(output || e.message || '')}`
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

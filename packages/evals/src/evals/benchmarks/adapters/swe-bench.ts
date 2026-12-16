// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * SWE-bench Verified 适配器（2026-12-16）
 *
 * 输入记录（官方 `test.jsonl` / Verified 切片的常见字段）：
 * - `instance_id`：原生实例 ID（如 `django__django-11099`）
 * - `repo` / `base_commit`：目标仓库与基线提交
 * - `problem_statement`：问题描述（官方 Agent 只见这一段 + 仓库本身）
 * - `patch`：官方黄金补丁（**不进入提示词**，只用于离线核对）
 * - `test_patch`：官方测试补丁（**不进入提示词**；用于「不得改测试」判据）
 * - `FAIL_TO_PASS` / `PASS_TO_PASS`：官方字符串 JSON 数组（需存在；本适配器**不执行**）
 * - `version` / `environment_setup_commit`：可选元数据
 *
 * 判分（`swe-bench-patch-compliance`）：模型输出 unified diff 后做**确定性合规校验** ——
 * ① 能识别出 `---/+++` 文件头与 `@@` 变更块；② 触及路径与 `test_patch` 触及路径**无交集**
 * （官方评测会把测试覆盖回原样 ⇒ 改测试无效）；③ 若调用方提供该实例的本地检出（`repoRootFor`），
 * 再用 `git apply --check` **真校验补丁可应用**，失败即不通过（fail-closed）。
 *
 * ⚠️ 诚实边界（不粉饰）：官方 SWE-bench Verified 的 `resolved` = 应用补丁后 **F2P 全绿且 P2P 不退化**
 * （每实例独立容器 + Python 依赖）。本适配器原**不执行** F2P/P2P（不引入 Docker/Python 环境），
 * 因此 `pass` 只代表「补丁合规且可应用」，**不等于 resolved**，不得与官方榜单数值直接对等。
 * `scoringStandard` 由 manifest 如实标注（建议 `swe-bench-patch-compliance`）。
 *
 * 2026-12-17（B 类，X-②）：新增**可选**真实执行 —— 记录若带 `test_command`（+ `repoRootFor` 注入本地检出），
 * 断言会在隔离工作区里 ① 应用模型补丁 → ② 应用 `test_patch` → ③ 执行 `test_command`，退出码 0 视为通过，
 * 并以 `f2p = ['test_command']` 接入既有 `summarizeF2pP2P`（`resolved` / `breaking` / `noOp` 口径不变）。
 * 2026-12-17（C 类）：记录带 `docker_image` 时，③ 在**该实例的任务镜像容器内**执行（工作区挂载到
 * `/workspace`）—— 这是「官方环境（依赖装在镜像里）」的前提；镜像/daemon 不可用 ⇒ 显式抛错（环境问题）。
 * **粒度差异如实标注**：官方按 `FAIL_TO_PASS` / `PASS_TO_PASS` **逐用例**判定，本实现按**整条命令**退出码判定；
 * 仍不引入容器（依赖需在宿主可跑），因此 `scoringStandard` 应标注 `swe-bench-test-command`。
 *
 * fail-closed：缺 `instance_id` / `repo` / `base_commit` / `problem_statement`，或 `FAIL_TO_PASS`
 * 缺失/为空（不是修复类实例）⇒ 显式抛错；`repoRootFor` 返回的目录不存在 ⇒ 显式抛错。
 */

import { execFile } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BenchmarkAdapter } from '@modules/evals/benchmarks/contract.js';
import { makeBenchmarkSource } from '@modules/evals/benchmarks/contract.js';
import type { EvalTask } from '@modules/evals/types.js';
import { resolveGitExecutable } from '../../externalExecutables.js';
import {
  parseDockerLimits,
  runHostCommand,
  runInContainer,
  tailOutput,
  type DockerLimits,
} from './commandRun.js';
import { isRecord, tryParseJson } from './jsonText.js';

const execFileAsync = promisify(execFile);

/** 真实执行模式下，作为「唯一验收用例」的键（与 `f2p` 对齐） */
export const SWE_BENCH_TEST_CASE = 'test_command';

/** `test_command` 默认超时与上限（与 Terminal-Bench 适配器同口径） */
const DEFAULT_TEST_TIMEOUT_SEC = 600;
const MAX_TEST_TIMEOUT_SEC = 1800;

export const SWE_BENCH_VERIFIED_ADAPTER_ID = 'swe-bench-verified';

export interface SweBenchRecord {
  instance_id?: unknown;
  repo?: unknown;
  base_commit?: unknown;
  problem_statement?: unknown;
  patch?: unknown;
  test_patch?: unknown;
  FAIL_TO_PASS?: unknown;
  PASS_TO_PASS?: unknown;
  version?: unknown;
  /**
   * 本地扩展（2026-12-17）：该实例的**验收命令**（如 `pytest tests/test_x.py::test_y`）。
   *
   * 官方记录没有这个字段 —— 由使用方按官方 harness 的 per-repo 配置补齐；**不进入提示词**（防泄题）。
   */
  test_command?: unknown;
  /** 验收命令超时（秒；缺省 600，上限 1800） */
  test_timeout_sec?: unknown;
  /**
   * 本地扩展（2026-12-17，C 类）：该实例的**任务镜像**（官方 `Dockerfile` 的构建产物）。
   *
   * 给出后验收命令在**该镜像容器内**执行（工作区 bind-mount 到 `/workspace`）——
   * 这是「官方环境」的关键前提（依赖装在镜像里）。适配器**不**自动构建/拉取镜像。
   */
  docker_image?: unknown;
  /** 容器资源/网络限制（仅 `docker_image` 生效时使用；缺省不加限制） */
  docker_memory?: unknown;
  docker_cpus?: unknown;
  docker_network?: unknown;
}

/** 适配器级选项 */
export interface SweBenchAdapterOptions {
  /**
   * 按实例返回**本地仓库工作树**（已 checkout 到该实例 `base_commit`）。
   *
   * 提供后：① 任务前置把该工作树复制进隔离工作区（Agent 才能读代码，与官方一致）；
   * ② 断言用 `git apply --check` 真校验补丁可应用。未提供 ⇒ 跳过这两项，报告中
   * `scoringStandard` 必须如实标注（仅结构合规）。
   */
  repoRootFor?: (instanceId: string) => string | undefined;
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return undefined;
}

/** 解析官方字符串 JSON 数组（也接受真数组） */
function parseStringList(
  raw: unknown,
  field: string,
  instanceId: string
): string[] {
  if (raw === undefined || raw === null) return [];
  const value = typeof raw === 'string' ? tryParseJson(raw) : raw;
  if (!Array.isArray(value)) {
    throw new Error(`[swe-bench] 实例 ${instanceId} 的 ${field} 不是数组`);
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(
        `[swe-bench] 实例 ${instanceId} 的 ${field} 第 ${index + 1} 项不是非空字符串`
      );
    }
    return item.trim();
  });
}

/** 去掉 Markdown 围栏（模型常自带） */
function stripFence(text: string): string {
  return text.replace(/```(?:diff|patch)?/gi, '').trim();
}

function cleanDiffPath(raw: string): string | undefined {
  const path = raw.split('\t')[0].trim();
  if (!path || path === '/dev/null') return undefined;
  return path.replace(/^[ab]\//, '').replace(/^"(.*)"$/, '$1');
}

/** 解析 unified diff 触及的文件路径（去 `a/` `b/` 前缀；忽略 `/dev/null`） */
export function parseDiffPaths(diffText: string): string[] {
  const text = stripFence(diffText);
  const paths = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('--- ')) {
      const p = cleanDiffPath(line.slice(4));
      if (p) paths.add(p);
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = cleanDiffPath(line.slice(4));
      if (p) paths.add(p);
      continue;
    }
    const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (m) {
      const before = cleanDiffPath(m[1]);
      const after = cleanDiffPath(m[2]);
      if (before) paths.add(before);
      if (after) paths.add(after);
    }
  }
  return [...paths];
}

/** 解析并校验一条 SWE-bench Verified 记录 */
export function parseSweBenchRecord(
  recordIndex: number,
  raw: unknown
): {
  instanceId: string;
  repo: string;
  baseCommit: string;
  problemStatement: string;
  version?: string;
  testPaths: string[];
  failToPass: string[];
  passToPass: string[];
  /** 验收命令（本地扩展；缺省 ⇒ 只做合规判分） */
  testCommand?: string;
  /** 验收命令超时（毫秒） */
  testTimeoutMs: number;
  /** 官方测试补丁原文（真实执行时需先应用） */
  testPatch?: string;
  /** 任务镜像（本地扩展；给定时验收命令在容器内执行） */
  dockerImage?: string;
  /** 容器资源/网络限制（缺省不加限制） */
  dockerLimits: DockerLimits;
} {
  if (!isRecord(raw)) {
    throw new Error(`[swe-bench] 第 ${recordIndex + 1} 条记录不是对象`);
  }
  const instanceId = nonEmptyText(raw.instance_id);
  if (!instanceId) {
    throw new Error(
      `[swe-bench] 第 ${recordIndex + 1} 条记录缺少 instance_id（请确认使用官方 test.jsonl）`
    );
  }
  const repo = nonEmptyText(raw.repo);
  if (!repo) throw new Error(`[swe-bench] 实例 ${instanceId} 缺少 repo`);
  const baseCommit = nonEmptyText(raw.base_commit);
  if (!baseCommit) {
    throw new Error(`[swe-bench] 实例 ${instanceId} 缺少 base_commit`);
  }
  const problemStatement = nonEmptyText(raw.problem_statement);
  if (!problemStatement) {
    throw new Error(`[swe-bench] 实例 ${instanceId} 缺少 problem_statement`);
  }
  const failToPass = parseStringList(
    raw.FAIL_TO_PASS,
    'FAIL_TO_PASS',
    instanceId
  );
  if (failToPass.length === 0) {
    throw new Error(
      `[swe-bench] 实例 ${instanceId} 的 FAIL_TO_PASS 为空（不是修复类实例 ⇒ 无修复判据，请先筛除）`
    );
  }
  const passToPass = parseStringList(
    raw.PASS_TO_PASS,
    'PASS_TO_PASS',
    instanceId
  );
  const testPatch = nonEmptyText(raw.test_patch);
  const version = nonEmptyText(raw.version);
  const testCommand = nonEmptyText(raw.test_command);
  const dockerImage = nonEmptyText(raw.docker_image);
  const timeoutRaw = raw.test_timeout_sec;
  const timeoutSec =
    typeof timeoutRaw === 'number' &&
    Number.isFinite(timeoutRaw) &&
    timeoutRaw > 0
      ? Math.min(timeoutRaw, MAX_TEST_TIMEOUT_SEC)
      : DEFAULT_TEST_TIMEOUT_SEC;
  return {
    instanceId,
    repo,
    baseCommit,
    problemStatement,
    ...(version ? { version } : {}),
    testPaths: testPatch ? parseDiffPaths(testPatch) : [],
    failToPass,
    passToPass,
    testTimeoutMs: timeoutSec * 1000,
    ...(testCommand ? { testCommand } : {}),
    ...(testPatch ? { testPatch } : {}),
    ...(dockerImage ? { dockerImage } : {}),
    dockerLimits: parseDockerLimits(
      {
        memory: raw.docker_memory,
        cpus: raw.docker_cpus,
        network: raw.docker_network,
      },
      `实例 ${instanceId}`
    ),
  };
}

/** 用 `git apply --check` 校验补丁能否应用到本地检出 */
async function checkPatchApplies(
  repoRoot: string,
  diffText: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'liri-swebench-'));
  const patchPath = join(dir, 'model.patch');
  try {
    writeFileSync(
      patchPath,
      diffText.endsWith('\n') ? diffText : `${diffText}\n`,
      'utf-8'
    );
    await execFileAsync(
      resolveGitExecutable(),
      ['apply', '--check', '--whitespace=nowarn', patchPath],
      {
        cwd: repoRoot,
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf-8',
      }
    );
    return { ok: true };
  } catch (error) {
    // @ignore-catch —— 失败即「补丁不可应用」，转成判分结论（不是异常吞掉）
    const detail =
      typeof (error as { stderr?: unknown }).stderr === 'string'
        ? (error as { stderr: string }).stderr.trim().split(/\r?\n/)[0]
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      ok: false,
      reason: `补丁无法应用到本地检出（git apply --check 失败）：${detail.slice(0, 200)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 在目标目录应用 unified diff（`git apply` 在非仓库目录同样可用；工作区不带 `.git`） */
async function applyPatchIn(
  dir: string,
  patchText: string,
  label: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tmp = mkdtempSync(join(tmpdir(), 'liri-swebench-apply-'));
  const patchPath = join(tmp, 'change.patch');
  try {
    writeFileSync(
      patchPath,
      patchText.endsWith('\n') ? patchText : `${patchText}\n`,
      'utf-8'
    );
    await execFileAsync(
      resolveGitExecutable(),
      ['apply', '--whitespace=nowarn', patchPath],
      {
        cwd: dir,
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf-8',
      }
    );
    return { ok: true };
  } catch (error) {
    // @ignore-catch —— 应用失败即判分结论（不是异常吞掉）
    const detail =
      typeof (error as { stderr?: unknown }).stderr === 'string'
        ? (error as { stderr: string }).stderr.trim().split(/\r?\n/)[0]
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      ok: false,
      reason: `${label} 应用失败：${detail.slice(0, 300)}`,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * 执行验收命令（真实子进程）。
 *
 * 退出码 0 视为通过；超时/非 0 一律失败，并**如实带出输出尾部**（不吞错误信息）。
 * 给 `docker` 时在**该实例的镜像容器内**执行（官方前提：依赖装在镜像里，2026-12-17）；
 * 容器无法启动（镜像缺失 / Docker 未运行）**向上抛错** ⇒ runner 记 infra，不判模型失败。
 */
async function runAcceptanceCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  docker?: { image: string; taskId: string; limits: DockerLimits }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const outcome = docker
    ? await runInContainer(
        docker.image,
        command,
        cwd,
        timeoutMs,
        docker.taskId,
        docker.limits
      )
    : await runHostCommand(command, cwd, timeoutMs);
  if (outcome.ok) return { ok: true };
  const detail = tailOutput(outcome.output);
  if (outcome.timedOut) {
    return {
      ok: false,
      reason: `验收命令超时（${Math.round(timeoutMs / 1000)}s）：${detail}`,
    };
  }
  return {
    ok: false,
    reason: `验收命令非 0 退出（exit ${outcome.exitCode}）：${detail}`,
  };
}

/**
 * 判分（导出供单测/离线复算）：模型输出的补丁是否**合规**。
 *
 * 注意：无 `workspace` ⇒ 合规 ≠ resolved（不执行 F2P/P2P）；提供 `workspace` 且记录带
 * `test_command` 时，会在工作区内应用补丁 + `test_patch` 并真实执行验收命令。
 */
export async function checkSweBenchPatch(
  finalText: string,
  recordRaw: unknown,
  recordIndex = 0,
  options: {
    repoRoot?: string;
    workspace?: string;
    /** 任务镜像：给定时验收命令在容器内执行（否则宿主） */
    dockerImage?: string;
  } = {}
): Promise<{ pass: boolean; reason?: string; passedCases?: string[] }> {
  const parsed = parseSweBenchRecord(recordIndex, recordRaw);
  const diffText = stripFence(finalText);
  if (!diffText) return { pass: false, reason: '模型输出为空' };
  if (!/^@@ /m.test(diffText)) {
    return {
      pass: false,
      reason: '未识别到 unified diff 的变更块（缺少以 @@ 开头的行）',
    };
  }
  if (!/^(diff --git |--- )/m.test(diffText)) {
    return {
      pass: false,
      reason: '未识别到 unified diff 的文件头（缺少 ---/+++ 或 diff --git 行）',
    };
  }
  const touched = parseDiffPaths(diffText);
  if (touched.length === 0) {
    return { pass: false, reason: '无法从补丁中解析出被修改的文件路径' };
  }
  const testPaths = new Set(parsed.testPaths);
  const touchedTests = touched.filter((path) => testPaths.has(path));
  if (touchedTests.length > 0) {
    return {
      pass: false,
      reason: `修改了测试文件（官方评测会以 test_patch 覆盖回原测试 ⇒ 不计入修复）：${touchedTests.join(', ')}`,
    };
  }
  if (options.repoRoot) {
    const applied = await checkPatchApplies(options.repoRoot, diffText);
    if (!applied.ok) return { pass: false, reason: applied.reason };
  }
  // 真实执行（B 类，2026-12-17）：需要隔离工作区 + 记录里的验收命令；两者缺一即退回合规口径
  if (!options.workspace || !parsed.testCommand) return { pass: true };

  const modelApplied = await applyPatchIn(
    options.workspace,
    diffText,
    '模型补丁'
  );
  if (!modelApplied.ok) {
    return { pass: false, reason: modelApplied.reason, passedCases: [] };
  }
  if (parsed.testPatch) {
    const testApplied = await applyPatchIn(
      options.workspace,
      parsed.testPatch,
      'test_patch'
    );
    if (!testApplied.ok) {
      // 这是**环境**问题（工作树不在 base_commit），不是模型能力问题 —— 文案要说清，避免误读成模型答错
      return {
        pass: false,
        reason: `${testApplied.reason}（工作树与该实例 base_commit 不一致，属环境问题，非模型失败）`,
        passedCases: [],
      };
    }
  }
  const ran = await runAcceptanceCommand(
    options.workspace,
    parsed.testCommand,
    parsed.testTimeoutMs,
    parsed.dockerImage
      ? {
          image: parsed.dockerImage,
          taskId: parsed.instanceId,
          limits: parsed.dockerLimits,
        }
      : undefined
  );
  if (!ran.ok) {
    return {
      pass: false,
      reason: `${ran.reason}（口径：整条 test_command 退出码，非官方逐用例 F2P/P2P）`,
      passedCases: [],
    };
  }
  return { pass: true, passedCases: [SWE_BENCH_TEST_CASE] };
}

/** 把本地检出复制进隔离工作区（跳过 `.git`：只给工作树，不给改写基线的口子） */
function copyRepoInto(repoRoot: string, target: string): void {
  for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    cpSync(join(repoRoot, entry.name), join(target, entry.name), {
      recursive: true,
    });
  }
}

function buildPrompt(
  parsed: {
    repo: string;
    baseCommit: string;
    problemStatement: string;
  },
  hasWorkspaceRepo: boolean
): string {
  return [
    `你正在完成 SWE-bench Verified 任务。仓库：${parsed.repo} @ ${parsed.baseCommit}`,
    ...(hasWorkspaceRepo
      ? ['该实例的仓库检出已放置在工作区，请直接读取代码定位问题。']
      : ['（本机未提供该实例的仓库检出，请仅依据问题描述作答。）']),
    '',
    '问题描述：',
    parsed.problemStatement,
    '',
    '要求：只输出一个可直接应用到上述 base_commit 的 unified diff（git 格式，含 ---/+++ 与 @@ 行）；',
    '不要修改任何测试文件；不要输出解释、总结或 Markdown 围栏。',
  ].join('\n');
}

/** 构造 SWE-bench Verified 适配器（可注入每实例的本地仓库检出） */
export function createSweBenchAdapter(
  options: SweBenchAdapterOptions = {}
): BenchmarkAdapter<unknown> {
  const repoRootFor = options.repoRootFor;
  return {
    id: SWE_BENCH_VERIFIED_ADAPTER_ID,
    displayName: 'SWE-bench Verified',
    toTasks(records, source) {
      return records.map((raw, index): EvalTask => {
        const parsed = parseSweBenchRecord(index, raw);
        const repoRoot = repoRootFor?.(parsed.instanceId);
        if (repoRoot !== undefined && !existsSync(repoRoot)) {
          throw new Error(
            `[swe-bench] 实例 ${parsed.instanceId} 的本地检出不存在：${repoRoot}`
          );
        }
        /** 真实执行模式：有本地检出**且**记录带验收命令（缺一即退回合规口径） */
        const runsTests =
          repoRoot !== undefined && parsed.testCommand !== undefined;
        return {
          id: `${source.benchmark}:${parsed.instanceId}`,
          name: `SWE-bench Verified ${parsed.instanceId}`,
          level: 'L1',
          assertionPolarity: 'positive',
          prompt: () => buildPrompt(parsed, repoRoot !== undefined),
          source: makeBenchmarkSource(source, parsed.instanceId),
          // 真实执行时把「验收命令」作为唯一 F2P 用例接入既有 f2p/p2p 汇总（resolved/breaking/noOp 口径不变）
          ...(runsTests
            ? { f2p: [SWE_BENCH_TEST_CASE], p2p: [] as string[] }
            : {}),
          ...(repoRoot
            ? {
                setup: async ({ workspace }: { workspace: string }) => {
                  copyRepoInto(repoRoot, workspace);
                },
              }
            : {}),
          assert: async ({ finalText, workspace }) =>
            checkSweBenchPatch(finalText, raw, index, {
              ...(repoRoot ? { repoRoot } : {}),
              ...(runsTests ? { workspace } : {}),
              ...(parsed.dockerImage
                ? { dockerImage: parsed.dockerImage }
                : {}),
            }),
        };
      });
    },
  };
}

/** 缺省适配器（未注入本地检出：只做结构合规判分） */
export const sweBenchAdapter = createSweBenchAdapter();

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
 * （每实例独立容器 + Python 依赖）。本适配器**不执行** F2P/P2P（不引入 Docker/Python 环境），
 * 因此 `pass` 只代表「补丁合规且可应用」，**不等于 resolved**，不得与官方榜单数值直接对等。
 * `scoringStandard` 由 manifest 如实标注（建议 `swe-bench-patch-compliance`）。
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
import { isRecord, tryParseJson } from './jsonText.js';

const execFileAsync = promisify(execFile);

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
  return {
    instanceId,
    repo,
    baseCommit,
    problemStatement,
    ...(version ? { version } : {}),
    testPaths: testPatch ? parseDiffPaths(testPatch) : [],
    failToPass,
    passToPass,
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

/**
 * 判分（导出供单测/离线复算）：模型输出的补丁是否**合规**。
 *
 * 注意：合规 ≠ resolved（不执行 F2P/P2P，见文件头诚实边界）。
 */
export async function checkSweBenchPatch(
  finalText: string,
  recordRaw: unknown,
  recordIndex = 0,
  options: { repoRoot?: string } = {}
): Promise<{ pass: boolean; reason?: string }> {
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
  return { pass: true };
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
        return {
          id: `${source.benchmark}:${parsed.instanceId}`,
          name: `SWE-bench Verified ${parsed.instanceId}`,
          level: 'L1',
          assertionPolarity: 'positive',
          prompt: () => buildPrompt(parsed, repoRoot !== undefined),
          source: makeBenchmarkSource(source, parsed.instanceId),
          ...(repoRoot
            ? {
                setup: async ({ workspace }: { workspace: string }) => {
                  copyRepoInto(repoRoot, workspace);
                },
              }
            : {}),
          assert: async ({ finalText }) =>
            checkSweBenchPatch(
              finalText,
              raw,
              index,
              repoRoot ? { repoRoot } : {}
            ),
        };
      });
    },
  };
}

/** 缺省适配器（未注入本地检出：只做结构合规判分） */
export const sweBenchAdapter = createSweBenchAdapter();

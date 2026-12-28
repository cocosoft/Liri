/**
 * 诊断包（T3，2026-12-14）
 *
 * 方案：`dev_docs/fix_plans/release-readiness-gates-20261213.md` §5
 *
 * **最小版**：只收集下面 9 项，**禁止扩展**。需要更多字段时先改方案，不得在代码里悄悄加。
 *   ① appVersion ② buildCommit ③ runtime（platform/arch/node/bun）
 *   ④ memorySchemaVersion ⑤ migrationState ⑥ lastError
 *   ⑦ lastBackupPath ⑧ updater ⑨ featureFlags
 *
 * **隐私红线（评审必查）**：
 * 诊断包**禁止**包含会话正文、记忆内容、API key、文件路径（`lastBackupPath` 除外）、
 * prompt 全文、用户输入。`lastError.message` 落盘前必须经 `redactDiagnosticText()` 脱敏
 * （`sk-*` / `Bearer *` / 绝对路径中的用户名段），并截断到 500 字符。
 *
 * **不自动上传**：导出只在本地落盘（`~/.pyapp/diagnostics/`），网络请求为零
 *（断网可用；符合"外部操作需确认"）。
 */
import { execFileSync } from 'child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import AdmZip from 'adm-zip';
import { APP_VERSION } from '@openliri/infra/constants';
import {
  resolveLogsDir,
  resolveMemoryDir,
  resolveProjectRoot,
  resolvePyappHome,
} from '@openliri/infra/environment';
import {
  configManager,
  CONFIG_MIGRATION_FAILED_STATE,
} from '@openliri/infra/config';
import { CURRENT_SCHEMA_VERSION } from '@openliri/infra/memory/types/MemoryMetadata';
import { LogLevel } from '@openliri/infra/monitoring/logs/types';
import { getLogger } from '@openliri/infra/monitoring';
import { getDiscoveredConfigBackup } from './diagnosticsState.js';

/** 诊断包（字段即方案 §5/3.1 的 9 项，顺序固定便于肉眼比对） */
export interface DiagnosticsBundle {
  appVersion: string;
  buildCommit: string;
  runtime: {
    platform: string;
    arch: string;
    nodeVersion: string;
    bunVersion: string;
  };
  memorySchemaVersion: {
    /** 当前代码期望的 schema 版本 */
    current: number;
    /** 实际读到的记忆文件版本（无记忆文件 ⇒ null） */
    observed: number | null;
  };
  migrationState: 'ok' | typeof CONFIG_MIGRATION_FAILED_STATE;
  lastError: { time: string; code: string; message: string } | null;
  lastBackupPath: string | null;
  /** 显式写入：让排查者知道补丁发不出去（桌面端无 updater） */
  updater: 'disabled';
  featureFlags: Record<string, boolean>;
}

/**
 * 构建提交号（B2，2026-12-14）。
 *
 * 解析顺序：`LIRI_BUILD_COMMIT`（发布流水线注入）→ 本地仓库 `git rev-parse --short HEAD`
 * （开发机 / 自 build）→ `n/a`。
 *
 * 为什么补 git 兜底：此前**只读 env，而全仓无人设置它** ⇒ 诊断里的 `buildCommit` 恒为 `n/a`，
 * 内测用户反馈崩溃时拿不到 build 身份证（B2 的实证）。
 *
 * 已知边界（如实登记）：**安装包内仍拿不到 SHA** —— 侧车是 `bun build --compile` 产物，
 * 运行时既没有 `.git` 也没有该 env ⇒ 必须由发布流水线在构建期烘入
 * （见 `.trae/specs/release-readiness-gates-20261213.md` §15 问题 8）。本函数不假装覆盖该场景。
 */
function resolveBuildCommit(): string {
  const injected = process.env.LIRI_BUILD_COMMIT?.trim();
  if (injected) return injected;
  const stamped = readStampedCommit();
  if (stamped) return stamped;
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf-8',
      windowsHide: true,
      timeout: 1500,
    }).trim();
  } catch {
    // @ignore-catch —— "没有 git" 是安装包内的正常形态，不是错误；此处只需降级为 n/a
    return 'n/a';
  }
}

/**
 * 读构建期写入的 `build-info.json`（随包资源，位于项目根；见 `app/scripts/gen-build-info.ts`）。
 *
 * 这是**安装包内唯一能拿到 SHA 的通路** —— 编译产物没有 `.git`，也没有构建期环境变量。
 */
function readStampedCommit(): string | null {
  try {
    const file = join(resolveProjectRoot(), 'build-info.json');
    if (!existsSync(file)) return null;
    const info = JSON.parse(readFileSync(file, 'utf-8')) as {
      commitShort?: string;
      commit?: string;
    };
    const value = (info.commitShort || info.commit || '').trim();
    return value ? value.slice(0, 12) : null;
  } catch {
    // @ignore-catch —— 构建信息缺失/损坏只意味着"没有身份证"，不应阻断诊断导出
    return null;
  }
}

/** lastError.message 长度上限（方案硬要求） */
const LAST_ERROR_MAX_CHARS = 500;
/** 读取 app.log 的尾部窗口（避免把整份大日志读进内存） */
const LOG_TAIL_BYTES = 256 * 1024;

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  // API key（OpenAI 风格）
  [/sk-[A-Za-z0-9_-]{16,}/g, 'sk-***'],
  // Authorization 头
  [/Bearer\s+\S+/gi, 'Bearer ***'],
  // 绝对路径中的用户名段（Windows / macOS / Linux）
  [/([A-Za-z]:\\Users\\)[^\\/\s"']+/g, '$1<user>'],
  [/(\/Users\/)[^\\/\s"']+/g, '$1<user>'],
  [/(\/home\/)[^\\/\s"']+/g, '$1<user>'],
];

/**
 * 脱敏 + 截断（诊断包唯一允许的文本入口）
 */
export function redactDiagnosticText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTIONS) {
    out = out.replace(pattern, replacement);
  }
  return out.slice(0, LAST_ERROR_MAX_CHARS);
}

/**
 * 读最近一条 ERROR 日志（只读 `app.log` 尾部窗口，不加载整份日志）
 */
function readLastError(): DiagnosticsBundle['lastError'] {
  const logPath = join(resolveLogsDir(), 'app.log');
  if (!existsSync(logPath)) return null;

  let raw = '';
  try {
    const size = statSync(logPath).size;
    if (size === 0) return null;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = openSync(logPath, 'r');
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    raw = buffer.toString('utf-8');
  } catch {
    // @ignore-catch: 日志读取失败 ⇒ 诊断包缺 lastError，不影响其余字段
    return null;
  }

  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    // 尾部窗口可能从半行开始 ⇒ 非 JSON 行直接跳过
    if (!line || !line.startsWith('{')) continue;
    try {
      const entry = JSON.parse(line) as {
        timestamp?: unknown;
        level?: unknown;
        message?: unknown;
        code?: unknown;
        meta?: { code?: unknown };
      };
      if (entry.level !== LogLevel.ERROR) continue;
      const code = entry.meta?.code ?? entry.code;
      return {
        time: String(entry.timestamp ?? ''),
        code: typeof code === 'string' ? code : 'n/a',
        message: redactDiagnosticText(String(entry.message ?? '')),
      };
    } catch {
      // @ignore-catch: 半行/损坏行跳过，继续向前找
      continue;
    }
  }
  return null;
}

/**
 * 读实际记忆 schema 版本（取最新一份全局记忆；缺 `schemaVersion` 按读取路径口径记为 1）
 */
function readObservedMemorySchemaVersion(): number | null {
  const globalDir = join(resolveMemoryDir(), 'global');
  if (!existsSync(globalDir)) return null;

  let files: string[];
  try {
    files = readdirSync(globalDir).filter((name) => name.endsWith('.md'));
  } catch {
    // @ignore-catch: 目录不可读 ⇒ 视为无记忆文件
    return null;
  }
  if (files.length === 0) return null;

  try {
    files.sort(
      (a, b) =>
        statSync(join(globalDir, b)).mtimeMs -
        statSync(join(globalDir, a)).mtimeMs
    );
    const head = readFileSync(join(globalDir, files[0]!), 'utf-8').slice(
      0,
      2000
    );
    const match = head.match(/^schemaVersion:\s*(\d+)/m);
    return match ? Number(match[1]) : 1;
  } catch {
    // @ignore-catch: 单文件不可读 ⇒ 视为无观测值
    return null;
  }
}

/**
 * 收集诊断包（9 项，见文件头）
 */
export async function collectDiagnostics(): Promise<DiagnosticsBundle> {
  const failure = configManager.getMigrationFailure();
  const lastBackupPath =
    configManager.getLastBackupPath() ??
    getDiscoveredConfigBackup()?.path ??
    configManager.getLatestBackupInfo()?.path ??
    null;

  return {
    appVersion: APP_VERSION,
    buildCommit: resolveBuildCommit(),
    runtime: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      bunVersion: process.versions.bun ?? 'n/a',
    },
    memorySchemaVersion: {
      current: CURRENT_SCHEMA_VERSION,
      observed: readObservedMemorySchemaVersion(),
    },
    migrationState: failure ? failure.state : 'ok',
    lastError: readLastError(),
    lastBackupPath,
    updater: 'disabled',
    featureFlags: getAllFeatureFlags(),
  };
}

/**
 * 导出诊断包 zip（单文件 `diagnostics.json`，落 `<pyappHome>/diagnostics/`）
 *
 * 受 `flags.json` 的 `diagnosticsZip` 开关控制（首个 kill switch 消费方：
 * 出事时用户可置 `false` 止血，无需发版；`liri diagnostics` 的 JSON 打印不受影响）。
 *
 * @param bundle 已收集的诊断包（缺省现收集）
 * @param outputDir 输出目录（缺省 `~/.pyapp/diagnostics`；仅测试注入用）
 * @returns zip 绝对路径
 */
export async function exportDiagnosticsZip(
  bundle?: DiagnosticsBundle,
  outputDir?: string
): Promise<string> {
  if (!isFeatureEnabled('diagnosticsZip')) {
    throw new Error(
      '诊断包导出已被 flags.json 关闭（diagnosticsZip=false）；改为执行 `liri diagnostics` 查看 JSON'
    );
  }

  const targetDir = outputDir ?? join(resolvePyappHome(), 'diagnostics');
  mkdirSync(targetDir, { recursive: true });

  const payload = JSON.stringify(
    bundle ?? (await collectDiagnostics()),
    null,
    2
  );
  const zip = new AdmZip();
  zip.addFile('diagnostics.json', Buffer.from(payload, 'utf-8'));

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const zipPath = join(targetDir, `diag-${stamp}.zip`);
  // 用 `toBuffer()` 落盘（仓库的 adm-zip 最小类型声明未包含 `writeZip`）
  writeFileSync(zipPath, zip.toBuffer());
  return zipPath;
}

const featureFlagsLogger = getLogger('runtime:featureFlags');
/**
 * 功能开关（T3/3.5，2026-12-14）
 *
 * 桌面端没有自动更新通道（`client/src-tauri/src/lib.rs` 明确「updater 插件已禁用」），
 * 出事时唯一的止血手段是**用户改本地文件**：`~/.pyapp/flags.json`。
 *
 * 语义：
 * - 文件不存在 ⇒ 全部功能开启（默认全 `true`）；
 * - `{ "someFeature": false }` ⇒ 仅该功能关闭，其余不受影响；
 * - 只认布尔值，非布尔项忽略（避免 `{"x": "false"}` 这类手误被当成开启/关闭）；
 * - 解析失败只 WARN 并按全开处理（不阻断启动）。
 */

/** 开关文件路径（`~/.pyapp/flags.json`） */
function resolveFlagsPath(): string {
  return join(resolvePyappHome(), 'flags.json');
}

let cached: {
  path: string;
  mtimeMs: number;
  flags: Record<string, boolean>;
} | null = null;

/**
 * 读取全部开关（按 mtime 缓存；文件被改动后自动重新加载）
 * @returns 开关表；文件不存在或不可读时返回空表（等同全开）
 */
export function getAllFeatureFlags(): Record<string, boolean> {
  const path = resolveFlagsPath();
  try {
    if (!existsSync(path)) {
      cached = null;
      return {};
    }
    const mtimeMs = statSync(path).mtimeMs;
    if (cached && cached.path === path && cached.mtimeMs === mtimeMs) {
      return cached.flags;
    }

    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    const flags: Record<string, boolean> = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(
        parsed as Record<string, unknown>
      )) {
        if (typeof value === 'boolean') flags[key] = value;
      }
    } else {
      featureFlagsLogger.warn('flags.json 不是对象，按全开处理', { path });
    }

    cached = { path, mtimeMs, flags };
    return flags;
  } catch (err) {
    // 用户手工编辑该文件，语法错误可由用户自行修复 ⇒ 记 WARN 不阻断
    featureFlagsLogger.warn('读取 flags.json 失败，按全开处理', {
      path,
      error: String(err),
    });
    return {};
  }
}

/**
 * 指定开关是否开启
 * @param name 开关名（未登记 ⇒ 默认开启）
 */
export function isFeatureEnabled(name: string): boolean {
  return getAllFeatureFlags()[name] !== false;
}
